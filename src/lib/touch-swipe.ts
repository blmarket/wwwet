import type { ITerminalAddon, Terminal } from '@xterm/xterm';

export interface TouchPoint {
  id: number;
  x: number;
  y: number;
}

export const SWIPE_LOCK_THRESHOLD_PX = 12;
export const SWIPE_TRIGGER_THRESHOLD_PX = 48;
export const SWIPE_AXIS_RATIO = 1.5;

export const MOUSE_BUTTON_1_CODE = 0;
export const MOUSE_BUTTON_8_CODE = 128;
export const MOUSE_RELEASE_BUTTON_CODE = 3;
export const MOUSE_WHEEL_LEFT_CODE = 66;
export const MOUSE_WHEEL_RIGHT_CODE = 67;

export type SwipeDirection = 'left' | 'right';
export type MouseEncoding = 'DEFAULT' | 'SGR' | 'SGR_PIXELS';
export type MouseTrackingMode = 'none' | 'x10' | 'vt200' | 'drag' | 'any';

export interface SwipeResult {
  direction: SwipeDirection;
  startX: number;
  startY: number;
}

export interface SwipeMoveResult {
  lockedHorizontal: boolean;
  swipe: SwipeResult | null;
}

export interface TerminalMouseCoords {
  /** 1-based column */
  col: number;
  /** 1-based row */
  row: number;
  /** 0-based CSS pixel X relative to screen element */
  x: number;
  /** 0-based CSS pixel Y relative to screen element */
  y: number;
}

export function isWheelMouseTrackingActive(mode: MouseTrackingMode): boolean {
  return mode === 'vt200' || mode === 'drag' || mode === 'any';
}

export function computeTerminalCoords(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  cols: number,
  rows: number
): TerminalMouseCoords | null {
  if (rect.width <= 0 || rect.height <= 0 || cols <= 0 || rows <= 0) {
    return null;
  }
  const relX = Math.min(Math.max(clientX - rect.left, 0), rect.width - 1);
  const relY = Math.min(Math.max(clientY - rect.top, 0), rect.height - 1);
  const cellWidth = rect.width / cols;
  const cellHeight = rect.height / rows;
  const col = Math.min(Math.max(Math.floor(relX / cellWidth) + 1, 1), cols);
  const row = Math.min(Math.max(Math.floor(relY / cellHeight) + 1, 1), rows);
  return {
    col,
    row,
    x: Math.floor(relX),
    y: Math.floor(relY),
  };
}

export function encodeWheelHorizontalEvent(
  direction: SwipeDirection,
  coords: TerminalMouseCoords,
  encoding: MouseEncoding
): string {
  const code = direction === 'left' ? MOUSE_WHEEL_LEFT_CODE : MOUSE_WHEEL_RIGHT_CODE;
  if (encoding === 'SGR') {
    return `\x1b[<${code};${coords.col};${coords.row}M`;
  }
  if (encoding === 'SGR_PIXELS') {
    return `\x1b[<${code};${coords.x};${coords.y}M`;
  }
  const b = code + 32;
  const cx = coords.col + 32;
  const cy = coords.row + 32;
  if (b > 255 || cx > 255 || cy > 255) {
    return '';
  }
  return `\x1b[M${String.fromCharCode(b, cx, cy)}`;
}

export function encodeMouseClickEvent(
  buttonCode: number,
  coords: TerminalMouseCoords,
  encoding: MouseEncoding,
  release = false
): string {
  if (encoding === 'SGR') {
    return `\x1b[<${buttonCode};${coords.col};${coords.row}${release ? 'm' : 'M'}`;
  }
  if (encoding === 'SGR_PIXELS') {
    return `\x1b[<${buttonCode};${coords.x};${coords.y}${release ? 'm' : 'M'}`;
  }
  const b = (release ? MOUSE_RELEASE_BUTTON_CODE : buttonCode) + 32;
  const cx = coords.col + 32;
  const cy = coords.row + 32;
  if (b > 255 || cx > 255 || cy > 255) {
    return '';
  }
  return `\x1b[M${String.fromCharCode(b, cx, cy)}`;
}

export function encodeButton1ClickEvent(
  coords: TerminalMouseCoords,
  encoding: MouseEncoding,
  release = false
): string {
  return encodeMouseClickEvent(MOUSE_BUTTON_1_CODE, coords, encoding, release);
}

export function encodeButton8ClickEvent(
  coords: TerminalMouseCoords,
  encoding: MouseEncoding,
  release = false
): string {
  return encodeMouseClickEvent(MOUSE_BUTTON_8_CODE, coords, encoding, release);
}

interface TrackedSwipe {
  id: number;
  startX: number;
  startY: number;
  axis: 'undecided' | 'horizontal' | 'vertical';
  fired: boolean;
}

export class TouchHorizontalSwipeTracker {
  private active: TrackedSwipe | null = null;

  onTouchStart(touches: readonly TouchPoint[]): void {
    if (touches.length !== 1) {
      this.active = null;
      return;
    }
    const t = touches[0];
    this.active = {
      id: t.id,
      startX: t.x,
      startY: t.y,
      axis: 'undecided',
      fired: false,
    };
  }

  onTouchMove(touches: readonly TouchPoint[]): SwipeMoveResult {
    if (!this.active) {
      return { lockedHorizontal: false, swipe: null };
    }
    if (touches.length !== 1 || touches[0].id !== this.active.id) {
      this.active = null;
      return { lockedHorizontal: false, swipe: null };
    }

    const t = touches[0];
    const dx = t.x - this.active.startX;
    const dy = t.y - this.active.startY;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);

    if (this.active.axis === 'undecided') {
      if (Math.hypot(dx, dy) >= SWIPE_LOCK_THRESHOLD_PX) {
        this.active.axis =
          absDx >= absDy * SWIPE_AXIS_RATIO ? 'horizontal' : 'vertical';
      }
    }

    if (this.active.axis !== 'horizontal') {
      return { lockedHorizontal: false, swipe: null };
    }

    if (!this.active.fired && absDx >= SWIPE_TRIGGER_THRESHOLD_PX) {
      this.active.fired = true;
      return {
        lockedHorizontal: true,
        swipe: {
          direction: dx < 0 ? 'left' : 'right',
          startX: this.active.startX,
          startY: this.active.startY,
        },
      };
    }

    return { lockedHorizontal: true, swipe: null };
  }

  onTouchEnd(
    changedTouches: readonly TouchPoint[],
    remainingTouchCount: number
  ): SwipeResult | null {
    const tracked = this.active;
    if (!tracked) return null;

    const ended = changedTouches.find((t) => t.id === tracked.id);
    if (!ended) return null;

    this.active = null;

    if (remainingTouchCount > 0 || tracked.fired || tracked.axis === 'vertical') {
      return null;
    }

    const dx = ended.x - tracked.startX;
    const dy = ended.y - tracked.startY;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);

    if (
      absDx >= SWIPE_TRIGGER_THRESHOLD_PX &&
      (tracked.axis === 'horizontal' || absDx >= absDy * SWIPE_AXIS_RATIO)
    ) {
      return {
        direction: dx < 0 ? 'left' : 'right',
        startX: tracked.startX,
        startY: tracked.startY,
      };
    }

    return null;
  }

  onTouchCancel(): void {
    this.active = null;
  }
}

function toTouchPoints(list: TouchList): TouchPoint[] {
  const points: TouchPoint[] = [];
  for (let i = 0; i < list.length; i++) {
    const t = list.item(i);
    if (t) {
      points.push({ id: t.identifier, x: t.clientX, y: t.clientY });
    }
  }
  return points;
}

export interface BindTerminalHorizontalSwipeOptions {
  terminalEl: HTMLElement;
  isActive: () => boolean;
  onSwipe: (direction: SwipeDirection, clientX: number, clientY: number) => void;
  onHorizontalLock?: () => void;
}

export function bindTerminalHorizontalSwipe(
  options: BindTerminalHorizontalSwipeOptions
): () => void {
  const { terminalEl, isActive, onSwipe, onHorizontalLock } = options;
  const tracker = new TouchHorizontalSwipeTracker();

  const handleTouchStart = (ev: TouchEvent): void => {
    if (!isActive()) {
      tracker.onTouchCancel();
      return;
    }
    tracker.onTouchStart(toTouchPoints(ev.touches));
  };

  const handleTouchMove = (ev: TouchEvent): void => {
    if (!isActive()) {
      tracker.onTouchCancel();
      return;
    }
    const result = tracker.onTouchMove(toTouchPoints(ev.touches));
    if (result.lockedHorizontal) {
      ev.preventDefault();
      ev.stopPropagation();
      onHorizontalLock?.();
    }
    if (result.swipe) {
      onSwipe(result.swipe.direction, result.swipe.startX, result.swipe.startY);
    }
  };

  const handleTouchCancel = (): void => {
    tracker.onTouchCancel();
  };

  const handleTouchEnd = (ev: TouchEvent): void => {
    const swipe = tracker.onTouchEnd(
      toTouchPoints(ev.changedTouches),
      ev.touches.length
    );
    if (swipe && isActive()) {
      onSwipe(swipe.direction, swipe.startX, swipe.startY);
    }
  };

  terminalEl.addEventListener('touchstart', handleTouchStart, { passive: true });
  terminalEl.addEventListener('touchmove', handleTouchMove, { passive: false });
  terminalEl.addEventListener('touchcancel', handleTouchCancel, { passive: true });
  terminalEl.addEventListener('touchend', handleTouchEnd, { passive: true });

  return () => {
    terminalEl.removeEventListener('touchstart', handleTouchStart);
    terminalEl.removeEventListener('touchmove', handleTouchMove);
    terminalEl.removeEventListener('touchcancel', handleTouchCancel);
    terminalEl.removeEventListener('touchend', handleTouchEnd);
  };
}

function getTerminalMouseEncoding(terminal: Terminal): MouseEncoding {
  const encoding = (
    terminal as unknown as {
      _core?: { mouseStateService?: { activeEncoding?: string } };
    }
  )._core?.mouseStateService?.activeEncoding;
  if (encoding === 'SGR' || encoding === 'SGR_PIXELS') {
    return encoding;
  }
  return 'DEFAULT';
}

export class TouchSwipeAddon implements ITerminalAddon {
  private unbind: (() => void) | null = null;

  private readonly binaryListeners = new Set<(data: string) => void>();

  /** Like Terminal.onBinary, each character represents one byte. */
  onBinary(listener: (data: string) => void) {
    this.binaryListeners.add(listener);
    return { dispose: () => { this.binaryListeners.delete(listener); } };
  }

  activate(terminal: Terminal): void {
    const targetEl = terminal.element;
    if (!targetEl) {
      throw new Error('TouchSwipeAddon must be loaded after terminal.open()');
    }

    const screenEl = terminal.screenElement ?? targetEl;
    const sendReport = (report: string, encoding: MouseEncoding): void => {
      if (!report) return;
      if (encoding === 'DEFAULT') {
        // Legacy coordinates are single bytes, even above ASCII.
        for (const listener of this.binaryListeners) listener(report);
      } else {
        terminal.input(report, false);
      }
    };
    let suppressGestureClick = false;
    const handleTouchStartGuard = (ev: TouchEvent): void => {
      if (ev.touches.length === 1 && (ev.changedTouches?.length ?? 1) === 1) {
        suppressGestureClick = false;
      } else if (ev.touches.length > 1) {
        suppressGestureClick = true;
      }
    };
    targetEl.addEventListener('touchstart', handleTouchStartGuard, { passive: true });

    const unbindSwipe = bindTerminalHorizontalSwipe({
      terminalEl: targetEl,
      isActive: () => isWheelMouseTrackingActive(terminal.modes.mouseTrackingMode),
      onHorizontalLock: () => {
        suppressGestureClick = true;
      },
      onSwipe: (direction, clientX, clientY) => {
        suppressGestureClick = true;
        const coords = computeTerminalCoords(
          clientX,
          clientY,
          screenEl.getBoundingClientRect(),
          terminal.cols,
          terminal.rows
        );
        if (!coords) return;
        const encoding = getTerminalMouseEncoding(terminal);
        sendReport(encodeWheelHorizontalEvent(direction, coords, encoding), encoding);
      },
    });

    const sendGestureClick = (ev: Event, buttonCode: number): void => {
      if (suppressGestureClick || targetEl.inert) return;
      const mode = terminal.modes.mouseTrackingMode;
      if (mode === 'none') return;
      const { pageX, pageY } = ev as Event & { pageX: number; pageY: number };
      if (!Number.isFinite(pageX) || !Number.isFinite(pageY)) return;
      const scrollX = typeof window !== 'undefined' ? window.scrollX : 0;
      const scrollY = typeof window !== 'undefined' ? window.scrollY : 0;
      const coords = computeTerminalCoords(
        pageX - scrollX,
        pageY - scrollY,
        screenEl.getBoundingClientRect(),
        terminal.cols,
        terminal.rows
      );
      if (!coords) return;
      const encoding = getTerminalMouseEncoding(terminal);
      const press = encodeMouseClickEvent(buttonCode, coords, encoding, false);
      const release = mode === 'x10' ? '' : encodeMouseClickEvent(buttonCode, coords, encoding, true);
      sendReport(press + release, encoding);
    };

    const handleGestureTap = (ev: Event): void => {
      sendGestureClick(ev, MOUSE_BUTTON_1_CODE);
    };
    const handleGestureContextMenu = (ev: Event): void => {
      sendGestureClick(ev, MOUSE_BUTTON_8_CODE);
    };
    screenEl.addEventListener('-xterm-gesturetap', handleGestureTap);
    screenEl.addEventListener('-xterm-gesturecontextmenu', handleGestureContextMenu);

    this.unbind = () => {
      unbindSwipe();
      targetEl.removeEventListener('touchstart', handleTouchStartGuard);
      screenEl.removeEventListener('-xterm-gesturetap', handleGestureTap);
      screenEl.removeEventListener('-xterm-gesturecontextmenu', handleGestureContextMenu);
    };
  }

  dispose(): void {
    this.unbind?.();
    this.unbind = null;
    this.binaryListeners.clear();
  }
}

// Recognize a short, stationary pair independently of terminal mouse tracking.
// Leave scrolling and pinch gestures to the browser until a tap is confirmed.
export function bindTwoFingerTap(element: HTMLElement, onTap: () => void): void {
  const starts = new Map<number, Touch>();
  let startedAt = 0;
  let cancelled = false;

  element.addEventListener('touchstart', (event) => {
    if (event.touches.length === event.changedTouches.length) {
      starts.clear();
      startedAt = event.timeStamp;
      cancelled = false;
    }
    for (const touch of event.changedTouches) starts.set(touch.identifier, touch);
    if (starts.size > 2 || starts.size !== event.touches.length) cancelled = true;
  }, { passive: true });

  function checkMovement(event: TouchEvent): void {
    for (const touch of event.changedTouches) {
      const start = starts.get(touch.identifier);
      if (!start || Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) > 12) {
        cancelled = true;
      }
    }
  }

  element.addEventListener('touchmove', checkMovement, { passive: true });
  element.addEventListener('touchcancel', () => { cancelled = true; });
  element.addEventListener('touchend', (event) => {
    checkMovement(event);
    if (cancelled || starts.size !== 2 || event.timeStamp - startedAt > 300) return;
    event.preventDefault();
    if (event.touches.length === 0) onTap();
  }, { passive: false });
}
