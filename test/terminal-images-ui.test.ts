import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT_DIR, waitForCondition } from './helpers/e2e-utils.ts';
import { assertGoldenScreenshot, waitForStableScreenshot } from './helpers/chromium-cdp.ts';
import { startBrowserEtSession } from './helpers/et-backend.ts';

const VIEWPORT_WIDTH = 800;
const VIEWPORT_HEIGHT = 600;

const GOLDEN_SIXEL_PATH = path.join(ROOT_DIR, 'docs', 'terminal-sixel-800x600.png');
const GOLDEN_KITTY_PATH = path.join(ROOT_DIR, 'docs', 'terminal-kitty-800x600.png');

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a deterministic 192x120 RGB PNG with a 6px white border and 4 colored quadrants
 * (red, green, blue, yellow), matching the SIXEL test pattern.
 */
function buildTestPatternPng(): Buffer {
  const width = 192;
  const height = 120;
  const raw = Buffer.alloc(height * (1 + width * 3));

  const white: [number, number, number] = [255, 255, 255];
  const red: [number, number, number] = [235, 64, 64];
  const green: [number, number, number] = [51, 199, 97];
  const blue: [number, number, number] = [56, 133, 242];
  const yellow: [number, number, number] = [242, 204, 46];

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      let color: [number, number, number];
      if (x < 6 || x >= width - 6 || y < 6 || y >= height - 6) {
        color = white;
      } else if (y < height / 2) {
        color = x < width / 2 ? red : green;
      } else {
        color = x < width / 2 ? blue : yellow;
      }
      const off = rowStart + 1 + x * 3;
      raw[off] = color[0];
      raw[off + 1] = color[1];
      raw[off + 2] = color[2];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates a deterministic 192x120 SIXEL sequence with a 6px white border and 4 colored quadrants
 * (red, green, blue, yellow).
 */
function buildTestPatternSixel(): string {
  const palette = [
    '#0;2;100;100;100', // white
    '#1;2;92;25;25', // red
    '#2;2;20;78;38', // green
    '#3;2;22;52;95', // blue
    '#4;2;95;80;18', // yellow
  ].join('');

  const bands: string[] = [];
  // Band 0: 6px white top border
  bands.push('#0!192~');
  // Bands 1..9: 54px top half (white border + red | green + white border)
  for (let i = 0; i < 9; i++) {
    bands.push('#0!6~#1!90~#2!90~#0!6~');
  }
  // Bands 10..18: 54px bottom half (white border + blue | yellow + white border)
  for (let i = 0; i < 9; i++) {
    bands.push('#0!6~#3!90~#4!90~#0!6~');
  }
  // Band 19: 6px white bottom border
  bands.push('#0!192~');

  return `\x1bPq"1;1;192;120${palette}${bands.join('-')}\x1b\\`;
}

/**
 * Encodes a PNG buffer as chunked Kitty Graphics Protocol direct transmission (`a=T,t=d,f=100`),
 * matching the sequence format used by Codex CLI.
 */
function buildKittyChunkedPng(png: Buffer, chunkSize = 2048): string {
  const b64 = png.toString('base64');
  const chunks: string[] = [];
  for (let offset = 0; offset < b64.length; offset += chunkSize) {
    const slice = b64.slice(offset, offset + chunkSize);
    const more = offset + chunkSize < b64.length ? 1 : 0;
    if (offset === 0) {
      chunks.push(`\x1b_Ga=T,t=d,f=100,q=2,m=${more};${slice}\x1b\\`);
    } else {
      chunks.push(`\x1b_Gm=${more};${slice}\x1b\\`);
    }
  }
  return chunks.join('');
}

/**
 * Writes a self-contained terminal program that runs inside the remote PTY.
 * Like a real CLI app (Codex, kitten icat, etc.), it switches stdin to raw mode,
 * probes terminal capabilities over the real PTY round-trip, and renders SIXEL/Kitty images.
 */
function writeProbeAndRenderApp(
  scriptPath: string,
  opts: {
    sixelSeq: string;
    kittySeq: string;
    step1Path: string;
    step2Path: string;
    errorPath: string;
  }
): void {
  const src = `import fs from 'node:fs';

const SIXEL_SEQ = ${JSON.stringify(opts.sixelSeq)};
const KITTY_SEQ = ${JSON.stringify(opts.kittySeq)};
const STEP1_PATH = ${JSON.stringify(opts.step1Path)};
const STEP2_PATH = ${JSON.stringify(opts.step2Path)};
const ERROR_PATH = ${JSON.stringify(opts.errorPath)};

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();

let rxBuf = '';
let rxListeners = [];
process.stdin.on('data', (chunk) => {
  rxBuf += chunk.toString('utf8');
  const listeners = rxListeners;
  rxListeners = [];
  for (const fn of listeners) fn();
});

function waitForPattern(regex, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      const m = rxBuf.match(regex);
      if (m) {
        rxBuf = rxBuf.slice(m.index + m[0].length);
        resolve(m[0]);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error('Timed out waiting for ' + regex + '; buffer=' + JSON.stringify(rxBuf)));
        return;
      }
      rxListeners.push(check);
    };
    setTimeout(() => {
      const m = rxBuf.match(regex);
      if (!m) reject(new Error('Timed out waiting for ' + regex + '; buffer=' + JSON.stringify(rxBuf)));
    }, timeoutMs + 50).unref();
    check();
  });
}

function waitForKey(ch, timeoutMs = 15000) {
  return waitForPattern(new RegExp(ch), timeoutMs);
}

try {
  // Hide cursor for deterministic screenshots
  process.stdout.write('\\x1b[?25l');

  // 1. Probe DA1 (;4 advertises SIXEL)
  rxBuf = '';
  process.stdout.write('\\x1b[c');
  const da1Reply = await waitForPattern(/\\x1b\\[\\?[\\d;]*c/);
  if (!/\\x1b\\[\\?[\\d;]*;4[;\\d]*c/.test(da1Reply)) {
    throw new Error('Expected DA1 reply advertising SIXEL (;4), got: ' + JSON.stringify(da1Reply));
  }

  process.stdout.write('\\x1b[2J\\x1b[H');
  process.stdout.write('SIXEL image golden test\\r\\n' + SIXEL_SEQ + '\\r\\nDone (SIXEL)\\r\\n');
  fs.writeFileSync(STEP1_PATH, JSON.stringify({ da1Reply }));

  await waitForKey('n');

  // 2. Probe Kitty Graphics Protocol (Codex a=q query)
  rxBuf = '';
  process.stdout.write('\\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\\x1b\\\\');
  const queryReply = await waitForPattern(/\\x1b_Gi=31;[^\\x1b]*\\x1b\\\\/);
  if (queryReply !== '\\x1b_Gi=31;OK\\x1b\\\\') {
    throw new Error('Expected Kitty query OK reply, got: ' + JSON.stringify(queryReply));
  }

  process.stdout.write('\\x1b[2J\\x1b[H');
  process.stdout.write('Kitty graphics protocol golden test\\r\\n' + KITTY_SEQ + '\\r\\nDone (Kitty)\\r\\n');
  fs.writeFileSync(STEP2_PATH, JSON.stringify({ queryReply }));

  await waitForKey('q');
  process.stdout.write('\\x1b[?25h');
  process.exit(0);
} catch (err) {
  fs.writeFileSync(ERROR_PATH, err instanceof Error ? err.stack || err.message : String(err));
  process.stdout.write('\\x1b[?25h');
  process.exit(1);
}
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
}

test('E2E black-box: terminal negotiates SIXEL/Kitty capabilities and renders golden screenshots', async (t) => {
  const session = await startBrowserEtSession({
    tmpPrefix: 'wwwet-img-e2e-',
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT, mobile: false },
    waitForFonts: true,
  });
  if (!session) {
    t.skip('chromium, sshd, eternal-terminal, or wwwet-standalone/websockify not available');
    return;
  }

  const { cdp, tmpDir } = session;
  const probeScriptPath = path.join(tmpDir, 'probe-and-render.mjs');
  const step1Path = path.join(tmpDir, 'step1.json');
  const step2Path = path.join(tmpDir, 'step2.json');
  const errorPath = path.join(tmpDir, 'error.txt');
  writeProbeAndRenderApp(probeScriptPath, {
    sixelSeq: buildTestPatternSixel(),
    kittySeq: buildKittyChunkedPng(buildTestPatternPng()),
    step1Path,
    step2Path,
    errorPath,
  });

  try {
    // Launch the probe-and-render terminal app via real keyboard input
    const beforeSixelPng = await cdp.capturePng();
    await session.runShellCommand(`exec node ${JSON.stringify(probeScriptPath)}`);

    await waitForCondition(async () => {
      if (fs.existsSync(errorPath)) {
        throw new Error(`Probe app failed:\n${fs.readFileSync(errorPath, 'utf8')}`);
      }
      return fs.existsSync(step1Path);
    }, 15000);

    const step1 = JSON.parse(fs.readFileSync(step1Path, 'utf8')) as { da1Reply: string };
    assert.match(
      step1.da1Reply,
      /\x1b\[\?[\d;]*;4[;\d]*c/,
      `Expected DA1 reply advertising SIXEL (;4), got: ${JSON.stringify(step1.da1Reply)}`
    );

    const sixelPng = await waitForStableScreenshot(cdp, beforeSixelPng);
    assertGoldenScreenshot(sixelPng, {
      goldenPath: GOLDEN_SIXEL_PATH,
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      actualTmpName: 'wwwet-terminal-sixel-800x600.actual.png',
    });

    // Advance to Kitty graphics probe + image render
    await cdp.pressKey('n', 'n');
    await waitForCondition(async () => {
      if (fs.existsSync(errorPath)) {
        throw new Error(`Probe app failed:\n${fs.readFileSync(errorPath, 'utf8')}`);
      }
      return fs.existsSync(step2Path);
    }, 15000);

    const step2 = JSON.parse(fs.readFileSync(step2Path, 'utf8')) as { queryReply: string };
    assert.equal(
      step2.queryReply,
      '\x1b_Gi=31;OK\x1b\\',
      `Expected Kitty query OK reply, got: ${JSON.stringify(step2.queryReply)}`
    );

    const kittyPng = await waitForStableScreenshot(cdp, sixelPng);
    assertGoldenScreenshot(kittyPng, {
      goldenPath: GOLDEN_KITTY_PATH,
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      actualTmpName: 'wwwet-terminal-kitty-800x600.actual.png',
    });

    // Exit probe app cleanly
    await cdp.pressKey('q', 'q');
  } catch (err) {
    await session.appendDiagnostics(err);
    throw err;
  } finally {
    await session.close();
  }
});
