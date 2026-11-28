import { concatBytes } from '@noble/ciphers/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Async byte stream reader over a WebSocket (works with browser WebSocket and Node WebSocket).
 */
export class WsByteStream {
  private readonly ws: WebSocket;
  private buf: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  closed = false;
  closeReason = '';
  private waiters: Array<() => void> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('message', (ev: MessageEvent) => {
      let chunk: Uint8Array<ArrayBuffer>;
      if (ev.data instanceof ArrayBuffer) {
        chunk = new Uint8Array(ev.data);
      } else if (ArrayBuffer.isView(ev.data)) {
        chunk = new Uint8Array(ev.data.buffer as ArrayBuffer, ev.data.byteOffset, ev.data.byteLength);
      } else {
        chunk = encoder.encode(String(ev.data));
      }
      this.buf = this.buf.length === 0 ? chunk : concatBytes(this.buf, chunk);
      this._notify();
    });
    ws.addEventListener('close', (ev: CloseEvent) => {
      this.closed = true;
      this.closeReason = ev.reason || `code ${ev.code}`;
      this._notify();
    });
    ws.addEventListener('error', () => {
      this.closed = true;
      this.closeReason = 'WebSocket error';
      this._notify();
    });
  }

  private _notify(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const fn of list) fn();
  }

  async readExact(n: number): Promise<Uint8Array<ArrayBuffer>> {
    while (this.buf.length < n) {
      if (this.closed) {
        throw new Error(`WebSocket closed while reading ${n} bytes (${this.closeReason})`);
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readLine(): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf(0x0a);
      if (idx !== -1) {
        const line = this.buf.slice(0, idx + 1);
        this.buf = this.buf.subarray(idx + 1);
        return decoder.decode(line).replace(/\r?\n$/, '');
      }
      if (this.closed) {
        throw new Error(`WebSocket closed while reading line (${this.closeReason})`);
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  send(bytes: Uint8Array<ArrayBuffer>): boolean {
    if (this.closed || this.ws.readyState !== 1) return false;
    this.ws.send(bytes);
    return true;
  }

  close(reason = 'client close'): void {
    if (!this.closed) {
      try {
        this.ws.close(1000, reason);
      } catch {
        // ignore
      }
    }
  }
}

export function openWebSocket(
  url: string,
  WebSocketImpl: typeof WebSocket = globalThis.WebSocket
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url);
    ws.binaryType = 'arraybuffer';
    const onOpen = () => {
      ws.removeEventListener('error', onError);
      resolve(ws);
    };
    const onError = () => {
      ws.removeEventListener('open', onOpen);
      reject(new Error(`Failed to connect WebSocket to ${url}`));
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
  });
}
