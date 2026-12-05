import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";
const ALLOWED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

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
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for Chromium CDP on port ${port}`);
}

async function waitForCondition<T>(
  fn: () => Promise<T | null | false>,
  timeoutMs = 10000,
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

test('integration: shows CSP warning banner when server blocks WASM/blob and clears when allowed', async (t) => {
  const chromiumBin = findChromium();
  if (!chromiumBin) {
    t.skip('Chromium binary not found (set WWWET_CHROMIUM_BIN to override)');
    return;
  }
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing built dist/index.html at ${DIST_DIR}; run "npm run build" first`);
  }

  let currentCsp = STRICT_CSP;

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
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Security-Policy': currentCsp,
    });
    fs.createReadStream(filePath).pipe(res);
  });

  const httpPort = await getFreePort();
  await new Promise<void>((resolve) => server.listen(httpPort, '127.0.0.1', () => resolve()));

  const debugPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwwet-csp-ui-'));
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
        '--window-size=1280,800',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    const cdpUrl = await waitForCdpTarget(debugPort);
    cdp = await CdpClient.connect(cdpUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // 1. Navigate with strict CSP (no wasm-unsafe-eval, no blob: in img-src)
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });

    const warningState = await waitForCondition(async () => {
      return cdp!.evaluate<{
        visible: boolean;
        title: string;
        items: string[];
        hint: string;
        hudVisible: boolean;
        hudText: string;
      } | null>(`(() => {
        const banner = document.getElementById('capability-warning-banner');
        const hudWarn = document.getElementById('hud-capability-warning');
        const sel = document.getElementById('input-target');
        if (!banner || banner.hidden || !sel || sel.options.length === 0) return null;
        return {
          visible: !banner.hidden,
          title: document.getElementById('capability-warning-title')?.textContent?.trim() || '',
          items: Array.from(document.querySelectorAll('#capability-warning-list li')).map((li) => li.textContent?.trim() || ''),
          hint: document.getElementById('capability-warning-hint')?.textContent?.trim() || '',
          hudVisible: Boolean(hudWarn && !hudWarn.hidden),
          hudText: hudWarn?.textContent?.trim() || '',
        };
      })()`);
    });

    assert.equal(warningState.visible, true);
    assert.match(warningState.title, /Content-Security-Policy/i);
    assert.equal(warningState.items.length, 2);
    assert.match(warningState.items[0]!, /WebAssembly/i);
    assert.match(warningState.items[1]!, /blob:/i);
    assert.match(warningState.hint, /wasm-unsafe-eval/);
    assert.match(warningState.hint, /blob:/);
    assert.equal(warningState.hudVisible, true);
    assert.match(warningState.hudText, /wasm-unsafe-eval/);

    // Dismiss button hides the panel banner
    await cdp.evaluate(`document.getElementById('btn-dismiss-capability-warning')?.click()`);
    const dismissed = await cdp.evaluate<boolean>(
      `Boolean(document.getElementById('capability-warning-banner')?.hidden)`
    );
    assert.equal(dismissed, true);

    // 2. Switch server to allow wasm-unsafe-eval and img-src blob:, then reload
    currentCsp = ALLOWED_CSP;
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/?allowed=1` });

    // Wait for boot to complete (targets populated and capability check finished)
    await waitForCondition(async () => {
      return cdp!.evaluate<boolean>(`(() => {
        const sel = document.getElementById('input-target');
        const btn = document.getElementById('btn-recheck-ws');
        return Boolean(sel && sel.options.length > 0 && btn && !btn.disabled);
      })()`);
    }, 5000).catch(async (err) => {
      const diag = await cdp!.evaluate<string>(`JSON.stringify({
        href: location.href,
        options: document.getElementById('input-target')?.options?.length,
        wsHidden: document.getElementById('ws-error-banner')?.hidden,
        capHidden: document.getElementById('capability-warning-banner')?.hidden,
        btnDisabled: document.getElementById('btn-recheck-ws')?.disabled,
        log: document.getElementById('log-box')?.textContent
      })`);
      throw new Error(`${err instanceof Error ? err.message : String(err)} | diag=${diag}`);
    });

    const allowedState = await cdp.evaluate<{
      bannerHidden: boolean;
      hudHidden: boolean;
    }>(`(() => ({
      bannerHidden: Boolean(document.getElementById('capability-warning-banner')?.hidden),
      hudHidden: Boolean(document.getElementById('hud-capability-warning')?.hidden),
    }))()`);

    assert.equal(allowedState.bannerHidden, true);
    assert.equal(allowedState.hudHidden, true);
  } finally {
    cdp?.close();
    if (browser && browser.exitCode === null) {
      browser.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      if (browser.exitCode === null) {
        browser.kill('SIGKILL');
      }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
