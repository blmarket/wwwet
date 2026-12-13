import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, type ChildProcess } from 'node:child_process';

export const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');
export const DIST_DIR = path.join(ROOT_DIR, 'dist');

export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

export function ensureDistBuilt(): void {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing built dist/index.html at ${DIST_DIR}; run "npm run build" first`);
  }
}

export function findBin(name: string, nixAttr?: string, envOverride?: string): string | null {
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

export function findChromium(): string | null {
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

export function getFreePort(): Promise<number> {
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

export async function waitForPort(
  port: number,
  host = '127.0.0.1',
  timeoutMs = 10000
): Promise<void> {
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

export async function waitForCondition<T>(
  fn: () => Promise<T | null | false> | T | null | false,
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

export function killProcessGroup(proc: ChildProcess): void {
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
