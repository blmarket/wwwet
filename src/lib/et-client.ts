import { xsalsa20poly1305 } from '@noble/ciphers/salsa.js';
import {
  ET_PROTOCOL_VERSION,
  EtPacketType,
  ConnectStatus,
  TerminalPacketType,
  encodeConnectRequest,
  decodeConnectResponse,
  encodeSequenceHeader,
  decodeSequenceHeader,
  encodeCatchupBuffer,
  decodeCatchupBuffer,
  encodeInitialPayload,
  decodeInitialResponse,
  encodeTerminalBuffer,
  decodeTerminalBuffer,
  encodeTerminalInfo,
} from './et-proto.ts';

const SECRETBOX_KEYBYTES = 32;
const SECRETBOX_NONCEBYTES = 24;
const CLIENT_SERVER_NONCE_MSB = 0;
const SERVER_CLIENT_NONCE_MSB = 1;
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

function concatU8(a: Uint8Array<ArrayBuffer>, b: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function writeInt64LE(n: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(8);
  const dv = new DataView(buf.buffer);
  dv.setBigInt64(0, BigInt(n), true);
  return buf;
}

function readInt64LE(buf: Uint8Array, offset = 0): number {
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, 8);
  return Number(dv.getBigInt64(0, true));
}

function writeUint32BE(n: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(4);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, n, false);
  return buf;
}

function readUint32BE(buf: Uint8Array, offset = 0): number {
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, 4);
  return dv.getUint32(0, false);
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  const t = timer as unknown as { unref?: () => void };
  t.unref?.();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface EtSessionState {
  clientId: string;
  passkey: string;
  readSeq: number;
  writeSeq: number;
  readerNonce: number[];
  writerNonce: number[];
  initialized: boolean;
}

export interface EtClientOptions {
  wsUrl: string;
  clientId: string;
  passkey: string;
  WebSocketImpl?: typeof WebSocket;
  keepaliveMs?: number;
  onOutput?: (bytes: Uint8Array<ArrayBuffer>) => void;
  onStatus?: (state: string, msg: string) => void;
  onStateChange?: (state: EtSessionState) => void;
  onTerminated?: (reason: string) => void;
}

export type EtClientFromStateOptions = Omit<EtClientOptions, 'clientId' | 'passkey'>;

interface DecryptedPacket {
  header: number;
  payload: Uint8Array<ArrayBuffer>;
}

interface PendingPacket {
  headerByte: number;
  payloadBytes: Uint8Array<ArrayBuffer>;
}

/**
 * Matches EternalTerminal's CryptoHandler (src/base/CryptoHandler.cpp).
 */
export class EtCryptoHandler {
  readonly key: Uint8Array<ArrayBuffer>;
  readonly nonce: Uint8Array<ArrayBuffer>;

  constructor(
    passkeyStr: string | Uint8Array,
    nonceMSB: number,
    initialNonce: ArrayLike<number> | null = null
  ) {
    const keyBytes =
      typeof passkeyStr === 'string' ? new TextEncoder().encode(passkeyStr) : passkeyStr;
    if (keyBytes.length !== SECRETBOX_KEYBYTES) {
      throw new Error(`Invalid ET passkey length: ${keyBytes.length}`);
    }
    this.key = new Uint8Array(keyBytes);
    if (initialNonce) {
      this.nonce = new Uint8Array(initialNonce);
    } else {
      this.nonce = new Uint8Array(SECRETBOX_NONCEBYTES);
      this.nonce[SECRETBOX_NONCEBYTES - 1] = nonceMSB;
    }
  }

  incrementNonce(): void {
    for (let i = 0; i < SECRETBOX_NONCEBYTES; i++) {
      this.nonce[i] = (this.nonce[i] + 1) & 0xff;
      if (this.nonce[i] !== 0) break;
    }
  }

  encrypt(plain: Uint8Array): Uint8Array<ArrayBuffer> {
    this.incrementNonce();
    return xsalsa20poly1305(this.key, this.nonce).encrypt(plain);
  }

  decrypt(cipher: Uint8Array): Uint8Array<ArrayBuffer> {
    this.incrementNonce();
    try {
      return xsalsa20poly1305(this.key, this.nonce).decrypt(cipher);
    } catch {
      throw new Error('ET decrypt failed (key/nonce mismatch)');
    }
  }
}

/**
 * Async byte stream reader over a WebSocket (works with browser WebSocket and Node WebSocket).
 */
class WsByteStream {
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
        chunk = new TextEncoder().encode(String(ev.data));
      }
      this.buf = concatU8(this.buf, chunk);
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

  send(bytes: Uint8Array<ArrayBuffer>): boolean {
    if (this.closed || this.ws.readyState !== 1) return false;
    this.ws.send(bytes);
    return true;
  }

  close(): void {
    if (!this.closed) {
      try {
        this.ws.close(1000, 'client close');
      } catch {
        // ignore
      }
    }
  }
}

function openWebSocket(url: string, WebSocketImpl: typeof WebSocket = globalThis.WebSocket): Promise<WebSocket> {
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

/**
 * Eternal Terminal v6 client over WebSocket (/ws/et -> etserver:2022).
 *
 * Implements:
 * - ConnectRequest / ConnectResponse (int64 LE length-prefixed protobuf)
 * - BackedReader / BackedWriter (uint32 BE length-prefixed encrypted Packets)
 * - SequenceHeader / CatchupBuffer recovery on reconnect
 * - KEEP_ALIVE, TERMINAL_BUFFER, TERMINAL_INFO
 * - State export/import for IndexedDB persistence across tab discard
 */
export class EtClient {
  readonly wsUrl: string;
  readonly clientId: string;
  readonly passkey: string;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly keepaliveMs: number;
  private readonly onOutput: (bytes: Uint8Array<ArrayBuffer>) => void;
  private readonly onStatus: (state: string, msg: string) => void;
  private readonly onStateChange: (state: EtSessionState) => void;
  private readonly onTerminated: (reason: string) => void;

  private readerCrypto: EtCryptoHandler;
  private writerCrypto: EtCryptoHandler;
  private readSeq = 0;
  private writeSeq = 0;
  private backupBuffer: Uint8Array<ArrayBuffer>[] = []; // newest first, matches BackedWriter
  private backupBytes = 0;
  private pendingOutbound: PendingPacket[] = [];
  private initialized = false;

  private stream: WsByteStream | null = null;
  closed = false;
  private reconnecting = false;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private waitingKeepalive = false;
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor({
    wsUrl,
    clientId,
    passkey,
    WebSocketImpl = globalThis.WebSocket,
    keepaliveMs = 5000,
    onOutput = () => {},
    onStatus = () => {},
    onStateChange = () => {},
    onTerminated = () => {},
  }: EtClientOptions) {
    this.wsUrl = wsUrl;
    this.clientId = clientId;
    this.passkey = passkey;
    this.WebSocketImpl = WebSocketImpl;
    this.keepaliveMs = keepaliveMs;
    this.onOutput = onOutput;
    this.onStatus = onStatus;
    this.onStateChange = onStateChange;
    this.onTerminated = onTerminated;

    this.readerCrypto = new EtCryptoHandler(passkey, SERVER_CLIENT_NONCE_MSB);
    this.writerCrypto = new EtCryptoHandler(passkey, CLIENT_SERVER_NONCE_MSB);
  }

  exportState(): EtSessionState {
    return {
      clientId: this.clientId,
      passkey: this.passkey,
      readSeq: this.readSeq,
      writeSeq: this.writeSeq,
      readerNonce: Array.from(this.readerCrypto.nonce),
      writerNonce: Array.from(this.writerCrypto.nonce),
      initialized: this.initialized,
    };
  }

  static fromState(saved: EtSessionState, opts: EtClientFromStateOptions): EtClient {
    const client = new EtClient({
      ...opts,
      clientId: saved.clientId,
      passkey: saved.passkey,
    });
    client.readSeq = saved.readSeq || 0;
    client.writeSeq = saved.writeSeq || 0;
    client.initialized = Boolean(saved.initialized);
    if (saved.readerNonce) {
      client.readerCrypto = new EtCryptoHandler(
        saved.passkey,
        SERVER_CLIENT_NONCE_MSB,
        saved.readerNonce
      );
    }
    if (saved.writerNonce) {
      client.writerCrypto = new EtCryptoHandler(
        saved.passkey,
        CLIENT_SERVER_NONCE_MSB,
        saved.writerNonce
      );
    }
    return client;
  }

  private async _writeProto(stream: WsByteStream, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const frame = concatU8(writeInt64LE(bytes.length), bytes);
    if (!stream.send(frame)) throw new Error('Failed to send proto');
  }

  private async _readProto(stream: WsByteStream): Promise<Uint8Array<ArrayBuffer>> {
    const lenBuf = await stream.readExact(8);
    const len = readInt64LE(lenBuf, 0);
    if (len < 0 || len > 128 * 1024 * 1024) {
      throw new Error(`Invalid ET proto length: ${len}`);
    }
    if (len === 0) return new Uint8Array(0);
    return stream.readExact(len);
  }

  private _serializeAndEncryptPacket(
    headerByte: number,
    payloadBytes: Uint8Array<ArrayBuffer>
  ): Uint8Array<ArrayBuffer> {
    const ciphertext = this.writerCrypto.encrypt(payloadBytes);
    const serialized = new Uint8Array(2 + ciphertext.length);
    serialized[0] = 1; // encrypted = true
    serialized[1] = headerByte & 0xff;
    serialized.set(ciphertext, 2);

    this.backupBuffer.unshift(serialized);
    this.backupBytes += serialized.length;
    this.writeSeq += 1;
    while (this.backupBytes > MAX_BACKUP_BYTES && this.backupBuffer.length > 0) {
      const dropped = this.backupBuffer.pop()!;
      this.backupBytes -= dropped.length;
    }
    this.onStateChange(this.exportState());
    return serialized;
  }

  private _sendBackedPacket(headerByte: number, payloadBytes: Uint8Array<ArrayBuffer>): boolean {
    if (!this.stream || this.stream.closed) {
      if (headerByte !== TerminalPacketType.KEEP_ALIVE) {
        this.pendingOutbound.push({ headerByte, payloadBytes });
      }
      return false;
    }
    const serialized = this._serializeAndEncryptPacket(headerByte, payloadBytes);
    const frame = concatU8(writeUint32BE(serialized.length), serialized);
    return this.stream.send(frame);
  }

  private _flushPendingOutbound(): void {
    while (this.pendingOutbound.length > 0 && this.stream && !this.stream.closed) {
      const { headerByte, payloadBytes } = this.pendingOutbound.shift()!;
      this._sendBackedPacket(headerByte, payloadBytes);
    }
  }

  private _decryptSerializedPacket(serialized: Uint8Array): DecryptedPacket {
    if (serialized.length < 2) throw new Error('ET packet too short');
    const encrypted = serialized[0];
    const header = serialized[1];
    const body = serialized.subarray(2);
    if (!encrypted) throw new Error('Expected encrypted ET packet');
    const payload = this.readerCrypto.decrypt(body);
    return { header, payload };
  }

  private async _readBackedPacket(stream: WsByteStream): Promise<DecryptedPacket> {
    const lenBuf = await stream.readExact(4);
    const len = readUint32BE(lenBuf, 0);
    if (len < 2 || len > 128 * 1024 * 1024) {
      throw new Error(`Invalid ET backed packet length: ${len}`);
    }
    const serialized = await stream.readExact(len);
    const pkt = this._decryptSerializedPacket(serialized);
    this.readSeq += 1;
    this.onStateChange(this.exportState());
    return pkt;
  }

  async connect(): Promise<void> {
    this.onStatus('connecting', 'Connecting to etserver…');
    const ws = await openWebSocket(this.wsUrl, this.WebSocketImpl);
    const stream = new WsByteStream(ws);

    await this._writeProto(
      stream,
      encodeConnectRequest({ clientId: this.clientId, version: ET_PROTOCOL_VERSION })
    );
    const respBytes = await this._readProto(stream);
    const resp = decodeConnectResponse(respBytes);

    if (resp.status === ConnectStatus.INVALID_KEY) {
      stream.close();
      throw new Error(`ET session rejected (INVALID_KEY): ${resp.error || 'session ended'}`);
    }
    if (resp.status === ConnectStatus.MISMATCHED_PROTOCOL) {
      stream.close();
      throw new Error(`ET protocol mismatch: ${resp.error}`);
    }

    if (resp.status === ConnectStatus.RETURNING_CLIENT && this.initialized) {
      await this._performRecovery(stream);
    } else if (
      resp.status !== ConnectStatus.NEW_CLIENT &&
      resp.status !== ConnectStatus.RETURNING_CLIENT
    ) {
      stream.close();
      throw new Error(`Unexpected ET ConnectStatus ${resp.status}: ${resp.error}`);
    } else {
      this.stream = stream;
      this._sendBackedPacket(
        EtPacketType.INITIAL_PAYLOAD,
        encodeInitialPayload({ jumphost: false })
      );
      const initPkt = await this._readBackedPacket(stream);
      if (initPkt.header !== EtPacketType.INITIAL_RESPONSE) {
        throw new Error(`Expected INITIAL_RESPONSE (252), got ${initPkt.header}`);
      }
      const initResp = decodeInitialResponse(initPkt.payload);
      if (initResp.error) {
        throw new Error(`ET InitialResponse error: ${initResp.error}`);
      }
      this.initialized = true;
      this.onStateChange(this.exportState());
    }

    this.onStatus('connected', `ET connected (rx=${this.readSeq}, tx=${this.writeSeq})`);
    this._startKeepalive();
    if (this.stream) {
      void this._readLoop(this.stream);
    }
  }

  private async _performRecovery(stream: WsByteStream): Promise<void> {
    // 1. Exchange SequenceHeader
    await this._writeProto(stream, encodeSequenceHeader(this.readSeq));
    const remoteSeqBytes = await this._readProto(stream);
    const { sequenceNumber: remoteReadSeq } = decodeSequenceHeader(remoteSeqBytes);

    // 2. Send client catchup messages (if any)
    const toRecover = this.writeSeq - remoteReadSeq;
    const recoveredClientMsgs: Uint8Array<ArrayBuffer>[] = [];
    if (toRecover > 0) {
      if (toRecover > this.backupBuffer.length) {
        throw new Error(
          `Server behind client backup buffer (${toRecover} > ${this.backupBuffer.length})`
        );
      }
      for (let i = toRecover - 1; i >= 0; i--) {
        recoveredClientMsgs.push(this.backupBuffer[i]);
      }
    }
    await this._writeProto(stream, encodeCatchupBuffer(recoveredClientMsgs));

    // 3. Receive server catchup messages
    const serverCatchupBytes = await this._readProto(stream);
    const { buffers: serverMissed } = decodeCatchupBuffer(serverCatchupBytes);

    this.stream = stream;
    for (const serialized of serverMissed) {
      const pkt = this._decryptSerializedPacket(serialized);
      this.readSeq += 1;
      this._dispatchPacket(pkt);
    }
    this.onStateChange(this.exportState());
  }

  private _dispatchPacket(pkt: DecryptedPacket): void {
    if (pkt.header === TerminalPacketType.TERMINAL_BUFFER) {
      const { buffer } = decodeTerminalBuffer(pkt.payload);
      if (buffer.length > 0) {
        this.onOutput(buffer);
      }
    } else if (pkt.header === TerminalPacketType.KEEP_ALIVE) {
      this.waitingKeepalive = false;
    }
  }

  private async _readLoop(stream: WsByteStream): Promise<void> {
    try {
      while (!this.closed && this.stream === stream) {
        const pkt = await this._readBackedPacket(stream);
        this._dispatchPacket(pkt);
      }
    } catch (err) {
      if (this.closed) return;
      if (this.stream === stream) {
        this._stopKeepalive();
        stream.close();
        this.stream = null;
        this.onStatus('reconnecting', `Disconnected (${errorMessage(err)}); reconnecting…`);
        this._scheduleReconnect();
      }
    }
  }

  private _startKeepalive(): void {
    this._stopKeepalive();
    if (this.keepaliveMs <= 0) return;
    this.waitingKeepalive = false;
    this.keepaliveTimer = setInterval(() => {
      if (this.closed || !this.stream) return;
      if (this.waitingKeepalive) {
        // Missed keepalive -> force reconnect
        const s = this.stream;
        this.stream = null;
        s.close();
        this._stopKeepalive();
        this.onStatus('reconnecting', 'Keepalive timeout; reconnecting…');
        this._scheduleReconnect();
        return;
      }
      this.waitingKeepalive = true;
      this._sendBackedPacket(TerminalPacketType.KEEP_ALIVE, new Uint8Array(0));
    }, this.keepaliveMs);
    unrefTimer(this.keepaliveTimer);
  }

  private _stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.waitingKeepalive = false;
  }

  private _scheduleReconnect(delayMs = 500): void {
    if (this.closed || this.reconnecting) return;
    this.reconnecting = true;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      void this.reconnectOnce(delayMs);
    }, delayMs);
    unrefTimer(this._reconnectTimer);
  }

  async reconnectOnce(prevDelayMs = 500): Promise<void> {
    if (this.closed) return;
    try {
      const ws = await openWebSocket(this.wsUrl, this.WebSocketImpl);
      const stream = new WsByteStream(ws);
      await this._writeProto(
        stream,
        encodeConnectRequest({ clientId: this.clientId, version: ET_PROTOCOL_VERSION })
      );
      const resp = decodeConnectResponse(await this._readProto(stream));
      if (resp.status === ConnectStatus.INVALID_KEY) {
        stream.close();
        this.reconnecting = false;
        this.closed = true;
        this.onStatus('terminated', 'ET session ended on server');
        this.onTerminated('INVALID_KEY');
        return;
      }
      if (resp.status !== ConnectStatus.RETURNING_CLIENT) {
        throw new Error(`Expected RETURNING_CLIENT, got ${resp.status}: ${resp.error}`);
      }
      await this._performRecovery(stream);
      this.reconnecting = false;
      this.onStatus('connected', `ET resumed (rx=${this.readSeq}, tx=${this.writeSeq})`);
      this._flushPendingOutbound();
      this._startKeepalive();
      if (this.stream) {
        void this._readLoop(this.stream);
      }
    } catch (err) {
      this.reconnecting = false;
      if (this.closed) return;
      const nextDelay = Math.min(prevDelayMs * 1.5, 5000);
      this.onStatus(
        'reconnecting',
        `Reconnect retry in ${Math.round(nextDelay)}ms (${errorMessage(err)})`
      );
      this._scheduleReconnect(nextDelay);
    }
  }

  /** Force-drop the current WebSocket (useful for testing lid-close recovery). */
  dropTransport(): void {
    if (this.stream) {
      this.stream.close();
    }
  }

  sendInput(data: string | Uint8Array): boolean {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    return this._sendBackedPacket(TerminalPacketType.TERMINAL_BUFFER, encodeTerminalBuffer(bytes));
  }

  resize(cols: number, rows: number): boolean {
    return this._sendBackedPacket(
      TerminalPacketType.TERMINAL_INFO,
      encodeTerminalInfo({ id: this.clientId, row: rows, column: cols, width: 0, height: 0 })
    );
  }

  close(): void {
    this.closed = true;
    this._stopKeepalive();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.stream) {
      this.stream.close();
      this.stream = null;
    }
  }
}
