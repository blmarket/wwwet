import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowserEtSession } from './helpers/et-backend.ts';
import type { CdpClient } from './helpers/chromium-cdp.ts';

async function getElementCenter(
  cdp: CdpClient,
  selector: string
): Promise<{ x: number; y: number }> {
  const pt = await cdp.evaluate<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  assert.ok(pt, `Expected visible element matching ${selector}`);
  return pt;
}

async function touchTap(cdp: CdpClient, x: number, y: number): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ id: 1, x, y }],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await cdp.evaluate<void>(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))`
  );
}

async function mouseClick(cdp: CdpClient, x: number, y: number): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await cdp.evaluate<void>(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))`
  );
}

async function twoFingerTap(
  cdp: CdpClient,
  points = [
    { id: 1, x: 200, y: 200 },
    { id: 2, x: 300, y: 200 },
  ]
): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: points,
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await cdp.evaluate<void>(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))`
  );
}

async function installFocusCounters(cdp: CdpClient): Promise<void> {
  await cdp.evaluate<void>(`(() => {
    const ta = document.querySelector('.xterm-helper-textarea');
    if (!ta) throw new Error('Missing .xterm-helper-textarea');
    window.__focusEvents = { focus: 0, blur: 0 };
    ta.addEventListener('focus', () => { window.__focusEvents.focus++; });
    ta.addEventListener('blur', () => { window.__focusEvents.blur++; });
  })()`);
}

async function readFocusCounters(cdp: CdpClient): Promise<{ focus: number; blur: number }> {
  return cdp.evaluate<{ focus: number; blur: number }>(`({ ...window.__focusEvents })`);
}

async function resetFocusCounters(cdp: CdpClient): Promise<void> {
  await cdp.evaluate<void>(`window.__focusEvents = { focus: 0, blur: 0 };`);
}

test('two-finger taps toggle terminal focus without a toolbar', async (t) => {
  const session = await startBrowserEtSession({
    tmpPrefix: 'wwwet-tablet-',
    viewport: { width: 1024, height: 768, mobile: true },
    touchEmulation: true,
  });
  if (!session) return t.skip('Live ET test dependencies unavailable');
  const { cdp } = session;
  const focused = () =>
    cdp.evaluate<boolean>("Boolean(document.activeElement?.matches('.xterm-helper-textarea'))");
  const points = [
    { id: 1, x: 200, y: 200 },
    { id: 2, x: 300, y: 200 },
  ];
  const touch = (type: string, touchPoints = points) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const tap = async () => {
    await touch('touchStart');
    await touch('touchEnd', []);
  };
  try {
    await tap();
    assert.equal(await focused(), true);
    await tap();
    assert.equal(await focused(), false);
    await touch('touchStart');
    await touch('touchMove', [points[0], { ...points[1], x: 360 }]);
    await touch('touchEnd', []);
    assert.equal(await focused(), false);
    await tap();
    assert.equal(await focused(), true);
  } finally {
    await session.close();
  }
});

test('HUD popover is completely separate from keyboard activation across touch and mouse scenarios', async (t) => {
  const session = await startBrowserEtSession({
    tmpPrefix: 'wwwet-popover-kbd-',
    viewport: { width: 1024, height: 768, mobile: true },
    touchEmulation: true,
  });
  if (!session) return t.skip('Live ET test dependencies unavailable');

  const { cdp } = session;
  const focused = () =>
    cdp.evaluate<boolean>("Boolean(document.activeElement?.matches('.xterm-helper-textarea'))");
  const popoverOpen = () =>
    cdp.evaluate<boolean>("Boolean(document.getElementById('hud-popover') && !document.getElementById('hud-popover').hidden)");
  const fontLabel = () =>
    cdp.evaluate<string>("document.getElementById('btn-font-reset')?.textContent ?? ''");

  try {
    await cdp.send('Page.bringToFront');
    await installFocusCounters(cdp);
    const triggerPt = await getElementCenter(cdp, '#hud-trigger');
    const exposedPt = { x: 240, y: 320 };

    // --- Scenario 1: Initial post-connect state (programmatically focused, virtual keyboard closed) ---
    // Opening and closing popover via green dot must not fire focus or blur on textarea.
    assert.equal(await focused(), true);
    assert.equal(await popoverOpen(), false);
    await resetFocusCounters(cdp);

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true, 'Scenario 1: green dot tap should open popover');
    assert.equal(await focused(), true, 'Scenario 1: opening popover should not blur terminal');
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), false, 'Scenario 1: second green dot tap should close popover');
    assert.equal(await focused(), true, 'Scenario 1: closing popover should preserve focus without re-focusing');
    assert.deepEqual(
      await readFocusCounters(cdp),
      { focus: 0, blur: 0 },
      'Scenario 1: closing popover must not fire focus/blur (which would open iPad keyboard)'
    );

    // --- Scenario 2: Keyboard ON (two-finger tap) -> open popover -> interact -> close via green dot ---
    await twoFingerTap(cdp);
    assert.equal(await focused(), true, 'Scenario 2: two-finger tap should activate keyboard');
    await resetFocusCounters(cdp);

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    assert.equal(await focused(), true, 'Scenario 2: opening popover must keep keyboard active');
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // Tap font controls (A+, A-, reset) and non-button header inside popover
    const incPt = await getElementCenter(cdp, '#btn-font-inc');
    const decPt = await getElementCenter(cdp, '#btn-font-dec');
    const resetPt = await getElementCenter(cdp, '#btn-font-reset');
    const metaPt = await getElementCenter(cdp, '#hud-session');

    await touchTap(cdp, incPt.x, incPt.y);
    assert.equal(await fontLabel(), '15px');
    await touchTap(cdp, metaPt.x, metaPt.y);
    await touchTap(cdp, decPt.x, decPt.y);
    assert.equal(await fontLabel(), '14px');
    await touchTap(cdp, incPt.x, incPt.y);
    assert.equal(await fontLabel(), '15px');
    await touchTap(cdp, resetPt.x, resetPt.y);
    assert.equal(await fontLabel(), '14px');

    assert.equal(await popoverOpen(), true, 'Scenario 2: popover should stay open during font changes');
    assert.equal(await focused(), true, 'Scenario 2: interacting with popover must keep keyboard active');
    assert.deepEqual(
      await readFocusCounters(cdp),
      { focus: 0, blur: 0 },
      'Scenario 2: popover button/header taps must not blur or re-focus textarea'
    );

    // Close via green dot
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), false);
    assert.equal(await focused(), true);
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // Verify keyboardRequested was NOT lost: a single two-finger tap must hide the keyboard
    await twoFingerTap(cdp);
    assert.equal(
      await focused(),
      false,
      'Scenario 2: two-finger tap after popover close should immediately hide keyboard'
    );

    // --- Scenario 3: Keyboard OFF -> open popover -> close via green dot ---
    await resetFocusCounters(cdp);
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    assert.equal(await focused(), false);
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), false);
    assert.equal(
      await focused(),
      false,
      'Scenario 3: closing popover when keyboard is OFF must NOT activate keyboard'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // --- Scenario 4: Keyboard OFF -> open popover -> tap outside backdrop to close ---
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    await touchTap(cdp, exposedPt.x, exposedPt.y);
    assert.equal(await popoverOpen(), false, 'Scenario 4: tapping outside should close popover');
    assert.equal(
      await focused(),
      false,
      'Scenario 4: tapping outside to close popover must NOT focus terminal or open keyboard'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // --- Scenario 5: Keyboard OFF -> open popover -> tap Fullscreen button ---
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    const fsPt = await getElementCenter(cdp, '#btn-fullscreen');
    await touchTap(cdp, fsPt.x, fsPt.y);
    assert.equal(await popoverOpen(), false, 'Scenario 5: Fullscreen tap should close popover');
    assert.equal(
      await focused(),
      false,
      'Scenario 5: Fullscreen tap must NOT activate keyboard'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // --- Scenario 6: Keyboard ON -> open popover -> tap outside backdrop to close ---
    await twoFingerTap(cdp);
    assert.equal(await focused(), true);
    await resetFocusCounters(cdp);

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    await touchTap(cdp, exposedPt.x, exposedPt.y);
    assert.equal(await popoverOpen(), false, 'Scenario 6: tapping outside should close popover');
    assert.equal(
      await focused(),
      true,
      'Scenario 6: tapping outside to close popover must keep keyboard ON'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // --- Scenario 7: While popover is open, two-finger tap & swipe on exposed area do nothing ---
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    await resetFocusCounters(cdp);

    // Two-finger tap on exposed area while keyboard is ON
    await twoFingerTap(cdp);
    assert.equal(
      await popoverOpen(),
      true,
      'Scenario 7: two-finger tap on backdrop must not close popover'
    );
    assert.equal(
      await focused(),
      true,
      'Scenario 7: two-finger tap while popover is open must not toggle keyboard'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // Single-finger swipe/drag on exposed area while popover is open
    await cdp.dispatchTouchSwipe(420, 320, 220, 320);
    assert.equal(
      await popoverOpen(),
      true,
      'Scenario 7: touch swipe outside popover must not close popover'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // Close popover, hide keyboard, re-open popover, verify two-finger tap also does not OPEN keyboard
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), false);
    await twoFingerTap(cdp);
    assert.equal(await focused(), false);

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    await resetFocusCounters(cdp);

    await twoFingerTap(cdp);
    assert.equal(await popoverOpen(), true);
    assert.equal(
      await focused(),
      false,
      'Scenario 7: two-finger tap while popover is open must not open keyboard'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), false);

    // --- Scenario 8: Desktop mouse clicks on green dot, font buttons, and backdrop ---
    // Case 8a: unfocused terminal stays unfocused
    await resetFocusCounters(cdp);
    await mouseClick(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    await mouseClick(cdp, exposedPt.x, exposedPt.y);
    assert.equal(await popoverOpen(), false);
    assert.equal(await focused(), false, 'Scenario 8a: mouse click outside must not focus terminal');
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // Case 8b: focused terminal stays focused across mouse clicks on green dot, A+, and outside
    await twoFingerTap(cdp);
    assert.equal(await focused(), true);
    await resetFocusCounters(cdp);

    await mouseClick(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    const incPt2 = await getElementCenter(cdp, '#btn-font-inc');
    await mouseClick(cdp, incPt2.x, incPt2.y);
    assert.equal(await fontLabel(), '15px');
    await mouseClick(cdp, exposedPt.x, exposedPt.y);
    assert.equal(await popoverOpen(), false);
    assert.equal(
      await focused(),
      true,
      'Scenario 8b: mouse clicks on HUD and backdrop must preserve terminal focus'
    );
    assert.deepEqual(await readFocusCounters(cdp), { focus: 0, blur: 0 });

    // --- Scenario 9: Disconnect button cleanly closes popover and blurs terminal ---
    await touchTap(cdp, triggerPt.x, triggerPt.y);
    assert.equal(await popoverOpen(), true);
    const discPt = await getElementCenter(cdp, '#btn-disconnect');
    await touchTap(cdp, discPt.x, discPt.y);
    assert.equal(await popoverOpen(), false);
    assert.equal(await focused(), false, 'Scenario 9: Disconnect should blur terminal');
    const panelVisible = await cdp.evaluate<boolean>(
      "Boolean(document.getElementById('panel') && !document.getElementById('panel').hidden)"
    );
    assert.equal(panelVisible, true, 'Scenario 9: Disconnect should show setup panel');
  } catch (err) {
    await session.appendDiagnostics(err);
    throw err;
  } finally {
    await session.close();
  }
});
