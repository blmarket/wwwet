import test from 'node:test';
import assert from 'node:assert/strict';
import { checkWebsockify } from '../src/lib/websockify-check.ts';

type Listener = (ev: unknown) => void;

type MockBehavior = (ws: MockWebSocket, url: URL) => void;

class MockWebSocket {
  static behavior: MockBehavior = () => {};
  readonly url: string;
  binaryType = 'arraybuffer';
  readyState = 0; // CONNECTING
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
    const parsed = new URL(url);
    queueMicrotask(() => {
      MockWebSocket.behavior(this, parsed);
    });
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, ev: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev);
    }
  }

  open(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.emit('open', {});
  }

  sendFromServer(text: string): void {
    if (this.readyState !== 1) return;
    const bytes = new TextEncoder().encode(text);
    this.emit('message', { data: bytes.buffer });
  }

  failHandshake(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.emit('error', {});
    this.emit('close', { code, reason });
  }

  closeFromServer(code = 1006, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  close(): void {
    this.readyState = 3;
  }
}

const TARGET = {
  id: 'localhost',
  label: 'localhost',
  sshToken: 'localhost-ssh',
  etToken: 'localhost-et',
};

test('checkWebsockify succeeds when SSH sends banner and ET stays open', async () => {
  MockWebSocket.behavior = (ws, url) => {
    const token = url.searchParams.get('token');
    ws.open();
    if (token === 'localhost-ssh') {
      ws.sendFromServer('SSH-2.0-OpenSSH_9.6\r\n');
    }
  };

  const res = await checkWebsockify({
    wsOrigin: 'ws://127.0.0.1:8765',
    wsPath: '/ws',
    target: TARGET,
    protocol: 'http:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    etGraceMs: 30,
  });

  assert.equal(res.ok, true);
  assert.equal(res.errors.length, 0);
  assert.equal(res.ssh?.reason, 'ok');
  assert.equal(res.et?.reason, 'ok');
});

test('checkWebsockify reports unreachable websockify when both handshakes fail', async () => {
  MockWebSocket.behavior = (ws) => {
    ws.failHandshake();
  };

  const res = await checkWebsockify({
    wsOrigin: 'ws://127.0.0.1:8765',
    wsPath: '/ws',
    target: TARGET,
    protocol: 'http:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    etGraceMs: 30,
  });

  assert.equal(res.ok, false);
  assert.match(res.title, /not reachable/i);
  assert.equal(res.errors.length, 2);
  assert.equal(res.ssh?.reason, 'connect-failed');
  assert.equal(res.et?.reason, 'connect-failed');
});

test('checkWebsockify reports ET failure when websockify closes ET immediately after open', async () => {
  MockWebSocket.behavior = (ws, url) => {
    const token = url.searchParams.get('token');
    ws.open();
    if (token === 'localhost-ssh') {
      ws.sendFromServer('SSH-2.0-OpenSSH_9.6\r\n');
    } else if (token === 'localhost-et') {
      setTimeout(() => ws.closeFromServer(1006, ''), 5);
    }
  };

  const res = await checkWebsockify({
    wsOrigin: 'ws://127.0.0.1:8765',
    wsPath: '/ws',
    target: TARGET,
    protocol: 'http:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    etGraceMs: 50,
  });

  assert.equal(res.ok, false);
  assert.match(res.title, /ET target/i);
  assert.equal(res.errors.length, 1);
  assert.equal(res.ssh?.ok, true);
  assert.equal(res.et?.reason, 'closed-early');
});

test('checkWebsockify detects non-SSH upstream on sshToken and SSH banner on etToken', async () => {
  MockWebSocket.behavior = (ws, url) => {
    const token = url.searchParams.get('token');
    ws.open();
    if (token === 'localhost-ssh') {
      ws.sendFromServer('HTTP/1.1 400 Bad Request\r\n');
    } else if (token === 'localhost-et') {
      ws.sendFromServer('SSH-2.0-OpenSSH_9.6\r\n');
    }
  };

  const res = await checkWebsockify({
    wsOrigin: 'ws://127.0.0.1:8765',
    wsPath: '/ws',
    target: TARGET,
    protocol: 'http:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    etGraceMs: 50,
  });

  assert.equal(res.ok, false);
  assert.equal(res.ssh?.reason, 'unexpected-protocol');
  assert.equal(res.et?.reason, 'unexpected-protocol');
});

test('checkWebsockify reports error when opened over file: protocol', async () => {
  const res = await checkWebsockify({
    wsOrigin: 'ws://',
    wsPath: '/ws',
    target: TARGET,
    protocol: 'file:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
  });

  assert.equal(res.ok, false);
  assert.match(res.title, /local file/i);
  assert.equal(res.errors.length, 1);
});

test('checkWebsockify reports missing wsPath and missing tokens', async () => {
  const noPath = await checkWebsockify({
    wsOrigin: 'ws://127.0.0.1:8765',
    wsPath: '   ',
    target: TARGET,
    protocol: 'http:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
  });
  assert.equal(noPath.ok, false);
  assert.match(noPath.title, /path/i);

  const noTokens = await checkWebsockify({
    wsOrigin: 'ws://127.0.0.1:8765',
    wsPath: '/ws',
    target: { id: 'broken' },
    protocol: 'http:',
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
  });
  assert.equal(noTokens.ok, false);
  assert.equal(noTokens.ssh?.reason, 'missing-token');
  assert.equal(noTokens.et?.reason, 'missing-token');
});
