import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MOUSE_BUTTON_1_CODE,
  MOUSE_RELEASE_BUTTON_CODE,
  MOUSE_BUTTON_8_CODE,
  MOUSE_WHEEL_LEFT_CODE,
  MOUSE_WHEEL_RIGHT_CODE,
  SWIPE_LOCK_THRESHOLD_PX,
  SWIPE_TRIGGER_THRESHOLD_PX,
  TouchHorizontalSwipeTracker,
  TouchSwipeAddon,
  bindTerminalHorizontalSwipe,
  computeTerminalCoords,
  encodeButton1ClickEvent,
  encodeButton8ClickEvent,
  encodeWheelHorizontalEvent,
  isWheelMouseTrackingActive,
  type MouseTrackingMode,
  type SwipeDirection,
} from '../src/lib/touch-swipe.ts';
import xterm, { type Terminal } from '@xterm/xterm';

test('isWheelMouseTrackingActive matches VT200, DRAG, and ANY only', () => {
  assert.equal(isWheelMouseTrackingActive('none'), false);
  assert.equal(isWheelMouseTrackingActive('x10'), false);
  assert.equal(isWheelMouseTrackingActive('vt200'), true);
  assert.equal(isWheelMouseTrackingActive('drag'), true);
  assert.equal(isWheelMouseTrackingActive('any'), true);
});

test('computeTerminalCoords maps client coordinates to 1-based cells and 0-based pixels', () => {
  const rect = { left: 10, top: 20, width: 800, height: 480 };
  // 80 cols x 24 rows -> cell 10x20 px
  assert.deepEqual(computeTerminalCoords(10, 20, rect, 80, 24), {
    col: 1,
    row: 1,
    x: 0,
    y: 0,
  });
  assert.deepEqual(computeTerminalCoords(15, 25, rect, 80, 24), {
    col: 1,
    row: 1,
    x: 5,
    y: 5,
  });
  assert.deepEqual(computeTerminalCoords(10 + 25, 20 + 45, rect, 80, 24), {
    col: 3,
    row: 3,
    x: 25,
    y: 45,
  });
  // Clamping outside bounds
  assert.deepEqual(computeTerminalCoords(-50, 1000, rect, 80, 24), {
    col: 1,
    row: 24,
    x: 0,
    y: 479,
  });
  assert.equal(computeTerminalCoords(10, 20, { left: 0, top: 0, width: 0, height: 100 }, 80, 24), null);
});

test('encodeWheelHorizontalEvent encodes SGR, SGR_PIXELS, and DEFAULT protocols', () => {
  const coords = { col: 12, row: 5, x: 115, y: 84 };

  assert.equal(encodeWheelHorizontalEvent('left', coords, 'SGR'), '\x1b[<66;12;5M');
  assert.equal(encodeWheelHorizontalEvent('right', coords, 'SGR'), '\x1b[<67;12;5M');

  assert.equal(encodeWheelHorizontalEvent('left', coords, 'SGR_PIXELS'), '\x1b[<66;115;84M');
  assert.equal(encodeWheelHorizontalEvent('right', coords, 'SGR_PIXELS'), '\x1b[<67;115;84M');

  assert.equal(
    encodeWheelHorizontalEvent('left', coords, 'DEFAULT'),
    `\x1b[M${String.fromCharCode(MOUSE_WHEEL_LEFT_CODE + 32, 12 + 32, 5 + 32)}`
  );
  assert.equal(
    encodeWheelHorizontalEvent('right', coords, 'DEFAULT'),
    `\x1b[M${String.fromCharCode(MOUSE_WHEEL_RIGHT_CODE + 32, 12 + 32, 5 + 32)}`
  );

  // DEFAULT encoding drops coordinates exceeding single-byte range (> 223)
  assert.equal(
    encodeWheelHorizontalEvent('left', { col: 224, row: 1, x: 0, y: 0 }, 'DEFAULT'),
    ''
  );
});

test('TouchHorizontalSwipeTracker emits one discrete left swipe and does not re-fire', () => {
  const tracker = new TouchHorizontalSwipeTracker();
  tracker.onTouchStart([{ id: 1, x: 200, y: 300 }]);

  // Small move below lock threshold
  const step1 = tracker.onTouchMove([{ id: 1, x: 194, y: 300 }]);
  assert.deepEqual(step1, { lockedHorizontal: false, swipe: null });

  // Crosses lock threshold horizontally, not yet trigger threshold
  const step2 = tracker.onTouchMove([{ id: 1, x: 200 - (SWIPE_LOCK_THRESHOLD_PX + 5), y: 302 }]);
  assert.deepEqual(step2, { lockedHorizontal: true, swipe: null });

  // Crosses trigger threshold -> emits single left swipe anchored at start coords
  const step3 = tracker.onTouchMove([{ id: 1, x: 200 - SWIPE_TRIGGER_THRESHOLD_PX, y: 304 }]);
  assert.deepEqual(step3, {
    lockedHorizontal: true,
    swipe: { direction: 'left', startX: 200, startY: 300 },
  });

  // Continued drag does not fire again
  const step4 = tracker.onTouchMove([{ id: 1, x: 200 - SWIPE_TRIGGER_THRESHOLD_PX * 3, y: 305 }]);
  assert.deepEqual(step4, { lockedHorizontal: true, swipe: null });

  // touchend does not fire again
  const end = tracker.onTouchEnd([{ id: 1, x: 50, y: 305 }], 0);
  assert.equal(end, null);
});

test('TouchHorizontalSwipeTracker emits right swipe and supports fast flick on touchend', () => {
  const tracker = new TouchHorizontalSwipeTracker();
  tracker.onTouchStart([{ id: 2, x: 100, y: 200 }]);
  const end = tracker.onTouchEnd([{ id: 2, x: 100 + SWIPE_TRIGGER_THRESHOLD_PX + 10, y: 205 }], 0);
  assert.deepEqual(end, { direction: 'right', startX: 100, startY: 200 });
});

test('TouchHorizontalSwipeTracker rejects vertical scroll even with later horizontal drift', () => {
  const tracker = new TouchHorizontalSwipeTracker();
  tracker.onTouchStart([{ id: 1, x: 200, y: 300 }]);

  // First moves vertically -> locks vertical
  const step1 = tracker.onTouchMove([{ id: 1, x: 203, y: 300 - (SWIPE_LOCK_THRESHOLD_PX + 10) }]);
  assert.deepEqual(step1, { lockedHorizontal: false, swipe: null });

  // Later drifts horizontally past trigger threshold -> still ignored
  const step2 = tracker.onTouchMove([{ id: 1, x: 200 + SWIPE_TRIGGER_THRESHOLD_PX * 2, y: 270 }]);
  assert.deepEqual(step2, { lockedHorizontal: false, swipe: null });

  const end = tracker.onTouchEnd([{ id: 1, x: 320, y: 270 }], 0);
  assert.equal(end, null);
});

test('TouchHorizontalSwipeTracker rejects diagonal drags, short drags, multi-touch, and cancel', () => {
  const tracker = new TouchHorizontalSwipeTracker();

  // Diagonal (45 deg) -> rejected
  tracker.onTouchStart([{ id: 1, x: 100, y: 100 }]);
  assert.deepEqual(tracker.onTouchMove([{ id: 1, x: 160, y: 160 }]), {
    lockedHorizontal: false,
    swipe: null,
  });
  assert.equal(tracker.onTouchEnd([{ id: 1, x: 160, y: 160 }], 0), null);

  // Short horizontal drag below trigger threshold -> no swipe
  tracker.onTouchStart([{ id: 2, x: 100, y: 100 }]);
  assert.deepEqual(tracker.onTouchMove([{ id: 2, x: 120, y: 100 }]), {
    lockedHorizontal: true,
    swipe: null,
  });
  assert.equal(tracker.onTouchEnd([{ id: 2, x: 120, y: 100 }], 0), null);

  // Second finger arrives mid-gesture -> cancels
  tracker.onTouchStart([{ id: 3, x: 100, y: 100 }]);
  assert.deepEqual(
    tracker.onTouchMove([
      { id: 3, x: 160, y: 100 },
      { id: 4, x: 260, y: 100 },
    ]),
    { lockedHorizontal: false, swipe: null }
  );
  assert.equal(tracker.onTouchEnd([{ id: 3, x: 160, y: 100 }], 1), null);

  // touchcancel -> resets
  tracker.onTouchStart([{ id: 5, x: 100, y: 100 }]);
  tracker.onTouchCancel();
  assert.equal(tracker.onTouchEnd([{ id: 5, x: 200, y: 100 }], 0), null);
});

interface MockTouch {
  identifier: number;
  clientX: number;
  clientY: number;
}

function makeTouchList(items: MockTouch[]): TouchList {
  return {
    length: items.length,
    item(index: number) {
      return items[index] ?? null;
    },
  } as unknown as TouchList;
}

test('bindTerminalHorizontalSwipe suppresses bubbling on horizontal lock and respects active guard', () => {
  const listeners = new Map<string, (ev: TouchEvent) => void>();
  const mockEl = {
    addEventListener(type: string, fn: (ev: TouchEvent) => void) {
      listeners.set(type, fn);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
  } as unknown as HTMLElement;

  let active = true;
  const swipes: Array<{ direction: SwipeDirection; x: number; y: number }> = [];

  const unbind = bindTerminalHorizontalSwipe({
    terminalEl: mockEl,
    isActive: () => active,
    onSwipe: (direction, x, y) => {
      swipes.push({ direction, x, y });
    },
  });

  const emit = (type: string, touches: MockTouch[], changedTouches: MockTouch[] = touches) => {
    const fn = listeners.get(type);
    assert.ok(fn, `listener for ${type} should be registered`);
    let prevented = false;
    let stopped = false;
    fn({
      touches: makeTouchList(touches),
      changedTouches: makeTouchList(changedTouches),
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    } as unknown as TouchEvent);
    return { prevented, stopped };
  };

  // Horizontal swipe while active -> prevents default & stops propagation on touchmove, fires once
  emit('touchstart', [{ identifier: 1, clientX: 200, clientY: 150 }]);
  const moveRes = emit('touchmove', [{ identifier: 1, clientX: 130, clientY: 152 }]);
  assert.equal(moveRes.prevented, true);
  assert.equal(moveRes.stopped, true);
  const endRes = emit('touchend', [], [{ identifier: 1, clientX: 120, clientY: 152 }]);
  assert.equal(endRes.stopped, false);
  assert.deepEqual(swipes, [{ direction: 'left', x: 200, y: 150 }]);

  // Vertical scroll while active -> does NOT prevent default or stop propagation
  emit('touchstart', [{ identifier: 2, clientX: 200, clientY: 150 }]);
  const vMove = emit('touchmove', [{ identifier: 2, clientX: 200, clientY: 80 }]);
  assert.equal(vMove.prevented, false);
  assert.equal(vMove.stopped, false);
  emit('touchend', [], [{ identifier: 2, clientX: 200, clientY: 80 }]);
  assert.equal(swipes.length, 1);

  // Inactive (e.g. mouse tracking off or popover open) -> no-op
  active = false;
  emit('touchstart', [{ identifier: 3, clientX: 200, clientY: 150 }]);
  const inactiveMove = emit('touchmove', [{ identifier: 3, clientX: 280, clientY: 150 }]);
  assert.equal(inactiveMove.prevented, false);
  assert.equal(inactiveMove.stopped, false);
  emit('touchend', [], [{ identifier: 3, clientX: 280, clientY: 150 }]);
  assert.equal(swipes.length, 1);

  unbind();
  assert.equal(listeners.size, 0);
});

test('encodeButton1ClickEvent encodes SGR, SGR_PIXELS, and DEFAULT press and release', () => {
  const coords = { col: 12, row: 5, x: 115, y: 84 };

  assert.equal(encodeButton1ClickEvent(coords, 'SGR', false), '\x1b[<0;12;5M');
  assert.equal(encodeButton1ClickEvent(coords, 'SGR', true), '\x1b[<0;12;5m');

  assert.equal(encodeButton1ClickEvent(coords, 'SGR_PIXELS', false), '\x1b[<0;115;84M');
  assert.equal(encodeButton1ClickEvent(coords, 'SGR_PIXELS', true), '\x1b[<0;115;84m');

  assert.equal(
    encodeButton1ClickEvent(coords, 'DEFAULT', false),
    `\x1b[M${String.fromCharCode(MOUSE_BUTTON_1_CODE + 32, 12 + 32, 5 + 32)}`
  );
  assert.equal(
    encodeButton1ClickEvent(coords, 'DEFAULT', true),
    `\x1b[M${String.fromCharCode(MOUSE_RELEASE_BUTTON_CODE + 32, 12 + 32, 5 + 32)}`
  );

  assert.equal(
    encodeButton1ClickEvent({ col: 224, row: 1, x: 0, y: 0 }, 'DEFAULT', false),
    ''
  );
});

test('encodeButton8ClickEvent encodes SGR, SGR_PIXELS, and DEFAULT press and release', () => {
  const coords = { col: 12, row: 5, x: 115, y: 84 };

  assert.equal(encodeButton8ClickEvent(coords, 'SGR', false), '\x1b[<128;12;5M');
  assert.equal(encodeButton8ClickEvent(coords, 'SGR', true), '\x1b[<128;12;5m');

  assert.equal(encodeButton8ClickEvent(coords, 'SGR_PIXELS', false), '\x1b[<128;115;84M');
  assert.equal(encodeButton8ClickEvent(coords, 'SGR_PIXELS', true), '\x1b[<128;115;84m');

  assert.equal(
    encodeButton8ClickEvent(coords, 'DEFAULT', false),
    `\x1b[M${String.fromCharCode(MOUSE_BUTTON_8_CODE + 32, 12 + 32, 5 + 32)}`
  );
  assert.equal(
    encodeButton8ClickEvent(coords, 'DEFAULT', true),
    `\x1b[M${String.fromCharCode(MOUSE_RELEASE_BUTTON_CODE + 32, 12 + 32, 5 + 32)}`
  );

  assert.equal(
    encodeButton8ClickEvent({ col: 224, row: 1, x: 0, y: 0 }, 'DEFAULT', false),
    ''
  );
});

test('TouchSwipeAddon maps -xterm-gesturetap on screenElement to button 1 and suppresses multi-touch/swipe', () => {
  const elListeners = new Map<string, Set<(ev: Event) => void>>();
  const screenListeners = new Map<string, Set<(ev: Event) => void>>();

  const addTo = (map: Map<string, Set<(ev: Event) => void>>, type: string, fn: (ev: Event) => void) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };
  const removeFrom = (map: Map<string, Set<(ev: Event) => void>>, type: string, fn: (ev: Event) => void) => {
    const set = map.get(type);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) map.delete(type);
  };
  const dispatch = (map: Map<string, Set<(ev: Event) => void>>, type: string, ev: unknown) => {
    for (const fn of map.get(type) ?? []) {
      fn(ev as Event);
    }
  };

  let inert = false;
  const mockEl = {
    get inert() {
      return inert;
    },
    addEventListener(type: string, fn: (ev: Event) => void) {
      addTo(elListeners, type, fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      removeFrom(elListeners, type, fn);
    },
  } as unknown as HTMLElement;

  const mockScreenEl = {
    addEventListener(type: string, fn: (ev: Event) => void) {
      addTo(screenListeners, type, fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      removeFrom(screenListeners, type, fn);
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 800, height: 480 };
    },
  } as unknown as HTMLElement;

  let mouseTrackingMode: MouseTrackingMode = 'any';
  const inputs: Array<{ data: string; wasUserInput: boolean }> = [];

  const mockTerminal = {
    element: mockEl,
    screenElement: mockScreenEl,
    cols: 80,
    rows: 24,
    modes: {
      get mouseTrackingMode() {
        return mouseTrackingMode;
      },
    },
    _core: {
      mouseStateService: { activeEncoding: 'SGR' },
    },
    input(data: string, wasUserInput: boolean) {
      inputs.push({ data, wasUserInput });
    },
  } as unknown as Terminal;

  const addon = new TouchSwipeAddon();
  addon.onBinary(() => assert.fail('SGR should use terminal text input'));
  addon.activate(mockTerminal);

  const emitTouch = (type: string, touches: MockTouch[], changedTouches: MockTouch[] = touches) => {
    dispatch(elListeners, type, {
      touches: makeTouchList(touches),
      changedTouches: makeTouchList(changedTouches),
      preventDefault() {},
      stopPropagation() {},
    });
  };
  const emitTap = (pageX: number, pageY: number) => {
    assert.ok(screenListeners.has('-xterm-gesturetap'));
    dispatch(screenListeners, '-xterm-gesturetap', { pageX, pageY });
  };

  // Single-finger tap in ANY mode -> button 1 press + release
  emitTouch('touchstart', [{ identifier: 1, clientX: 35, clientY: 65 }]);
  emitTouch('touchend', [], [{ identifier: 1, clientX: 35, clientY: 65 }]);
  emitTap(35, 65);
  assert.deepEqual(inputs, [{ data: '\x1b[<0;3;3M\x1b[<0;3;3m', wasUserInput: false }]);

  // Two-finger tap -> suppressed for both lifted fingers
  emitTouch('touchstart', [{ identifier: 1, clientX: 35, clientY: 65 }]);
  emitTouch(
    'touchstart',
    [
      { identifier: 1, clientX: 35, clientY: 65 },
      { identifier: 2, clientX: 95, clientY: 65 },
    ],
    [{ identifier: 2, clientX: 95, clientY: 65 }]
  );
  emitTouch(
    'touchend',
    [{ identifier: 2, clientX: 95, clientY: 65 }],
    [{ identifier: 1, clientX: 35, clientY: 65 }]
  );
  emitTap(35, 65);
  emitTouch('touchend', [], [{ identifier: 2, clientX: 95, clientY: 65 }]);
  emitTap(95, 65);
  assert.equal(inputs.length, 1);

  // Horizontal swipe locks horizontal -> emits wheel-left only, suppresses trailing -xterm-gesturetap
  emitTouch('touchstart', [{ identifier: 3, clientX: 200, clientY: 100 }]);
  emitTouch('touchmove', [{ identifier: 3, clientX: 140, clientY: 100 }]);
  emitTouch('touchend', [], [{ identifier: 3, clientX: 140, clientY: 100 }]);
  emitTap(200, 100);
  assert.deepEqual(inputs[1], { data: '\x1b[<66;20;5M', wasUserInput: false });
  assert.equal(inputs.length, 2);

  // Next single-finger tap resumes normally
  emitTouch('touchstart', [{ identifier: 4, clientX: 15, clientY: 25 }]);
  emitTouch('touchend', [], [{ identifier: 4, clientX: 15, clientY: 25 }]);
  mouseTrackingMode = 'x10';
  emitTap(15, 25);
  assert.deepEqual(inputs[2], { data: '\x1b[<0;1;1M', wasUserInput: false });

  // Inert terminal -> ignored
  mouseTrackingMode = 'vt200';
  inert = true;
  emitTap(15, 25);
  assert.equal(inputs.length, 3);
  inert = false;

  // Mouse tracking none -> ignored
  mouseTrackingMode = 'none';
  emitTap(15, 25);
  assert.equal(inputs.length, 3);

  addon.dispose();
  assert.equal(elListeners.size, 0);
  assert.equal(screenListeners.size, 0);
});

test('TouchSwipeAddon maps -xterm-gesturecontextmenu on screenElement to button 8', () => {
  const elListeners = new Map<string, Set<(ev: Event) => void>>();
  const screenListeners = new Map<string, Set<(ev: Event) => void>>();

  const mockEl = {
    addEventListener(type: string, fn: (ev: Event) => void) {
      let set = elListeners.get(type);
      if (!set) {
        set = new Set();
        elListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      const set = elListeners.get(type);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) elListeners.delete(type);
    },
  } as unknown as HTMLElement;

  const mockScreenEl = {
    addEventListener(type: string, fn: (ev: Event) => void) {
      let set = screenListeners.get(type);
      if (!set) {
        set = new Set();
        screenListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      const set = screenListeners.get(type);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) screenListeners.delete(type);
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 800, height: 480 };
    },
  } as unknown as HTMLElement;

  let mouseTrackingMode: MouseTrackingMode = 'vt200';
  const inputs: Array<{ data: string; wasUserInput: boolean }> = [];

  const mockTerminal = {
    element: mockEl,
    screenElement: mockScreenEl,
    cols: 80,
    rows: 24,
    modes: {
      get mouseTrackingMode() {
        return mouseTrackingMode;
      },
    },
    _core: {
      mouseStateService: { activeEncoding: 'SGR' },
    },
    input(data: string, wasUserInput: boolean) {
      inputs.push({ data, wasUserInput });
    },
  } as unknown as Terminal;

  const addon = new TouchSwipeAddon();
  addon.onBinary(() => assert.fail('SGR should use terminal text input'));
  addon.activate(mockTerminal);

  const emitContextMenu = (pageX: number, pageY: number) => {
    const fns = screenListeners.get('-xterm-gesturecontextmenu');
    assert.ok(fns && fns.size > 0, '-xterm-gesturecontextmenu listener should be registered on screenElement');
    for (const fn of fns) {
      fn({ pageX, pageY } as unknown as Event);
    }
  };

  // vt200 -> sends press + release
  emitContextMenu(35, 65);
  assert.deepEqual(inputs, [{ data: '\x1b[<128;3;3M\x1b[<128;3;3m', wasUserInput: false }]);

  // x10 -> sends press only
  mouseTrackingMode = 'x10';
  emitContextMenu(15, 25);
  assert.deepEqual(inputs[1], { data: '\x1b[<128;1;1M', wasUserInput: false });

  // none -> ignored
  mouseTrackingMode = 'none';
  emitContextMenu(15, 25);
  assert.equal(inputs.length, 2);

  addon.dispose();
  assert.equal(elListeners.size, 0);
  assert.equal(screenListeners.size, 0);
});

test('DEFAULT long press and swipe preserve raw coordinate bytes at column 96 and row 223', () => {
  const screen = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 2230, height: 2230 }),
  });
  const reports: Uint8Array[] = [];
  const terminal = new xterm.Terminal({ cols: 223, rows: 223 });
  Object.defineProperties(terminal, {
    element: { value: screen },
    screenElement: { value: screen },
    modes: { value: { mouseTrackingMode: 'vt200' } },
  });
  const addon = new TouchSwipeAddon();
  terminal.loadAddon(addon);
  const subscription = addon.onBinary(() => assert.fail('Disposed listener was called'));
  subscription.dispose();
  terminal.onBinary(() => assert.fail('Touch reports should only use addon.onBinary'));
  addon.onBinary((data) => reports.push(Uint8Array.from(data, char => char.charCodeAt(0))));
  terminal.onData(() => assert.fail('Legacy reports must use binary input'));

  screen.dispatchEvent(Object.assign(new Event('-xterm-gesturetap'), {
    pageX: 955, pageY: 2225,
  }));
  screen.dispatchEvent(Object.assign(new Event('-xterm-gesturecontextmenu'), {
    pageX: 955, pageY: 2225,
  }));
  for (const [type, clientX] of [['touchstart', 955], ['touchmove', 855]] as const) {
    screen.dispatchEvent(Object.assign(new Event(type), {
      touches: { length: 1, item: () => ({ identifier: 1, clientX, clientY: 2225 }) },
    }));
  }
  terminal.dispose();

  assert.deepEqual(reports, [
    Uint8Array.of(27, 91, 77, 32, 0x80, 0xff, 27, 91, 77, 35, 0x80, 0xff),
    Uint8Array.of(27, 91, 77, 160, 0x80, 0xff, 27, 91, 77, 35, 0x80, 0xff),
    Uint8Array.of(27, 91, 77, 98, 0x80, 0xff),
  ]);
});
