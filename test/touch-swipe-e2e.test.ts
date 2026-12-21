import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { waitForCondition } from './helpers/e2e-utils.ts';
import { startBrowserEtSession } from './helpers/et-backend.ts';
import type { CdpClient } from './helpers/chromium-cdp.ts';

const VIEWPORT_WIDTH = 800;
const VIEWPORT_HEIGHT = 600;

interface TerminalGeometry {
  screen: { left: number; top: number; width: number; height: number };
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
}

function writeMouseRecorderApp(
  scriptPath: string,
  opts: {
    logPath: string;
    phase1Path: string;
    phaseAnyPath: string;
    phasePixelsPath: string;
    phaseSgrRestoredPath: string;
    phase2Path: string;
    phase3Path: string;
    errorPath: string;
  }
): void {
  const src = `import fs from 'node:fs';

const LOG_PATH = ${JSON.stringify(opts.logPath)};
const PHASE1_PATH = ${JSON.stringify(opts.phase1Path)};
const PHASE_ANY_PATH = ${JSON.stringify(opts.phaseAnyPath)};
const PHASE_PIXELS_PATH = ${JSON.stringify(opts.phasePixelsPath)};
const PHASE_SGR_RESTORED_PATH = ${JSON.stringify(opts.phaseSgrRestoredPath)};
const PHASE2_PATH = ${JSON.stringify(opts.phase2Path)};
const PHASE3_PATH = ${JSON.stringify(opts.phase3Path)};
const ERROR_PATH = ${JSON.stringify(opts.errorPath)};

try {
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();

  // Phase 1: enable VT200 + SGR mouse tracking
  process.stdout.write('\\x1b[?1000h\\x1b[?1006h');
  fs.writeFileSync(
    PHASE1_PATH,
    JSON.stringify({ cols: process.stdout.columns, rows: process.stdout.rows })
  );

  process.stdin.on('data', (chunk) => {
    const raw = chunk.toString('latin1');
    fs.appendFileSync(LOG_PATH, JSON.stringify({ raw }) + '\\n');
    if (raw === 'A') {
      // Enable ANY-event + SGR mouse tracking (matching tiri menu/dashboard mode)
      process.stdout.write('\\x1b[?1006l\\x1b[?1000l\\x1b[?1002l\\x1b[?1003l\\x1b[?1006h\\x1b[?1000h\\x1b[?1002h\\x1b[?1003h');
      fs.writeFileSync(PHASE_ANY_PATH, 'ready');
    } else if (raw === 'P') {
      // Enable SGR pixel mode (DECSET 1016)
      process.stdout.write('\\x1b[?1016h');
      fs.writeFileSync(PHASE_PIXELS_PATH, 'ready');
    } else if (raw === 'S') {
      // Restore SGR cell mode (disable 1016, re-enable 1006)
      process.stdout.write('\\x1b[?1016l\\x1b[?1006h');
      fs.writeFileSync(PHASE_SGR_RESTORED_PATH, 'ready');
    } else if (raw === '1') {
      // Phase 2: switch from SGR to DEFAULT mouse encoding
      process.stdout.write('\\x1b[?1006l');
      fs.writeFileSync(PHASE2_PATH, 'ready');
    } else if (raw === '2') {
      // Phase 3: disable mouse tracking completely
      process.stdout.write('\\x1b[?1000l\\x1b[?1002l\\x1b[?1003l');
      fs.writeFileSync(PHASE3_PATH, 'ready');
    } else if (raw === 'q') {
      process.stdout.write('\\x1b[?1000l\\x1b[?1002l\\x1b[?1003l\\x1b[?1006l\\x1b[?1016l');
      process.exit(0);
    }
  });
} catch (err) {
  fs.writeFileSync(ERROR_PATH, String(err?.stack || err));
  process.exit(1);
}
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
}

function readRecordedRaw(logPath: string): string {
  if (!fs.existsSync(logPath)) return '';
  const content = fs.readFileSync(logPath, 'utf8').trim();
  if (!content) return '';
  return content
    .split('\n')
    .map((line) => (JSON.parse(line) as { raw: string }).raw)
    .join('');
}

async function readTerminalGeometry(
  cdp: CdpClient,
  ptySize: { cols: number; rows: number }
): Promise<TerminalGeometry> {
  const dom = await cdp.evaluate<{
    screen: { left: number; top: number; width: number; height: number };
    domRows: number;
  }>(`(() => {
    const screen = document.querySelector('#terminal .xterm-screen');
    if (!screen) throw new Error('Missing .xterm-screen');
    const rect = screen.getBoundingClientRect();
    const domRows = screen.querySelectorAll('.xterm-rows > div').length;
    return {
      screen: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      domRows,
    };
  })()`);
  assert.ok(
    ptySize.cols > 0 && ptySize.rows > 0 && dom.screen.width > 0 && dom.screen.height > 0,
    `Invalid terminal geometry: ${JSON.stringify({ ptySize, dom })}`
  );
  assert.equal(
    dom.domRows,
    ptySize.rows,
    `Rendered DOM row count (${dom.domRows}) should match PTY rows (${ptySize.rows})`
  );
  return {
    screen: dom.screen,
    cols: ptySize.cols,
    rows: ptySize.rows,
    cellWidth: dom.screen.width / ptySize.cols,
    cellHeight: dom.screen.height / ptySize.rows,
  };
}

function expectedCellFromGeometry(
  geom: TerminalGeometry,
  clientX: number,
  clientY: number
): { col: number; row: number } {
  const relX = Math.min(Math.max(clientX - geom.screen.left, 0), geom.screen.width - 1);
  const relY = Math.min(Math.max(clientY - geom.screen.top, 0), geom.screen.height - 1);
  return {
    col: Math.min(Math.max(Math.floor(relX / geom.cellWidth) + 1, 1), geom.cols),
    row: Math.min(Math.max(Math.floor(relY / geom.cellHeight) + 1, 1), geom.rows),
  };
}

function expectedPixelFromGeometry(
  geom: TerminalGeometry,
  clientX: number,
  clientY: number
): { x: number; y: number } {
  const relX = Math.min(Math.max(clientX - geom.screen.left, 0), geom.screen.width - 1);
  const relY = Math.min(Math.max(clientY - geom.screen.top, 0), geom.screen.height - 1);
  return {
    x: Math.floor(relX),
    y: Math.floor(relY),
  };
}

function parseSgrMouseEvents(
  raw: string
): Array<{ code: number; x: number; y: number; suffix: 'M' | 'm'; seq: string }> {
  const matches = [...raw.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)];
  return matches.map((m) => ({
    code: Number(m[1]),
    x: Number(m[2]),
    y: Number(m[3]),
    suffix: m[4] as 'M' | 'm',
    seq: m[0],
  }));
}

async function waitTwoFrames(cdp: CdpClient): Promise<void> {
  await cdp.evaluate<void>(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))`
  );
}

async function dispatchTwoFingerSwipe(
  cdp: CdpClient,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  secondFingerOffsetY = 60,
  steps = 8
): Promise<void> {
  // First finger lands
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: fromX, y: fromY, id: 1 }],
  });
  // Second finger lands before crossing lock/trigger threshold
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: fromX - 4, y: fromY, id: 1 },
      { x: fromX, y: fromY + secondFingerOffsetY, id: 2 },
    ],
  });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(fromX + (toX - fromX) * t);
    const y = Math.round(fromY + (toY - fromY) * t);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x, y, id: 1 },
        { x, y: y + secondFingerOffsetY, id: 2 },
      ],
    });
    await new Promise((r) => setTimeout(r, 15));
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

test('E2E: horizontal touch swipe sends mouse wheel left/right events over live ET session', async (t) => {
  const session = await startBrowserEtSession({
    tmpPrefix: 'wwwet-swipe-e2e-',
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT, mobile: true },
    touchEmulation: true,
  });
  if (!session) {
    t.skip('chromium, sshd, eternal-terminal, or wwwet-standalone/websockify not available');
    return;
  }

  const { cdp, tmpDir } = session;
  const recorderScriptPath = path.join(tmpDir, 'mouse-recorder.mjs');
  const mouseLogPath = path.join(tmpDir, 'mouse-events.jsonl');
  const phase1Path = path.join(tmpDir, 'phase1.ready');
  const phaseAnyPath = path.join(tmpDir, 'phase-any.ready');
  const phasePixelsPath = path.join(tmpDir, 'phase-pixels.ready');
  const phaseSgrRestoredPath = path.join(tmpDir, 'phase-sgr-restored.ready');
  const phase2Path = path.join(tmpDir, 'phase2.ready');
  const phase3Path = path.join(tmpDir, 'phase3.ready');
  const errorPath = path.join(tmpDir, 'error.txt');
  writeMouseRecorderApp(recorderScriptPath, {
    logPath: mouseLogPath,
    phase1Path,
    phaseAnyPath,
    phasePixelsPath,
    phaseSgrRestoredPath,
    phase2Path,
    phase3Path,
    errorPath,
  });

  let syncSeq = 0;
  async function syncRecorder(label: string): Promise<string> {
    const marker = `__SYNC_${++syncSeq}_${label}__`;
    await waitTwoFrames(cdp);
    await cdp.send('Input.insertText', { text: marker });
    await waitForCondition(async () => {
      const raw = readRecordedRaw(mouseLogPath);
      return raw.includes(marker) ? true : false;
    }, 10000);
    return marker;
  }

  async function captureIsolatedGesture(
    label: string,
    gesture: () => Promise<void>
  ): Promise<string> {
    const startMarker = await syncRecorder(`${label}_start`);
    await gesture();
    const endMarker = await syncRecorder(`${label}_end`);
    const raw = readRecordedRaw(mouseLogPath);
    const startIdx = raw.indexOf(startMarker);
    const endIdx = raw.indexOf(endMarker, startIdx + startMarker.length);
    assert.ok(
      startIdx >= 0 && endIdx >= startIdx + startMarker.length,
      `[${label}] Failed to locate sync markers in recorder output: ${JSON.stringify(raw)}`
    );
    return raw.slice(startIdx + startMarker.length, endIdx);
  }

  try {
    // Launch mouse-recorder app inside the live PTY
    await session.runShellCommand(`exec node ${JSON.stringify(recorderScriptPath)}`);

    await waitForCondition(async () => {
      if (fs.existsSync(errorPath)) {
        throw new Error(`Recorder app failed:\n${fs.readFileSync(errorPath, 'utf8')}`);
      }
      return fs.existsSync(phase1Path);
    }, 15000);
    // Wait for browser frames so xterm finishes processing mode-enable sequences
    await waitTwoFrames(cdp);

    const ptySize = JSON.parse(fs.readFileSync(phase1Path, 'utf8')) as {
      cols: number;
      rows: number;
    };
    const geom = await readTerminalGeometry(cdp, ptySize);

    // --- Phase 1: SGR mouse tracking (?1000h + ?1006h) ---
    // Swipe LEFT with slight vertical drift (18px) across distinct start/end cells
    const leftStart = { x: 500, y: 300 };
    const leftEnd = { x: 260, y: 318 };
    const expectedLeftStartCell = expectedCellFromGeometry(geom, leftStart.x, leftStart.y);
    const expectedLeftEndCell = expectedCellFromGeometry(geom, leftEnd.x, leftEnd.y);
    assert.notDeepEqual(
      expectedLeftStartCell,
      expectedLeftEndCell,
      'SGR left swipe must use distinct start and end cells'
    );

    const leftOutput = await captureIsolatedGesture('sgr_left', () =>
      cdp.dispatchTouchSwipe(leftStart.x, leftStart.y, leftEnd.x, leftEnd.y)
    );
    const leftEvents = parseSgrMouseEvents(leftOutput);
    assert.deepEqual(
      leftEvents.map((e) => e.seq),
      [`\x1b[<66;${expectedLeftStartCell.col};${expectedLeftStartCell.row}M`],
      `[sgr_left] Expected exactly one SGR wheel-left report at starting cell ` +
        `(${expectedLeftStartCell.col},${expectedLeftStartCell.row}) with no vertical wheel, ` +
        `observed: ${JSON.stringify(leftOutput)}`
    );

    // Swipe RIGHT across distinct start/end cells
    const rightStart = { x: 260, y: 300 };
    const rightEnd = { x: 520, y: 290 };
    const expectedRightStartCell = expectedCellFromGeometry(geom, rightStart.x, rightStart.y);
    const expectedRightEndCell = expectedCellFromGeometry(geom, rightEnd.x, rightEnd.y);
    assert.notDeepEqual(
      expectedRightStartCell,
      expectedRightEndCell,
      'SGR right swipe must use distinct start and end cells'
    );

    const rightOutput = await captureIsolatedGesture('sgr_right', () =>
      cdp.dispatchTouchSwipe(rightStart.x, rightStart.y, rightEnd.x, rightEnd.y)
    );
    const rightEvents = parseSgrMouseEvents(rightOutput);
    assert.deepEqual(
      rightEvents.map((e) => e.seq),
      [`\x1b[<67;${expectedRightStartCell.col};${expectedRightStartCell.row}M`],
      `[sgr_right] Expected exactly one SGR wheel-right report at starting cell ` +
        `(${expectedRightStartCell.col},${expectedRightStartCell.row}) with no vertical wheel, ` +
        `observed: ${JSON.stringify(rightOutput)}`
    );

    // Single-finger tap -> SGR button 1 press + release
    const tapPoint = { x: 340, y: 250 };
    const expectedTapCell = expectedCellFromGeometry(geom, tapPoint.x, tapPoint.y);
    const tapOutput = await captureIsolatedGesture('sgr_tap', async () => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ id: 1, x: tapPoint.x, y: tapPoint.y }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
    });
    const tapEvents = parseSgrMouseEvents(tapOutput);
    assert.deepEqual(
      tapEvents.map((e) => e.seq),
      [
        `\x1b[<0;${expectedTapCell.col};${expectedTapCell.row}M`,
        `\x1b[<0;${expectedTapCell.col};${expectedTapCell.row}m`,
      ],
      `[sgr_tap] Expected button 1 press + release at (${expectedTapCell.col},${expectedTapCell.row}), ` +
        `observed: ${JSON.stringify(tapOutput)}`
    );

    // Two-finger tap -> must not send mouse click reports
    const twoFingerTapOutput = await captureIsolatedGesture('sgr_two_finger_tap', async () => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { id: 1, x: 260, y: 240 },
          { id: 2, x: 360, y: 240 },
        ],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
    });
    assert.deepEqual(
      parseSgrMouseEvents(twoFingerTapOutput),
      [],
      `[sgr_two_finger_tap] Expected no mouse click on two-finger tap, observed: ${JSON.stringify(twoFingerTapOutput)}`
    );

    // ANY-event SGR mode (?1000h + ?1002h + ?1003h + ?1006h, as used by tiri menus/dashboard)
    await cdp.pressKey('A', 'A');
    await waitForCondition(async () => fs.existsSync(phaseAnyPath), 5000);
    await waitTwoFrames(cdp);

    const anyTapPoint = { x: 420, y: 310 };
    const expectedAnyTapCell = expectedCellFromGeometry(geom, anyTapPoint.x, anyTapPoint.y);
    const anyTapOutput = await captureIsolatedGesture('sgr_any_tap', async () => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ id: 1, x: anyTapPoint.x, y: anyTapPoint.y }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
    });
    assert.deepEqual(
      parseSgrMouseEvents(anyTapOutput).map((e) => e.seq),
      [
        `\x1b[<0;${expectedAnyTapCell.col};${expectedAnyTapCell.row}M`,
        `\x1b[<0;${expectedAnyTapCell.col};${expectedAnyTapCell.row}m`,
      ],
      `[sgr_any_tap] Expected button 1 press + release in ANY mode at ` +
        `(${expectedAnyTapCell.col},${expectedAnyTapCell.row}), observed: ${JSON.stringify(anyTapOutput)}`
    );

    // --- SGR pixel mode (DECSET 1016) ---
    await cdp.pressKey('P', 'P');
    await waitForCondition(async () => fs.existsSync(phasePixelsPath), 5000);
    await waitTwoFrames(cdp);

    const pixelStart = { x: 430, y: 275 };
    const pixelEnd = { x: 220, y: 280 };
    const expectedPixelStart = expectedPixelFromGeometry(geom, pixelStart.x, pixelStart.y);
    const pixelStartCell = expectedCellFromGeometry(geom, pixelStart.x, pixelStart.y);
    assert.notEqual(
      expectedPixelStart.x,
      pixelStartCell.col,
      'SGR pixel test point must have distinct pixel X and cell col'
    );
    assert.notEqual(
      expectedPixelStart.y,
      pixelStartCell.row,
      'SGR pixel test point must have distinct pixel Y and cell row'
    );

    // Cross-check xterm's native SGR_PIXELS mouse reporting convention at the exact same point
    const nativeClickOutput = await captureIsolatedGesture('sgr_pixels_native_click', async () => {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pixelStart.x,
        y: pixelStart.y,
        button: 'left',
        clickCount: 1,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pixelStart.x,
        y: pixelStart.y,
        button: 'left',
        clickCount: 1,
      });
    });
    const nativePress = parseSgrMouseEvents(nativeClickOutput).find(
      (e) => e.code === 0 && e.suffix === 'M'
    );
    assert.ok(
      nativePress,
      `[sgr_pixels_native_click] Expected native SGR_PIXELS mouse press, observed: ${JSON.stringify(nativeClickOutput)}`
    );
    assert.deepEqual(
      { x: nativePress.x, y: nativePress.y },
      expectedPixelStart,
      `[sgr_pixels_native_click] Geometry pixel coords should match xterm native press ` +
        `(${nativePress.x},${nativePress.y})`
    );

    const pixelLeftOutput = await captureIsolatedGesture('sgr_pixels_left', () =>
      cdp.dispatchTouchSwipe(pixelStart.x, pixelStart.y, pixelEnd.x, pixelEnd.y)
    );
    const pixelLeftEvents = parseSgrMouseEvents(pixelLeftOutput);
    assert.deepEqual(
      pixelLeftEvents.map((e) => e.seq),
      [`\x1b[<66;${nativePress.x};${nativePress.y}M`],
      `[sgr_pixels_left] Expected exactly one SGR_PIXELS wheel-left report at ` +
        `(${nativePress.x},${nativePress.y}), observed: ${JSON.stringify(pixelLeftOutput)}`
    );

    const pixelRightOutput = await captureIsolatedGesture('sgr_pixels_right', () =>
      cdp.dispatchTouchSwipe(pixelStart.x, pixelStart.y, pixelStart.x + 210, pixelStart.y - 5)
    );
    const pixelRightEvents = parseSgrMouseEvents(pixelRightOutput);
    assert.deepEqual(
      pixelRightEvents.map((e) => e.seq),
      [`\x1b[<67;${nativePress.x};${nativePress.y}M`],
      `[sgr_pixels_right] Expected exactly one SGR_PIXELS wheel-right report at ` +
        `(${nativePress.x},${nativePress.y}), observed: ${JSON.stringify(pixelRightOutput)}`
    );

    // Restore SGR cell mode (?1016l + ?1006h)
    await cdp.pressKey('S', 'S');
    await waitForCondition(async () => fs.existsSync(phaseSgrRestoredPath), 5000);
    await waitTwoFrames(cdp);

    // --- HUD popover open/close guard ---
    const popoverStart = { x: 460, y: 360 };
    const popoverEnd = { x: 220, y: 360 };
    const expectedPopoverCell = expectedCellFromGeometry(geom, popoverStart.x, popoverStart.y);

    const hudStartMarker = await syncRecorder('hud_popover_open_start');
    await cdp.evaluate<void>(`document.getElementById('hud-trigger').click()`);
    const popoverRect = await waitForCondition(async () => {
      return cdp.evaluate<{ left: number; top: number; right: number; bottom: number } | null>(`(() => {
        const pop = document.getElementById('hud-popover');
        if (!pop || pop.hidden) return null;
        const r = pop.getBoundingClientRect();
        return r.width > 0 && r.height > 0
          ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
          : null;
      })()`);
    }, 5000);
    assert.ok(
      popoverStart.x < popoverRect.left ||
        popoverStart.x > popoverRect.right ||
        popoverStart.y < popoverRect.top ||
        popoverStart.y > popoverRect.bottom,
      `[hud_popover_open] Swipe start (${popoverStart.x},${popoverStart.y}) must be on exposed terminal space outside popover ${JSON.stringify(popoverRect)}`
    );

    await cdp.dispatchTouchSwipe(popoverStart.x, popoverStart.y, popoverEnd.x, popoverEnd.y);
    await waitTwoFrames(cdp);

    // Close popover through the UI (also restores focus to terminal) before syncing
    await cdp.evaluate<void>(`document.getElementById('hud-trigger').click()`);
    await waitForCondition(
      async () =>
        cdp.evaluate<boolean>(`Boolean(document.getElementById('hud-popover')?.hidden)`),
      5000
    );
    const hudEndMarker = await syncRecorder('hud_popover_open_end');
    const rawAfterPopover = readRecordedRaw(mouseLogPath);
    const hudStartIdx = rawAfterPopover.indexOf(hudStartMarker);
    const hudEndIdx = rawAfterPopover.indexOf(hudEndMarker, hudStartIdx + hudStartMarker.length);
    const popoverOpenOutput = rawAfterPopover.slice(
      hudStartIdx + hudStartMarker.length,
      hudEndIdx
    );
    const popoverOpenHoriz = parseSgrMouseEvents(popoverOpenOutput).filter(
      (e) => e.code === 66 || e.code === 67
    );
    assert.deepEqual(
      popoverOpenHoriz,
      [],
      `[hud_popover_open] Expected no horizontal wheel report while HUD popover is open, ` +
        `observed: ${JSON.stringify(popoverOpenOutput)}`
    );

    // Repeat the exact same swipe after closing popover -> normal handling resumes
    const popoverClosedOutput = await captureIsolatedGesture('hud_popover_closed', () =>
      cdp.dispatchTouchSwipe(popoverStart.x, popoverStart.y, popoverEnd.x, popoverEnd.y)
    );
    const popoverClosedEvents = parseSgrMouseEvents(popoverClosedOutput);
    assert.deepEqual(
      popoverClosedEvents.map((e) => e.seq),
      [`\x1b[<66;${expectedPopoverCell.col};${expectedPopoverCell.row}M`],
      `[hud_popover_closed] Expected horizontal wheel-left to resume after closing popover ` +
        `at (${expectedPopoverCell.col},${expectedPopoverCell.row}), observed: ${JSON.stringify(popoverClosedOutput)}`
    );

    // --- Negative gesture checks while tracking is active ---
    // 1. Short horizontal drag below 48 CSS pixels (36px) -> no horizontal report
    const shortDragOutput = await captureIsolatedGesture('short_horizontal_drag', () =>
      cdp.dispatchTouchSwipe(400, 300, 364, 300)
    );
    const shortDragHoriz = parseSgrMouseEvents(shortDragOutput).filter(
      (e) => e.code === 66 || e.code === 67
    );
    assert.deepEqual(
      shortDragHoriz,
      [],
      `[short_horizontal_drag] Expected no horizontal wheel report for 36px drag (<48px), ` +
        `observed: ${JSON.stringify(shortDragOutput)}`
    );

    // 2. Diagonal drag with equal horizontal and vertical movement (120px, 120px) -> no horizontal report (vertical allowed)
    const diagonalOutput = await captureIsolatedGesture('diagonal_drag', () =>
      cdp.dispatchTouchSwipe(480, 420, 360, 300)
    );
    const diagonalHoriz = parseSgrMouseEvents(diagonalOutput).filter(
      (e) => e.code === 66 || e.code === 67
    );
    assert.deepEqual(
      diagonalHoriz,
      [],
      `[diagonal_drag] Expected no horizontal wheel report for 45-degree diagonal drag, ` +
        `observed: ${JSON.stringify(diagonalOutput)}`
    );

    // 3. Two-finger gesture (both touches begin before crossing threshold) -> no horizontal report (vertical allowed)
    const twoFingerOutput = await captureIsolatedGesture('two_finger_gesture', () =>
      dispatchTwoFingerSwipe(cdp, 500, 260, 260, 260)
    );
    const twoFingerHoriz = parseSgrMouseEvents(twoFingerOutput).filter(
      (e) => e.code === 66 || e.code === 67
    );
    assert.deepEqual(
      twoFingerHoriz,
      [],
      `[two_finger_gesture] Expected no horizontal wheel report for two-finger horizontal drag, ` +
        `observed: ${JSON.stringify(twoFingerOutput)}`
    );

    // --- Existing vertical scrolling check ---
    // Vertical swipe UP -> xterm emits vertical wheel (64/65), NOT horizontal wheel (66/67)
    const verticalOutput = await captureIsolatedGesture('vertical_scroll', () =>
      cdp.dispatchTouchSwipe(400, 420, 405, 220)
    );
    const verticalEvents = parseSgrMouseEvents(verticalOutput);
    assert.ok(
      verticalEvents.some((e) => e.code === 64 || e.code === 65),
      `[vertical_scroll] Expected vertical wheel report (64/65), observed: ${JSON.stringify(verticalOutput)}`
    );
    assert.deepEqual(
      verticalEvents.filter((e) => e.code === 66 || e.code === 67),
      [],
      `[vertical_scroll] Vertical swipe should not emit wheel-left/right, observed: ${JSON.stringify(verticalOutput)}`
    );

    // --- Phase 2: DEFAULT mouse encoding (?1006l, ?1000h still active) ---
    await cdp.pressKey('1', '1');
    await waitForCondition(async () => fs.existsSync(phase2Path), 5000);
    await waitTwoFrames(cdp);

    const defaultOutput = await captureIsolatedGesture('default_encoding_left', () =>
      cdp.dispatchTouchSwipe(480, 260, 280, 260)
    );
    const defaultLeftByte = String.fromCharCode(66 + 32); // 'b'
    assert.ok(
      defaultOutput.includes(`\x1b[M${defaultLeftByte}`),
      `[default_encoding_left] Expected DEFAULT mouse wheel-left report, observed: ${JSON.stringify(defaultOutput)}`
    );

    // --- Phase 3: Mouse tracking disabled (?1000l) ---
    await cdp.pressKey('2', '2');
    await waitForCondition(async () => fs.existsSync(phase3Path), 5000);
    await waitTwoFrames(cdp);

    const disabledOutput = await captureIsolatedGesture('tracking_disabled', async () => {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ id: 1, x: 340, y: 250 }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      await cdp.dispatchTouchSwipe(480, 260, 280, 260);
      await cdp.dispatchTouchSwipe(280, 260, 480, 260);
    });
    assert.equal(
      disabledOutput,
      '',
      `[tracking_disabled] Expected no mouse events when mouse tracking is disabled, observed: ${JSON.stringify(disabledOutput)}`
    );

    // Exit recorder app cleanly
    await cdp.pressKey('q', 'q');
  } catch (err) {
    await session.appendDiagnostics(err);
    throw err;
  } finally {
    await session.close();
  }
});
