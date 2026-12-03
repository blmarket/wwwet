import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

const VIEWPORT_WIDTH = 800;
const VIEWPORT_HEIGHT = 600;

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const GOLDEN_SIXEL_PATH = path.join(ROOT_DIR, 'docs', 'terminal-sixel-800x600.png');
const GOLDEN_KITTY_PATH = path.join(ROOT_DIR, 'docs', 'terminal-kitty-800x600.png');

function findBin(name: string, nixAttr?: string, envOverride?: string): string | null {
  if (envOverride) {
    const envVal = process.env[envOverride];
    if (envVal && fs.existsSync(envVal)) {
      return envVal;
    }
  }
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8' }).trim();
    if (out) return out;
  } catch {
    // try nix store
  }
  if (nixAttr) {
    try {
      const storePath = execFileSync(
        'nix',
        ['build', '--no-link', '--print-out-paths', nixAttr],
        { encoding: 'utf8' }
      ).trim();
      const candidate = path.join(storePath, 'bin', name);
      if (storePath && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function findChromium(): string | null {
  const candidates = [
    process.env.WWWET_CHROMIUM_BIN,
    'chromium',
    'chromium-browser',
    'google-chrome',
  ].filter((v): v is string => Boolean(v));

  for (const name of candidates) {
    if (path.isAbsolute(name) && fs.existsSync(name)) {
      return name;
    }
    try {
      const resolved = execFileSync('which', [name], { encoding: 'utf8' }).trim();
      if (resolved) return resolved;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') {
        s.close(() => reject(new Error('Failed to get free port')));
        return;
      }
      const { port } = addr;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function waitForPort(port: number, host = '127.0.0.1', timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host, port }, () => {
          sock.destroy();
          resolve();
        });
        sock.on('error', reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error(`Timed out waiting for ${host}:${port}`);
}

interface CdpTarget {
  type: string;
  webSocketDebuggerUrl?: string;
}

class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error(`Failed to connect CDP at ${wsUrl}`)), {
        once: true,
      });
    });
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const exception = res.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (exception) {
      throw new Error(
        `Page evaluation failed: ${exception.exception?.description || exception.text || 'unknown error'}`
      );
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  }

  async capturePng(): Promise<Buffer> {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    return Buffer.from(String(shot.data || ''), 'base64');
  }

  async pressKey(key: string, text?: string): Promise<void> {
    const keyCode = key === 'Enter' ? 13 : key.length === 1 ? key.charCodeAt(0) : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      text: text ?? (key === 'Enter' ? '\r' : key),
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForCdpTarget(port: number, timeoutMs = 10000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const targets = (await resp.json()) as CdpTarget[];
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          return page.webSocketDebuggerUrl;
        }
      }
    } catch {
      // retry until Chromium is ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for Chromium CDP on port ${port}`);
}

async function waitForCondition<T>(
  fn: () => Promise<T | null | false>,
  timeoutMs = 15000,
  intervalMs = 50
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

/**
 * Waits until screenshots stop changing (2 consecutive identical frames after a change from
 * `previousPng`), ensuring both terminal text and async image decoding have finished painting.
 */
async function waitForStableScreenshot(
  cdp: CdpClient,
  previousPng: Buffer | null,
  timeoutMs = 10000
): Promise<Buffer> {
  const deadline = Date.now() + timeoutMs;
  let lastPng: Buffer | null = null;
  let stableCount = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const current = await cdp.capturePng();
    if (previousPng && current.equals(previousPng)) {
      lastPng = current;
      stableCount = 0;
      continue;
    }
    if (lastPng && current.equals(lastPng)) {
      stableCount += 1;
      if (stableCount >= 2) {
        return current;
      }
    } else {
      lastPng = current;
      stableCount = 0;
    }
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for screenshot to stabilize`);
}

function readPngDimensions(png: Buffer): { width: number; height: number } {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), 'Output must be a valid PNG');
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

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

function assertGoldenScreenshot(pngBuf: Buffer, goldenPath: string, actualTmpName: string): void {
  const dims = readPngDimensions(pngBuf);
  assert.equal(dims.width, VIEWPORT_WIDTH);
  assert.equal(dims.height, VIEWPORT_HEIGHT);

  const updateGolden =
    process.env.WWWET_UPDATE_GOLDEN === '1' || process.env.UPDATE_GOLDEN === '1';

  if (updateGolden) {
    fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
    fs.writeFileSync(goldenPath, pngBuf);
    return;
  }

  assert.ok(
    fs.existsSync(goldenPath),
    `Golden screenshot missing at ${goldenPath}. Run with WWWET_UPDATE_GOLDEN=1 to generate it.`
  );
  const goldenBuf = fs.readFileSync(goldenPath);
  if (!pngBuf.equals(goldenBuf)) {
    const actualPath = path.join(os.tmpdir(), actualTmpName);
    fs.writeFileSync(actualPath, pngBuf);
    assert.fail(
      `Screenshot does not match golden ${goldenPath} ` +
        `(actual ${pngBuf.length} bytes vs golden ${goldenBuf.length} bytes). ` +
        `Actual image saved to ${actualPath}. Run with WWWET_UPDATE_GOLDEN=1 to update.`
    );
  }
}

test('E2E black-box: terminal negotiates SIXEL/Kitty capabilities and renders golden screenshots', async (t) => {
  const chromiumBin = findChromium();
  const etserverBin = findBin('etserver', 'nixpkgs#eternal-terminal');
  const standaloneBin = findBin('wwwet-standalone', '.#standalone', 'WWWET_STANDALONE');
  const websockifyBin = standaloneBin
    ? null
    : findBin('websockify', 'nixpkgs#python3Packages.websockify');
  const sshdBin = findBin('sshd');

  if (!chromiumBin || !etserverBin || !sshdBin || (!standaloneBin && !websockifyBin)) {
    t.skip('chromium, sshd, eternal-terminal, or wwwet-standalone/websockify not available');
    return;
  }
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing built dist/index.html at ${DIST_DIR}; run "npm run build" first`);
  }

  const etBinDir = path.dirname(etserverBin);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwwet-img-e2e-'));
  const webDir = path.join(tmpDir, 'web');
  const logDir = path.join(tmpDir, 'logs');
  const userDataDir = path.join(tmpDir, 'chrome-profile');
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const sshdPort = await getFreePort();
  const etPort = await getFreePort();
  const wsPort = await getFreePort();
  const cdpPort = await getFreePort();

  const serverFifo = path.join(tmpDir, 'etserver.idpasskey.fifo');
  const hostKeyPath = path.join(tmpDir, 'ssh_host_ed25519_key');
  const authKeysPath = path.join(tmpDir, 'authorized_keys');
  const sshdConfigPath = path.join(tmpDir, 'sshd_config');
  const targetsPath = path.join(tmpDir, 'targets.conf');

  // Prepare web root: symlink built dist/ assets and provide test config.json
  for (const entry of fs.readdirSync(DIST_DIR)) {
    if (entry === 'config.json') continue;
    fs.symlinkSync(path.join(DIST_DIR, entry), path.join(webDir, entry));
  }
  fs.writeFileSync(
    path.join(webDir, 'config.json'),
    JSON.stringify(
      {
        wsPath: '/ws',
        targets: [
          {
            id: 'localhost',
            label: 'localhost',
            user: os.userInfo().username,
            sshToken: 'localhost-ssh',
            etToken: 'localhost-et',
            etTerminalPath: path.join(etBinDir, 'etterminal'),
            etServerFifo: serverFifo,
          },
        ],
      },
      null,
      2
    )
  );

  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', hostKeyPath], { stdio: 'ignore' });
  fs.writeFileSync(authKeysPath, '', { mode: 0o600 });

  fs.writeFileSync(
    sshdConfigPath,
    [
      `Port ${sshdPort}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKeyPath}`,
      `AuthorizedKeysFile ${authKeysPath}`,
      'StrictModes no',
      'PubkeyAuthentication yes',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      'PidFile none',
    ].join('\n') + '\n'
  );

  fs.writeFileSync(
    targetsPath,
    `localhost-ssh: 127.0.0.1:${sshdPort}\nlocalhost-et: 127.0.0.1:${etPort}\n`
  );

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

  const sshdProc = spawn(sshdBin, ['-D', '-e', '-f', sshdConfigPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  const etserverProc = spawn(
    etserverBin,
    [
      '--port',
      String(etPort),
      '--bind_ip',
      '127.0.0.1',
      '--serverfifo',
      serverFifo,
      '--logdir',
      logDir,
      '--verbose',
      '1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
  );

  const serverProc = standaloneBin
    ? spawn(
        standaloneBin,
        [
          '--listen',
          `127.0.0.1:${wsPort}`,
          '--web',
          webDir,
          '--target-config',
          targetsPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
      )
    : spawn(
        websockifyBin!,
        [
          '--web',
          webDir,
          '--file-only',
          '--token-plugin',
          'TokenFile',
          '--token-source',
          targetsPath,
          `127.0.0.1:${wsPort}`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
      );

  let chromiumProc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  let etLogs = '';
  let wsLogs = '';
  etserverProc.stderr.on('data', (d: Buffer) => (etLogs += d.toString()));
  etserverProc.stdout.on('data', (d: Buffer) => (etLogs += d.toString()));
  serverProc.stderr.on('data', (d: Buffer) => (wsLogs += d.toString()));
  serverProc.stdout.on('data', (d: Buffer) => (wsLogs += d.toString()));

  try {
    await waitForPort(sshdPort);
    await waitForPort(etPort);
    await waitForPort(wsPort);

    chromiumProc = spawn(
      chromiumBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--hide-scrollbars',
        `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    const wsUrl = await waitForCdpTarget(cdpPort);
    cdp = await CdpClient.connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: false,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Use localhost (not 127.0.0.1) so WebAuthn rpId is a valid domain in a secure context
    await cdp.send('Page.navigate', { url: `http://localhost:${wsPort}/` });

    // Wait for UI + Fira Code fonts to finish loading
    await waitForCondition(async () => {
      return cdp!.evaluate<boolean>(`(async () => {
        const btn = document.getElementById('btn-register-key');
        const userInput = document.getElementById('input-user');
        if (!btn || !userInput || !userInput.value) return false;
        if (document.fonts) {
          await document.fonts.ready;
          if (!document.fonts.check("400 14px 'Fira Code'")) return false;
          if (!document.fonts.check("700 14px 'Fira Code'")) return false;
        }
        return true;
      })()`);
    });

    // 1. Register hardware WebAuthn key through the UI and authorize it in sshd
    await cdp.evaluate<void>(`document.getElementById('btn-register-key').click()`);
    const authorizedKeyLine = await waitForCondition(async () => {
      const val = await cdp!.evaluate<string>(
        `document.getElementById('authkeys-out')?.value?.trim() || ''`
      );
      return val.startsWith('sk-ecdsa-sha2-nistp256@openssh.com ') ? val : false;
    });
    fs.writeFileSync(authKeysPath, `${authorizedKeyLine}\n`, { mode: 0o600 });

    // 2. Connect via the UI (WebAuthn SSH -> etterminal bootstrap -> live ET session)
    await cdp.evaluate<void>(`document.getElementById('btn-panel-connect').click()`);
    await waitForCondition(async () => {
      return cdp!.evaluate<boolean>(`(() => {
        const panel = document.getElementById('panel');
        const hud = document.getElementById('session-hud');
        const dot = document.getElementById('status-dot');
        return Boolean(panel?.hidden && !hud?.hidden && dot?.classList.contains('connected'));
      })()`);
    }, 20000);

    // Give the login shell a moment to start and accept input
    await new Promise((r) => setTimeout(r, 400));

    // 3. Launch the probe-and-render terminal app via real keyboard input
    const beforeSixelPng = await cdp.capturePng();
    await cdp.send('Input.insertText', { text: `exec node ${JSON.stringify(probeScriptPath)}` });
    await cdp.pressKey('Enter');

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
    assertGoldenScreenshot(sixelPng, GOLDEN_SIXEL_PATH, 'wwwet-terminal-sixel-800x600.actual.png');

    // 4. Advance to Kitty graphics probe + image render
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
    assertGoldenScreenshot(kittyPng, GOLDEN_KITTY_PATH, 'wwwet-terminal-kitty-800x600.actual.png');

    // Exit probe app cleanly
    await cdp.pressKey('q', 'q');
  } catch (err) {
    if (err instanceof Error) {
      const pageLog = cdp
        ? await cdp
            .evaluate<string>(`document.getElementById('log-box')?.textContent || ''`)
            .catch(() => '')
        : '';
      err.message += `\n--- page log ---\n${pageLog}\n--- etserver logs ---\n${etLogs}\n--- server logs ---\n${wsLogs}`;
    }
    throw err;
  } finally {
    cdp?.close();
    if (chromiumProc) {
      chromiumProc.kill('SIGKILL');
    }
    for (const proc of [serverProc, sshdProc, etserverProc]) {
      if (proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          proc.kill('SIGKILL');
        }
      } else {
        proc.kill('SIGKILL');
      }
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      proc.unref();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
