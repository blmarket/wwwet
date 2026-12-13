import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';
import {
  DIST_DIR,
  MIME_TYPES,
  ensureDistBuilt,
  findChromium,
  getFreePort,
} from './e2e-utils.ts';

interface CdpTarget {
  type: string;
  webSocketDebuggerUrl?: string;
}

export class CdpClient {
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

  async dispatchTouchSwipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps = 8
  ): Promise<void> {
    await this.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: fromX, y: fromY, id: 1 }],
    });
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(fromX + (toX - fromX) * t);
      const y = Math.round(fromY + (toY - fromY) * t);
      await this.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y, id: 1 }],
      });
      await new Promise((r) => setTimeout(r, 15));
    }
    await this.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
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

export async function waitForCdpTarget(port: number, timeoutMs = 10000): Promise<string> {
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

export interface LaunchChromiumOptions {
  chromiumBin?: string;
  windowSize?: { width: number; height: number };
  viewport?: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean };
  touchEmulation?: boolean | { maxTouchPoints?: number };
  webAuthn?: boolean;
  hideScrollbars?: boolean;
  userDataDir?: string;
  tmpPrefix?: string;
  initScript?: string;
}

export interface ChromiumSession {
  proc: ChildProcess;
  cdp: CdpClient;
  close(): Promise<void>;
}

export async function launchChromium(options: LaunchChromiumOptions = {}): Promise<ChromiumSession> {
  const chromiumBin = options.chromiumBin ?? findChromium();
  if (!chromiumBin) {
    throw new Error('Chromium binary not found (set WWWET_CHROMIUM_BIN to override)');
  }

  const debugPort = await getFreePort();
  const ownsUserDataDir = !options.userDataDir;
  const userDataDir =
    options.userDataDir ??
    fs.mkdtempSync(path.join(os.tmpdir(), options.tmpPrefix ?? 'wwwet-chromium-'));
  fs.mkdirSync(userDataDir, { recursive: true });

  const winSize = options.windowSize ?? options.viewport;
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
  ];
  if (options.hideScrollbars) {
    args.push('--hide-scrollbars');
  }
  if (winSize) {
    args.push(`--window-size=${winSize.width},${winSize.height}`);
  }
  args.push(`--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`, 'about:blank');

  const proc = spawn(chromiumBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: CdpClient | null = null;

  const close = async (): Promise<void> => {
    cdp?.close();
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
      }
    }
    proc.stderr?.destroy();
    proc.unref();
    if (ownsUserDataDir) {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  };

  try {
    const wsUrl = await waitForCdpTarget(debugPort);
    cdp = await CdpClient.connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    if (options.initScript) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: options.initScript });
    }

    if (options.webAuthn) {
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
    }

    if (options.viewport) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: options.viewport.width,
        height: options.viewport.height,
        deviceScaleFactor: options.viewport.deviceScaleFactor ?? 1,
        mobile: options.viewport.mobile ?? false,
      });
    }

    if (options.touchEmulation) {
      const maxTouchPoints =
        typeof options.touchEmulation === 'object'
          ? (options.touchEmulation.maxTouchPoints ?? 5)
          : 5;
      await cdp.send('Emulation.setTouchEmulationEnabled', {
        enabled: true,
        maxTouchPoints,
      });
    }

    return { proc, cdp, close };
  } catch (err) {
    await close();
    throw err;
  }
}

export function readPngDimensions(png: Buffer): { width: number; height: number } {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.subarray(0, 8).equals(PNG_SIG), 'Output must be a valid PNG');
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

/**
 * Waits until screenshots stop changing (2 consecutive identical frames after a change from
 * `previousPng`), ensuring both terminal text and async image decoding have finished painting.
 */
export async function waitForStableScreenshot(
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

export function assertGoldenScreenshot(
  pngBuf: Buffer,
  opts: {
    goldenPath: string;
    width: number;
    height: number;
    actualTmpName: string;
  }
): void {
  const dims = readPngDimensions(pngBuf);
  assert.equal(dims.width, opts.width);
  assert.equal(dims.height, opts.height);

  const updateGolden =
    process.env.WWWET_UPDATE_GOLDEN === '1' || process.env.UPDATE_GOLDEN === '1';

  if (updateGolden) {
    fs.mkdirSync(path.dirname(opts.goldenPath), { recursive: true });
    fs.writeFileSync(opts.goldenPath, pngBuf);
    return;
  }

  assert.ok(
    fs.existsSync(opts.goldenPath),
    `Golden screenshot missing at ${opts.goldenPath}. Run with WWWET_UPDATE_GOLDEN=1 to generate it.`
  );
  const goldenBuf = fs.readFileSync(opts.goldenPath);
  if (!pngBuf.equals(goldenBuf)) {
    const actualPath = path.join(os.tmpdir(), opts.actualTmpName);
    fs.writeFileSync(actualPath, pngBuf);
    assert.fail(
      `Screenshot does not match golden ${opts.goldenPath} ` +
        `(actual ${pngBuf.length} bytes vs golden ${goldenBuf.length} bytes). ` +
        `Actual image saved to ${actualPath}. Run with WWWET_UPDATE_GOLDEN=1 to update.`
    );
  }
}

export interface DistServerOptions {
  customHandler?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean;
  extraHeaders?: (req: http.IncomingMessage, filePath: string) => Record<string, string>;
  onUpgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;
}

export interface DistServer {
  server: http.Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startDistServer(options: DistServerOptions = {}): Promise<DistServer> {
  ensureDistBuilt();

  const openSockets = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (options.customHandler?.(req, res, url)) {
      return;
    }
    const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(DIST_DIR, relPath);
    if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath);
    const headers: Record<string, string> = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      ...(options.extraHeaders?.(req, filePath) ?? {}),
    };
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });

  if (options.onUpgrade) {
    const onUpgrade = options.onUpgrade;
    server.on('upgrade', (req, socket, head) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
      onUpgrade(req, socket, head);
    });
  }

  const port = await getFreePort();
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));

  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    async close(): Promise<void> {
      for (const sock of openSockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
