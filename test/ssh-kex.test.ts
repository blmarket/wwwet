import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { SshClient } from '../src/lib/ssh-client.ts';

function findSshd(): string | null {
  try {
    const out = execFileSync('which', ['sshd'], { encoding: 'utf8' }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function getSupportedSshKex(): Set<string> {
  try {
    const out = execFileSync('ssh', ['-Q', 'kex'], { encoding: 'utf8' });
    return new Set(out.split(/\r?\n/).filter(Boolean));
  } catch {
    return new Set();
  }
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
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  throw new Error(`Timed out waiting for ${host}:${port}`);
}

/**
 * Minimal WebSocket shim over a direct TCP socket so SshClient can talk to a local sshd
 * in unit/integration tests without spawning websockify.
 */
class TcpWebSocket extends EventTarget {
  binaryType = 'arraybuffer';
  readyState = 0; // CONNECTING
  private readonly socket: net.Socket;

  constructor(url: string) {
    super();
    const parsed = new URL(url);
    const host = parsed.hostname || '127.0.0.1';
    const port = Number(parsed.port);
    this.socket = net.createConnection({ host, port });

    this.socket.on('connect', () => {
      this.readyState = 1; // OPEN
      this.dispatchEvent(new Event('open'));
    });

    this.socket.on('data', (chunk: Buffer) => {
      const copy = new Uint8Array(chunk.length);
      copy.set(chunk);
      this.dispatchEvent(new MessageEvent('message', { data: copy.buffer }));
    });

    this.socket.on('error', () => {
      this.readyState = 3; // CLOSED
      this.dispatchEvent(new Event('error'));
    });

    this.socket.on('close', () => {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.dispatchEvent(new CloseEvent('close', { code: 1000, reason: 'tcp close' }));
      }
    });
  }

  send(data: Uint8Array): void {
    this.socket.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.socket.destroy();
    this.dispatchEvent(new CloseEvent('close', { code, reason }));
  }
}

async function withSshd(
  sshdBin: string,
  kexAlgorithms: string | null,
  fn: (port: number) => Promise<void>
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwwet-kex-'));
  const port = await getFreePort();
  const hostKeyPath = path.join(tmpDir, 'ssh_host_ed25519_key');
  const configPath = path.join(tmpDir, 'sshd_config');

  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', hostKeyPath], { stdio: 'ignore' });

  const cfg = [
    `Port ${port}`,
    'ListenAddress 127.0.0.1',
    `HostKey ${hostKeyPath}`,
    'StrictModes no',
    'PubkeyAuthentication yes',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'UsePAM no',
    'PidFile none',
  ];
  if (kexAlgorithms) {
    cfg.push(`KexAlgorithms ${kexAlgorithms}`);
  }
  fs.writeFileSync(configPath, cfg.join('\n') + '\n');

  let proc: ChildProcess | null = null;
  let stderr = '';
  try {
    proc = spawn(sshdBin, ['-D', '-e', '-f', configPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stderr?.on('data', (d) => {
      stderr += String(d);
    });
    await waitForPort(port);
    await fn(port);
  } catch (err) {
    if (stderr) {
      console.error('sshd stderr:\n' + stderr);
    }
    throw err;
  } finally {
    if (proc) {
      proc.kill('SIGTERM');
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const sshdBin = findSshd();
const supportedKex = getSupportedSshKex();

test('SshClient prioritizes mlkem768x25519-sha256 post-quantum hybrid KEX by default', async (t) => {
  if (!sshdBin || !supportedKex.has('mlkem768x25519-sha256')) {
    t.skip('sshd with mlkem768x25519-sha256 support not available');
    return;
  }

  await withSshd(sshdBin, null, async (port) => {
    const client = new SshClient({
      wsUrl: `ws://127.0.0.1:${port}`,
      WebSocketImpl: TcpWebSocket as unknown as typeof WebSocket,
    });
    try {
      const res = await client.connect();
      assert.equal(res.kexAlgorithm, 'mlkem768x25519-sha256');
      assert.equal(client.kexAlgorithm, 'mlkem768x25519-sha256');
      assert.match(res.fingerprint, /^SHA256:/);
    } finally {
      client.close();
    }
  });
});

for (const kex of [
  'mlkem768nistp256-sha256',
  'curve25519-sha256',
  'ecdh-sha2-nistp256',
] as const) {
  test(`SshClient negotiates ${kex} when server restricts KexAlgorithms`, async (t) => {
    if (!sshdBin || !supportedKex.has(kex)) {
      t.skip(`sshd with ${kex} support not available`);
      return;
    }

    await withSshd(sshdBin, kex, async (port) => {
      const client = new SshClient({
        wsUrl: `ws://127.0.0.1:${port}`,
        WebSocketImpl: TcpWebSocket as unknown as typeof WebSocket,
      });
      try {
        const res = await client.connect();
        assert.equal(res.kexAlgorithm, kex);
        assert.equal(client.kexAlgorithm, kex);
        assert.match(res.fingerprint, /^SHA256:/);
      } finally {
        client.close();
      }
    });
  });
}
