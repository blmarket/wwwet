// Pure-TS XSalsa20-Poly1305 (libsodium crypto_secretbox_easy / crypto_secretbox_open_easy)
// Zero external dependencies; works in both browsers and Node.js.

function rotl32(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function load32LE(b: Uint8Array, i: number): number {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}

function store32LE(b: Uint8Array, i: number, v: number): void {
  b[i] = v & 0xff;
  b[i + 1] = (v >>> 8) & 0xff;
  b[i + 2] = (v >>> 16) & 0xff;
  b[i + 3] = (v >>> 24) & 0xff;
}

function salsa20Core(out: Uint8Array, input: Uint32Array, hsalsa: boolean): void {
  const x = new Uint32Array(16);
  for (let i = 0; i < 16; i++) x[i] = input[i];

  for (let i = 0; i < 10; i++) {
    // Column rounds
    x[4] ^= rotl32((x[0] + x[12]) >>> 0, 7);
    x[8] ^= rotl32((x[4] + x[0]) >>> 0, 9);
    x[12] ^= rotl32((x[8] + x[4]) >>> 0, 13);
    x[0] ^= rotl32((x[12] + x[8]) >>> 0, 18);

    x[9] ^= rotl32((x[5] + x[1]) >>> 0, 7);
    x[13] ^= rotl32((x[9] + x[5]) >>> 0, 9);
    x[1] ^= rotl32((x[13] + x[9]) >>> 0, 13);
    x[5] ^= rotl32((x[1] + x[13]) >>> 0, 18);

    x[14] ^= rotl32((x[10] + x[6]) >>> 0, 7);
    x[2] ^= rotl32((x[14] + x[10]) >>> 0, 9);
    x[6] ^= rotl32((x[2] + x[14]) >>> 0, 13);
    x[10] ^= rotl32((x[6] + x[2]) >>> 0, 18);

    x[3] ^= rotl32((x[15] + x[11]) >>> 0, 7);
    x[7] ^= rotl32((x[3] + x[15]) >>> 0, 9);
    x[11] ^= rotl32((x[7] + x[3]) >>> 0, 13);
    x[15] ^= rotl32((x[11] + x[7]) >>> 0, 18);

    // Row rounds
    x[1] ^= rotl32((x[0] + x[3]) >>> 0, 7);
    x[2] ^= rotl32((x[1] + x[0]) >>> 0, 9);
    x[3] ^= rotl32((x[2] + x[1]) >>> 0, 13);
    x[0] ^= rotl32((x[3] + x[2]) >>> 0, 18);

    x[6] ^= rotl32((x[5] + x[4]) >>> 0, 7);
    x[7] ^= rotl32((x[6] + x[5]) >>> 0, 9);
    x[4] ^= rotl32((x[7] + x[6]) >>> 0, 13);
    x[5] ^= rotl32((x[4] + x[7]) >>> 0, 18);

    x[11] ^= rotl32((x[10] + x[9]) >>> 0, 7);
    x[8] ^= rotl32((x[11] + x[10]) >>> 0, 9);
    x[9] ^= rotl32((x[8] + x[11]) >>> 0, 13);
    x[10] ^= rotl32((x[9] + x[8]) >>> 0, 18);

    x[12] ^= rotl32((x[15] + x[14]) >>> 0, 7);
    x[13] ^= rotl32((x[12] + x[15]) >>> 0, 9);
    x[14] ^= rotl32((x[13] + x[12]) >>> 0, 13);
    x[15] ^= rotl32((x[14] + x[13]) >>> 0, 18);
  }

  if (hsalsa) {
    // HSalsa20 outputs x[0], x[5], x[10], x[15], x[6], x[7], x[8], x[9]
    const idx = [0, 5, 10, 15, 6, 7, 8, 9];
    for (let i = 0; i < 8; i++) store32LE(out, i * 4, x[idx[i]]);
  } else {
    for (let i = 0; i < 16; i++) store32LE(out, i * 4, (x[i] + input[i]) >>> 0);
  }
}

const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);

function hsalsa20(key: Uint8Array, nonce16: Uint8Array): Uint8Array<ArrayBuffer> {
  const input = new Uint32Array(16);
  input[0] = SIGMA[0];
  input[1] = load32LE(key, 0);
  input[2] = load32LE(key, 4);
  input[3] = load32LE(key, 8);
  input[4] = load32LE(key, 12);
  input[5] = SIGMA[1];
  input[6] = load32LE(nonce16, 0);
  input[7] = load32LE(nonce16, 4);
  input[8] = load32LE(nonce16, 8);
  input[9] = load32LE(nonce16, 12);
  input[10] = SIGMA[2];
  input[11] = load32LE(key, 16);
  input[12] = load32LE(key, 20);
  input[13] = load32LE(key, 24);
  input[14] = load32LE(key, 28);
  input[15] = SIGMA[3];

  const subkey = new Uint8Array(32);
  salsa20Core(subkey, input, true);
  return subkey;
}

function xsalsa20Xor(
  msg: Uint8Array,
  nonce24: Uint8Array,
  key32: Uint8Array
): { polyKey: Uint8Array<ArrayBuffer>; out: Uint8Array<ArrayBuffer> } {
  const subkey = hsalsa20(key32, nonce24.subarray(0, 16));
  const state = new Uint32Array(16);
  state[0] = SIGMA[0];
  state[1] = load32LE(subkey, 0);
  state[2] = load32LE(subkey, 4);
  state[3] = load32LE(subkey, 8);
  state[4] = load32LE(subkey, 12);
  state[5] = SIGMA[1];
  state[6] = load32LE(nonce24, 16);
  state[7] = load32LE(nonce24, 20);
  state[8] = 0;
  state[9] = 0;
  state[10] = SIGMA[2];
  state[11] = load32LE(subkey, 16);
  state[12] = load32LE(subkey, 20);
  state[13] = load32LE(subkey, 24);
  state[14] = load32LE(subkey, 28);
  state[15] = SIGMA[3];

  const block = new Uint8Array(64);
  // First block: first 32 bytes are Poly1305 one-time key; next 32 bytes XOR first 32 bytes of msg
  salsa20Core(block, state, false);
  const polyKey = block.slice(0, 32);
  const out = new Uint8Array(msg.length);

  let offset = 0;
  const firstChunk = Math.min(32, msg.length);
  for (let i = 0; i < firstChunk; i++) {
    out[i] = msg[i] ^ block[32 + i];
  }
  offset += firstChunk;

  while (offset < msg.length) {
    state[8] = (state[8] + 1) >>> 0;
    if (state[8] === 0) state[9] = (state[9] + 1) >>> 0;
    salsa20Core(block, state, false);
    const n = Math.min(64, msg.length - offset);
    for (let i = 0; i < n; i++) {
      out[offset + i] = msg[offset + i] ^ block[i];
    }
    offset += n;
  }

  return { polyKey, out };
}

// Poly1305 using BigInt (exact, clean, fast enough for terminal I/O)
const P1305 = (1n << 130n) - 5n;

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    v = (v << 8n) | BigInt(bytes[i]);
  }
  return v;
}

function poly1305Mac(msg: Uint8Array, key32: Uint8Array): Uint8Array<ArrayBuffer> {
  const rBytes = key32.slice(0, 16);
  rBytes[3] &= 15;
  rBytes[7] &= 15;
  rBytes[11] &= 15;
  rBytes[15] &= 15;
  rBytes[4] &= 252;
  rBytes[8] &= 252;
  rBytes[12] &= 252;

  const r = bytesToBigIntLE(rBytes);
  const s = bytesToBigIntLE(key32.subarray(16, 32));

  let acc = 0n;
  for (let i = 0; i < msg.length; i += 16) {
    const end = Math.min(i + 16, msg.length);
    const chunk = msg.subarray(i, end);
    const n = bytesToBigIntLE(chunk) + (1n << BigInt(chunk.length * 8));
    acc = ((acc + n) * r) % P1305;
  }

  acc = (acc + s) & ((1n << 128n) - 1n);
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    tag[i] = Number((acc >> BigInt(i * 8)) & 0xffn);
  }
  return tag;
}

export const SECRETBOX_KEYBYTES = 32;
export const SECRETBOX_NONCEBYTES = 24;
export const SECRETBOX_MACBYTES = 16;

export function secretboxEasy(
  plaintext: Uint8Array,
  nonce: Uint8Array,
  key: Uint8Array
): Uint8Array<ArrayBuffer> {
  if (key.length !== SECRETBOX_KEYBYTES) throw new Error('Invalid key length');
  if (nonce.length !== SECRETBOX_NONCEBYTES) throw new Error('Invalid nonce length');
  const { polyKey, out: ciphertext } = xsalsa20Xor(plaintext, nonce, key);
  const tag = poly1305Mac(ciphertext, polyKey);
  const result = new Uint8Array(16 + ciphertext.length);
  result.set(tag, 0);
  result.set(ciphertext, 16);
  return result;
}

export function secretboxOpenEasy(
  boxed: Uint8Array,
  nonce: Uint8Array,
  key: Uint8Array
): Uint8Array<ArrayBuffer> | null {
  if (key.length !== SECRETBOX_KEYBYTES) throw new Error('Invalid key length');
  if (nonce.length !== SECRETBOX_NONCEBYTES) throw new Error('Invalid nonce length');
  if (boxed.length < SECRETBOX_MACBYTES) return null;

  const tag = boxed.subarray(0, 16);
  const ciphertext = boxed.subarray(16);
  const { polyKey, out: plaintext } = xsalsa20Xor(ciphertext, nonce, key);
  const expectedTag = poly1305Mac(ciphertext, polyKey);

  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= tag[i] ^ expectedTag[i];
  if (diff !== 0) return null;
  return plaintext;
}
