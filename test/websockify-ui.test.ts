import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const VIEWPORT_WIDTH = 1920;
const VIEWPORT_HEIGHT = 1080;

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const GOLDEN_SCREENSHOT_PATH = path.join(ROOT_DIR, 'docs', 'websockify-error-1920x1080.png');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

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

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payload]);
}

function acceptMockWs(req: http.IncomingMessage, socket: Duplex, initialBytes?: Buffer): void {
  const wsKey = req.headers['sec-websocket-key'];
  if (typeof wsKey !== 'string' || !wsKey) {
    socket.destroy();
    return;
  }
  const acceptKey = crypto
    .createHash('sha1')
    .update(wsKey + WS_GUID)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '',
      '',
    ].join('\r\n')
  );

  if (initialBytes && initialBytes.length > 0) {
    socket.write(encodeWsFrame(0x2, initialBytes));
  }

  socket.on('error', () => {});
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
    const exception = res.exceptionDetails as { text?: string } | undefined;
    if (exception) {
      throw new Error(`Page evaluation failed: ${exception.text || 'unknown error'}`);
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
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
  timeoutMs = 10000,
  intervalMs = 100
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function readPngDimensions(png: Buffer): { width: number; height: number } {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), 'Output must be a valid PNG');
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

test('integration: shows websockify error banner at 1920x1080, matches golden screenshot, and clears on Retry', async (t) => {
  const chromiumBin = findChromium();
  if (!chromiumBin) {
    t.skip('Chromium binary not found (set WWWET_CHROMIUM_BIN to override)');
    return;
  }
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing built dist/index.html at ${DIST_DIR}; run "npm run build" first`);
  }

  let websockifyEnabled = false;
  const openSockets = new Set<Duplex>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(DIST_DIR, relPath);
    if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  server.on('upgrade', (req, socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (!websockifyEnabled || url.pathname !== '/ws') {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = url.searchParams.get('token');
    if (token === 'localhost-ssh') {
      acceptMockWs(req, socket, Buffer.from('SSH-2.0-OpenSSH_9.6\r\n', 'utf8'));
    } else if (token === 'localhost-et') {
      acceptMockWs(req, socket);
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
    }
  });

  const httpPort = await getFreePort();
  await new Promise<void>((resolve) => server.listen(httpPort, '127.0.0.1', () => resolve()));

  const debugPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwwet-chromium-'));
  let browser: ChildProcess | null = null;
  let cdp: CdpClient | null = null;

  try {
    browser = spawn(
      chromiumBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${debugPort}`,
        `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    const cdpUrl = await waitForCdpTarget(debugPort);
    cdp = await CdpClient.connect(cdpUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `Date.prototype.toLocaleTimeString = () => '00:00:00';`,
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });

    // Wait for the websockify error banner to appear and fonts to finish loading
    const bannerState = await waitForCondition(async () => {
      return cdp!.evaluate<{
        visible: boolean;
        title: string;
        errors: string[];
        hint: string;
      } | null>(`(async () => {
        const banner = document.getElementById('ws-error-banner');
        const btn = document.getElementById('btn-recheck-ws');
        if (!banner || banner.hidden || (btn && btn.disabled)) return null;
        if ('fonts' in document) await document.fonts.ready;
        return {
          visible: !banner.hidden,
          title: document.getElementById('ws-error-title')?.textContent?.trim() || '',
          errors: Array.from(document.querySelectorAll('#ws-error-list li')).map((li) => li.textContent?.trim() || ''),
          hint: document.getElementById('ws-error-hint')?.textContent?.trim() || '',
        };
      })()`);
    });

    assert.equal(bannerState.visible, true);
    assert.match(bannerState.title, /websockify/i);
    assert.equal(bannerState.errors.length, 2);
    assert.match(bannerState.errors[0], /localhost-ssh/);
    assert.match(bannerState.errors[1], /localhost-et/);
    assert.match(bannerState.hint, /--target-config/);

    // Capture 1920x1080 screenshot and compare against golden
    const shotRes = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const pngBuf = Buffer.from(String(shotRes.data || ''), 'base64');
    const dims = readPngDimensions(pngBuf);
    assert.equal(dims.width, VIEWPORT_WIDTH);
    assert.equal(dims.height, VIEWPORT_HEIGHT);

    const goldenPath = process.env.WWWET_SCREENSHOT_OUT || GOLDEN_SCREENSHOT_PATH;
    const updateGolden =
      process.env.WWWET_UPDATE_GOLDEN === '1' || process.env.UPDATE_GOLDEN === '1';

    if (updateGolden) {
      fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
      fs.writeFileSync(goldenPath, pngBuf);
    } else {
      assert.ok(
        fs.existsSync(goldenPath),
        `Golden screenshot missing at ${goldenPath}. Run with WWWET_UPDATE_GOLDEN=1 to generate it.`
      );
      const goldenBuf = fs.readFileSync(goldenPath);
      if (!pngBuf.equals(goldenBuf)) {
        const actualPath = path.join(os.tmpdir(), 'wwwet-websockify-error-1920x1080.actual.png');
        fs.writeFileSync(actualPath, pngBuf);
        assert.fail(
          `Screenshot does not match golden ${goldenPath} ` +
            `(actual ${pngBuf.length} bytes vs golden ${goldenBuf.length} bytes). ` +
            `Actual image saved to ${actualPath}. Run with WWWET_UPDATE_GOLDEN=1 to update.`
        );
      }
    }

    // Now enable websockify mock, click Retry, and verify the banner clears
    websockifyEnabled = true;
    await cdp.evaluate(`document.getElementById('btn-recheck-ws')?.click()`);

    const cleared = await waitForCondition(async () => {
      return cdp!.evaluate<boolean>(`(() => {
        const banner = document.getElementById('ws-error-banner');
        const btn = document.getElementById('btn-recheck-ws');
        return Boolean(banner && banner.hidden && btn && !btn.disabled);
      })()`);
    });
    assert.equal(cleared, true);
  } finally {
    cdp?.close();
    if (browser && browser.exitCode === null) {
      browser.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      if (browser.exitCode === null) {
        browser.kill('SIGKILL');
      }
    }
    for (const sock of openSockets) {
      sock.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
