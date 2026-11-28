import {
  concatBytes,
  sshString,
  sshUint32,
  sshMpint,
  u8ToB64,
  type SshPublicKeySigner,
} from './webauthn-ssh.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SSH_MSG = {
  DISCONNECT: 1,
  IGNORE: 2,
  UNIMPLEMENTED: 3,
  DEBUG: 4,
  SERVICE_REQUEST: 5,
  SERVICE_ACCEPT: 6,
  EXT_INFO: 7,
  KEXINIT: 20,
  NEWKEYS: 21,
  KEX_ECDH_INIT: 30,
  KEX_ECDH_REPLY: 31,
  USERAUTH_REQUEST: 50,
  USERAUTH_FAILURE: 51,
  USERAUTH_SUCCESS: 52,
  USERAUTH_BANNER: 53,
  USERAUTH_PK_OK: 60,
  GLOBAL_REQUEST: 80,
  CHANNEL_OPEN: 90,
  CHANNEL_OPEN_CONFIRMATION: 91,
  CHANNEL_OPEN_FAILURE: 92,
  CHANNEL_WINDOW_ADJUST: 93,
  CHANNEL_DATA: 94,
  CHANNEL_EXTENDED_DATA: 95,
  CHANNEL_EOF: 96,
  CHANNEL_CLOSE: 97,
  CHANNEL_REQUEST: 98,
  CHANNEL_SUCCESS: 99,
  CHANNEL_FAILURE: 100,
} as const;

const CLIENT_VERSION = 'SSH-2.0-webssh_0.1';

export interface SshClientOptions {
  wsUrl: string;
  WebSocketImpl?: typeof WebSocket;
  onStatus?: (state: string, msg: string) => void;
}

export interface HostKeyInfo {
  fingerprint: string;
  hostKeyBlob: Uint8Array<ArrayBuffer>;
}

export interface SshConnectOptions {
  expectedHostKeyFingerprint?: string;
  onHostKey?: (info: HostKeyInfo) => boolean | Promise<boolean>;
}

export interface SshConnectResult {
  fingerprint: string;
  serverVersion: string;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitStatus: number | null;
}

export interface BootstrapEtOptions {
  etTerminalPath?: string;
  serverFifo?: string;
  term?: string;
  verbose?: number;
}

export interface BootstrapEtResult {
  clientId: string;
  passkey: string;
}

class SshReader {
  private readonly buf: Uint8Array<ArrayBuffer>;
  private readonly dv: DataView;
  private offset = 0;

  constructor(buf: Uint8Array<ArrayBuffer>) {
    this.buf = buf;
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  readByte(): number {
    if (this.offset >= this.buf.length) throw new Error('SSH readByte EOF');
    return this.buf[this.offset++];
  }

  readBool(): boolean {
    return this.readByte() !== 0;
  }

  readUint32(): number {
    if (this.offset + 4 > this.buf.length) throw new Error('SSH readUint32 EOF');
    const v = this.dv.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readBytes(n: number): Uint8Array<ArrayBuffer> {
    if (this.offset + n > this.buf.length) throw new Error('SSH readBytes EOF');
    const out = this.buf.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  readStringBytes(): Uint8Array<ArrayBuffer> {
    const len = this.readUint32();
    return this.readBytes(len);
  }

  readString(): string {
    return decoder.decode(this.readStringBytes());
  }
}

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
        chunk = encoder.encode(String(ev.data));
      }
      this.buf = concatBytes(this.buf, chunk);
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
        throw new Error(`SSH transport closed (${this.closeReason})`);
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
      if (this.closed) throw new Error(`SSH transport closed reading banner (${this.closeReason})`);
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  send(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.closed || this.ws.readyState !== 1) {
      throw new Error('SSH transport not open');
    }
    this.ws.send(bytes);
  }

  close(): void {
    if (!this.closed) {
      try {
        this.ws.close(1000, 'ssh close');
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

function incrementGcmIv(iv: Uint8Array): void {
  // RFC 5647: increment 64-bit big-endian invocation counter in bytes [4..11]
  for (let i = 11; i >= 4; i--) {
    iv[i] = (iv[i] + 1) & 0xff;
    if (iv[i] !== 0) break;
  }
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export async function formatHostKeyFingerprint(
  hostKeyBlob: Uint8Array<ArrayBuffer>
): Promise<string> {
  const hash = await sha256(hostKeyBlob);
  return `SHA256:${u8ToB64(hash).replace(/=+$/, '')}`;
}

function mpintToFixed32(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) start++;
  const trimmed = bytes.subarray(start);
  if (trimmed.length > 32) throw new Error('P-256 scalar > 32 bytes');
  const out = new Uint8Array(32);
  out.set(trimmed, 32 - trimmed.length);
  return out;
}

async function verifyHostKeySignature(
  hostKeyBlob: Uint8Array<ArrayBuffer>,
  exchangeHash: Uint8Array<ArrayBuffer>,
  sigBlob: Uint8Array<ArrayBuffer>
): Promise<void> {
  const kr = new SshReader(hostKeyBlob);
  const keyType = kr.readString();

  const sr = new SshReader(sigBlob);
  const sigType = sr.readString();
  const sigRaw = sr.readStringBytes();

  if (keyType === 'ssh-ed25519' && sigType === 'ssh-ed25519') {
    const pubRaw = kr.readStringBytes();
    const pubKey = await crypto.subtle.importKey('raw', pubRaw, { name: 'Ed25519' }, false, [
      'verify',
    ]);
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, pubKey, sigRaw, exchangeHash);
    if (!ok) throw new Error('SSH host key Ed25519 signature verification failed');
    return;
  }

  if (keyType === 'ecdsa-sha2-nistp256' && sigType === 'ecdsa-sha2-nistp256') {
    const curve = kr.readString();
    if (curve !== 'nistp256') throw new Error(`Unsupported ECDSA host curve: ${curve}`);
    const qBytes = kr.readStringBytes();
    const pubKey = await crypto.subtle.importKey(
      'raw',
      qBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const rsReader = new SshReader(sigRaw);
    const r = mpintToFixed32(rsReader.readStringBytes());
    const s = mpintToFixed32(rsReader.readStringBytes());
    const p1363Sig = concatBytes(r, s);
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      p1363Sig,
      exchangeHash
    );
    if (!ok) throw new Error('SSH host key ECDSA signature verification failed');
    return;
  }

  throw new Error(`Unsupported host key/sig pair: ${keyType} / ${sigType}`);
}

/**
 * Minimal browser-compatible SSHv2 client over WebSocket (/ws/ssh -> sshd:22).
 *
 * Algorithms (all native WebCrypto):
 * - KEX: curve25519-sha256, ecdh-sha2-nistp256
 * - Host keys: ssh-ed25519, ecdsa-sha2-nistp256
 * - Cipher: aes256-gcm@openssh.com
 * - Userauth: publickey (including webauthn-sk-ecdsa-sha2-nistp256@openssh.com)
 */
export class SshClient {
  readonly wsUrl: string;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly onStatus: (state: string, msg: string) => void;

  private stream: WsByteStream | null = null;
  private sessionId: Uint8Array<ArrayBuffer> | null = null;
  private c2sKey: CryptoKey | null = null;
  private c2sIv: Uint8Array<ArrayBuffer> | null = null;
  private s2cKey: CryptoKey | null = null;
  private s2cIv: Uint8Array<ArrayBuffer> | null = null;
  private encrypted = false;
  hostKeyFingerprint: string | null = null;
  hostKeyBlob: Uint8Array<ArrayBuffer> | null = null;

  constructor({
    wsUrl,
    WebSocketImpl = globalThis.WebSocket,
    onStatus = () => {},
  }: SshClientOptions) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.onStatus = onStatus;
  }

  private _requireStream(): WsByteStream {
    if (!this.stream) throw new Error('SSH transport not connected');
    return this.stream;
  }

  private async _sendPacket(payload: Uint8Array<ArrayBuffer>): Promise<void> {
    const stream = this._requireStream();
    if (!this.encrypted) {
      const blockSize = 8;
      let padLen = blockSize - ((5 + payload.length) % blockSize);
      if (padLen < 4) padLen += blockSize;
      const packetLen = 1 + payload.length + padLen;
      const padding = crypto.getRandomValues(new Uint8Array(padLen));
      const frame = concatBytes(sshUint32(packetLen), new Uint8Array([padLen]), payload, padding);
      stream.send(frame);
      return;
    }

    // aes256-gcm@openssh.com:
    // packet_length (4B, AAD) + AES-GCM(padLen || payload || padding) + 16B tag
    // (1 + payload.length + padLen) must be a multiple of 16, padLen >= 4
    const blockSize = 16;
    let padLen = blockSize - ((1 + payload.length) % blockSize);
    if (padLen < 4) padLen += blockSize;
    const packetLen = 1 + payload.length + padLen;
    const aad = sshUint32(packetLen);
    const padding = crypto.getRandomValues(new Uint8Array(padLen));
    const plaintext = concatBytes(new Uint8Array([padLen]), payload, padding);

    const iv = new Uint8Array(this.c2sIv!);
    incrementGcmIv(this.c2sIv!);

    const ciphertextAndTag = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        this.c2sKey!,
        plaintext
      )
    );
    stream.send(concatBytes(aad, ciphertextAndTag));
  }

  private async _readRawPacket(): Promise<Uint8Array<ArrayBuffer>> {
    const stream = this._requireStream();
    if (!this.encrypted) {
      const lenBytes = await stream.readExact(4);
      const packetLen = new DataView(lenBytes.buffer).getUint32(0, false);
      if (packetLen < 2 || packetLen > 256 * 1024) {
        throw new Error(`Invalid unencrypted SSH packet length: ${packetLen}`);
      }
      const body = await stream.readExact(packetLen);
      const padLen = body[0];
      return body.slice(1, packetLen - padLen);
    }

    const aad = await stream.readExact(4);
    const packetLen = new DataView(aad.buffer).getUint32(0, false);
    if (packetLen < 16 || packetLen > 256 * 1024) {
      throw new Error(`Invalid encrypted SSH packet length: ${packetLen}`);
    }
    const ciphertextAndTag = await stream.readExact(packetLen + 16);
    const iv = new Uint8Array(this.s2cIv!);
    incrementGcmIv(this.s2cIv!);

    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        this.s2cKey!,
        ciphertextAndTag
      )
    );
    const padLen = plaintext[0];
    return plaintext.slice(1, packetLen - padLen);
  }

  private async _readPacket(): Promise<Uint8Array<ArrayBuffer>> {
    while (true) {
      const pkt = await this._readRawPacket();
      const type = pkt[0];
      if (type === SSH_MSG.IGNORE || type === SSH_MSG.DEBUG || type === SSH_MSG.EXT_INFO) {
        continue;
      }
      if (type === SSH_MSG.DISCONNECT) {
        const r = new SshReader(pkt.subarray(1));
        const reasonCode = r.readUint32();
        const desc = r.readString();
        throw new Error(`SSH disconnect (${reasonCode}): ${desc}`);
      }
      return pkt;
    }
  }

  private async _deriveKey(
    kMpint: Uint8Array<ArrayBuffer>,
    exchangeHash: Uint8Array<ArrayBuffer>,
    letterChar: string,
    length: number
  ): Promise<Uint8Array<ArrayBuffer>> {
    const letter = new Uint8Array([letterChar.charCodeAt(0)]);
    let buf = await sha256(concatBytes(kMpint, exchangeHash, letter, this.sessionId!));
    while (buf.length < length) {
      const next = await sha256(concatBytes(kMpint, exchangeHash, buf));
      buf = concatBytes(buf, next);
    }
    return buf.slice(0, length);
  }

  async connect({
    expectedHostKeyFingerprint,
    onHostKey,
  }: SshConnectOptions = {}): Promise<SshConnectResult> {
    this.onStatus('ssh-connecting', 'Opening SSH transport…');
    const ws = await openWebSocket(this.wsUrl, this.WebSocketImpl);
    this.stream = new WsByteStream(ws);

    // 1. Version exchange
    this.stream.send(encoder.encode(`${CLIENT_VERSION}\r\n`));
    let serverVersion = '';
    while (true) {
      const line = await this.stream.readLine();
      if (line.startsWith('SSH-2.0-')) {
        serverVersion = line;
        break;
      }
    }

    // 2. KEXINIT
    const clientKexAlgs = [
      'curve25519-sha256',
      'curve25519-sha256@libssh.org',
      'ecdh-sha2-nistp256',
    ];
    const cookie = crypto.getRandomValues(new Uint8Array(16));
    const clientKexInit = concatBytes(
      new Uint8Array([SSH_MSG.KEXINIT]),
      cookie,
      sshString(clientKexAlgs.join(',')),
      sshString('ssh-ed25519,ecdsa-sha2-nistp256'),
      sshString('aes256-gcm@openssh.com'),
      sshString('aes256-gcm@openssh.com'),
      sshString('none'),
      sshString('none'),
      sshString('none'),
      sshString('none'),
      sshString(''),
      sshString(''),
      new Uint8Array([0]), // first_kex_packet_follows = false
      sshUint32(0)
    );
    await this._sendPacket(clientKexInit);

    const serverKexInit = await this._readPacket();
    if (serverKexInit[0] !== SSH_MSG.KEXINIT) {
      throw new Error(`Expected SSH_MSG_KEXINIT, got ${serverKexInit[0]}`);
    }

    // Parse server KEXINIT to pick the first mutually supported KEX algorithm
    const skr = new SshReader(serverKexInit.subarray(1 + 16)); // skip msg byte + 16B cookie
    const serverKexAlgs = skr.readString().split(',').filter(Boolean);
    const chosenKex = clientKexAlgs.find((a) => serverKexAlgs.includes(a));
    if (!chosenKex) {
      throw new Error(
        `No common KEX algorithm (client: ${clientKexAlgs.join(',')}; server: ${serverKexAlgs.join(',')})`
      );
    }

    // 3. Key exchange (X25519 or ECDH P-256)
    const isX25519 = chosenKex.startsWith('curve25519-sha256');
    const kexKeyAlgo: AlgorithmIdentifier | EcKeyGenParams = isX25519
      ? { name: 'X25519' }
      : { name: 'ECDH', namedCurve: 'P-256' };
    const ecdhPair = (await crypto.subtle.generateKey(kexKeyAlgo, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const qClient = new Uint8Array(await crypto.subtle.exportKey('raw', ecdhPair.publicKey));
    await this._sendPacket(
      concatBytes(new Uint8Array([SSH_MSG.KEX_ECDH_INIT]), sshString(qClient))
    );

    const reply = await this._readPacket();
    if (reply[0] !== SSH_MSG.KEX_ECDH_REPLY) {
      throw new Error(`Expected SSH_MSG_KEX_ECDH_REPLY, got ${reply[0]}`);
    }
    const rr = new SshReader(reply.subarray(1));
    const hostKeyBlob = rr.readStringBytes();
    const qServer = rr.readStringBytes();
    const sigBlob = rr.readStringBytes();

    const serverEcdhPub = await crypto.subtle.importKey('raw', qServer, kexKeyAlgo, false, []);
    const sharedSecret = new Uint8Array(
      await crypto.subtle.deriveBits(
        isX25519
          ? ({ name: 'X25519', public: serverEcdhPub } as EcdhKeyDeriveParams)
          : { name: 'ECDH', public: serverEcdhPub },
        ecdhPair.privateKey,
        256
      )
    );
    const kMpint = sshMpint(sharedSecret);

    const exchangeHash = await sha256(
      concatBytes(
        sshString(CLIENT_VERSION),
        sshString(serverVersion),
        sshString(clientKexInit),
        sshString(serverKexInit),
        sshString(hostKeyBlob),
        sshString(qClient),
        sshString(qServer),
        kMpint
      )
    );

    // 4. Verify host key signature & fingerprint
    await verifyHostKeySignature(hostKeyBlob, exchangeHash, sigBlob);
    const fingerprint = await formatHostKeyFingerprint(hostKeyBlob);
    this.hostKeyFingerprint = fingerprint;
    this.hostKeyBlob = hostKeyBlob;

    if (expectedHostKeyFingerprint && expectedHostKeyFingerprint !== fingerprint) {
      throw new Error(
        `SSH host key mismatch! Expected ${expectedHostKeyFingerprint}, got ${fingerprint}`
      );
    }
    if (onHostKey) {
      const ok = await onHostKey({ fingerprint, hostKeyBlob });
      if (ok === false) throw new Error('Host key rejected by user');
    }

    this.sessionId = exchangeHash;

    // 5. NEWKEYS + activate AES-256-GCM
    await this._sendPacket(new Uint8Array([SSH_MSG.NEWKEYS]));
    const srvNewKeys = await this._readPacket();
    if (srvNewKeys[0] !== SSH_MSG.NEWKEYS) {
      throw new Error(`Expected SSH_MSG_NEWKEYS, got ${srvNewKeys[0]}`);
    }

    const c2sIv = await this._deriveKey(kMpint, exchangeHash, 'A', 12);
    const s2cIv = await this._deriveKey(kMpint, exchangeHash, 'B', 12);
    const c2sKeyRaw = await this._deriveKey(kMpint, exchangeHash, 'C', 32);
    const s2cKeyRaw = await this._deriveKey(kMpint, exchangeHash, 'D', 32);

    this.c2sIv = c2sIv;
    this.s2cIv = s2cIv;
    this.c2sKey = await crypto.subtle.importKey('raw', c2sKeyRaw, { name: 'AES-GCM' }, false, [
      'encrypt',
    ]);
    this.s2cKey = await crypto.subtle.importKey('raw', s2cKeyRaw, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    this.encrypted = true;

    // 6. Request ssh-userauth service
    await this._sendPacket(
      concatBytes(new Uint8Array([SSH_MSG.SERVICE_REQUEST]), sshString('ssh-userauth'))
    );
    const svcResp = await this._readPacket();
    if (svcResp[0] !== SSH_MSG.SERVICE_ACCEPT) {
      throw new Error(`Expected SSH_MSG_SERVICE_ACCEPT, got ${svcResp[0]}`);
    }
    this.onStatus('ssh-kex-ok', `SSH encrypted (${fingerprint})`);
    return { fingerprint, serverVersion };
  }

  /**
   * Authenticate with publickey (supports webauthn-sk-ecdsa-sha2-nistp256@openssh.com,
   * ssh-ed25519, ecdsa-sha2-nistp256, etc.).
   */
  async authenticatePublicKey(username: string, signer: SshPublicKeySigner): Promise<boolean> {
    this.onStatus('ssh-auth', 'Authenticating with hardware key…');

    const baseReq = concatBytes(
      new Uint8Array([SSH_MSG.USERAUTH_REQUEST]),
      sshString(username),
      sshString('ssh-connection'),
      sshString('publickey'),
      new Uint8Array([1]), // has signature = TRUE
      sshString(signer.algorithm),
      sshString(signer.publicKeyBlob)
    );

    const signingBlob = concatBytes(sshString(this.sessionId!), baseReq);
    const signatureBlob = await signer.sign(signingBlob);

    await this._sendPacket(concatBytes(baseReq, sshString(signatureBlob)));

    while (true) {
      const resp = await this._readPacket();
      if (resp[0] === SSH_MSG.USERAUTH_BANNER) continue;
      if (resp[0] === SSH_MSG.USERAUTH_SUCCESS) {
        this.onStatus('ssh-authenticated', `Authenticated as ${username}`);
        return true;
      }
      if (resp[0] === SSH_MSG.USERAUTH_FAILURE) {
        const r = new SshReader(resp.subarray(1));
        const methods = r.readString();
        throw new Error(`SSH publickey authentication rejected (allowed: ${methods})`);
      }
      throw new Error(`Unexpected SSH userauth response: ${resp[0]}`);
    }
  }

  /**
   * Run a single remote command over an SSH exec channel and return { stdout, stderr, exitStatus }.
   */
  async exec(command: string): Promise<SshExecResult> {
    const localChannel = 0;
    const initialWindow = 1024 * 1024;
    const maxPacket = 32768;

    await this._sendPacket(
      concatBytes(
        new Uint8Array([SSH_MSG.CHANNEL_OPEN]),
        sshString('session'),
        sshUint32(localChannel),
        sshUint32(initialWindow),
        sshUint32(maxPacket)
      )
    );

    let remoteChannel: number | null = null;
    while (remoteChannel === null) {
      const pkt = await this._readPacket();
      if (pkt[0] === SSH_MSG.GLOBAL_REQUEST) {
        // Ignore server global requests (e.g. hostkeys-00@openssh.com)
        continue;
      }
      if (pkt[0] === SSH_MSG.CHANNEL_OPEN_CONFIRMATION) {
        const r = new SshReader(pkt.subarray(1));
        r.readUint32(); // recipient
        remoteChannel = r.readUint32(); // sender
        break;
      }
      if (pkt[0] === SSH_MSG.CHANNEL_OPEN_FAILURE) {
        const r = new SshReader(pkt.subarray(1));
        r.readUint32();
        const reason = r.readUint32();
        const desc = r.readString();
        throw new Error(`SSH channel open failed (${reason}): ${desc}`);
      }
    }

    await this._sendPacket(
      concatBytes(
        new Uint8Array([SSH_MSG.CHANNEL_REQUEST]),
        sshUint32(remoteChannel),
        sshString('exec'),
        new Uint8Array([1]), // want_reply = true
        sshString(command)
      )
    );

    const stdoutChunks: Uint8Array<ArrayBuffer>[] = [];
    const stderrChunks: Uint8Array<ArrayBuffer>[] = [];
    let exitStatus: number | null = null;

    while (true) {
      const pkt = await this._readPacket();
      const type = pkt[0];
      if (type === SSH_MSG.GLOBAL_REQUEST) continue;
      if (type === SSH_MSG.CHANNEL_SUCCESS) continue;
      if (type === SSH_MSG.CHANNEL_FAILURE) {
        throw new Error(`SSH exec request rejected for command`);
      }
      if (type === SSH_MSG.CHANNEL_WINDOW_ADJUST) continue;
      if (type === SSH_MSG.CHANNEL_DATA) {
        const r = new SshReader(pkt.subarray(1));
        r.readUint32();
        stdoutChunks.push(r.readStringBytes());
      } else if (type === SSH_MSG.CHANNEL_EXTENDED_DATA) {
        const r = new SshReader(pkt.subarray(1));
        r.readUint32();
        r.readUint32(); // data_type_code (1 = stderr)
        stderrChunks.push(r.readStringBytes());
      } else if (type === SSH_MSG.CHANNEL_REQUEST) {
        const r = new SshReader(pkt.subarray(1));
        r.readUint32();
        const reqType = r.readString();
        r.readBool(); // want_reply
        if (reqType === 'exit-status') {
          exitStatus = r.readUint32();
        }
      } else if (type === SSH_MSG.CHANNEL_EOF) {
        // wait for CLOSE
      } else if (type === SSH_MSG.CHANNEL_CLOSE) {
        try {
          await this._sendPacket(
            concatBytes(new Uint8Array([SSH_MSG.CHANNEL_CLOSE]), sshUint32(remoteChannel))
          );
        } catch {
          // ignore if server already closed
        }
        break;
      }
    }

    return {
      stdout: decoder.decode(concatBytes(...stdoutChunks)),
      stderr: decoder.decode(concatBytes(...stderrChunks)),
      exitStatus,
    };
  }

  close(): void {
    if (this.stream) {
      this.stream.close();
      this.stream = null;
    }
  }
}

function randomAlphaNum(len: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = '';
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

/**
 * Bootstrap an Eternal Terminal session over an already-authenticated SshClient.
 * Mirrors EternalTerminal's SshSetupHandler.cpp.
 */
export async function bootstrapEtOverSsh(
  sshClient: SshClient,
  {
    etTerminalPath = 'etterminal',
    serverFifo = '',
    term = 'xterm-256color',
    verbose = 0,
  }: BootstrapEtOptions = {}
): Promise<BootstrapEtResult> {
  const rawId = 'XXX' + randomAlphaNum(13);
  const rawPasskey = randomAlphaNum(32);

  let opts = `--verbose=${verbose}`;
  if (serverFifo) opts += ` --serverfifo=${serverFifo}`;

  const cmd = `echo '${rawId}/${rawPasskey}_${term}' | ${etTerminalPath} ${opts}`;
  const { stdout, stderr, exitStatus } = await sshClient.exec(cmd);

  const marker = 'IDPASSKEY:';
  const idx = stdout.indexOf(marker);
  if (idx === -1) {
    throw new Error(
      `etterminal did not return IDPASSKEY (exit=${exitStatus}): stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`
    );
  }
  const token = stdout.slice(idx + marker.length, idx + marker.length + 16 + 1 + 32);
  const parts = token.split('/');
  if (parts.length !== 2 || parts[0].length !== 16 || parts[1].length !== 32) {
    throw new Error(`Malformed IDPASSKEY from etterminal: ${JSON.stringify(token)}`);
  }
  return { clientId: parts[0], passkey: parts[1] };
}
