// Minimal RFC 8949 CBOR decoder (Uint8Array-based, browser + Node compatible).

const textDecoder = new TextDecoder();

export type CborValue =
  | number
  | string
  | Uint8Array<ArrayBuffer>
  | CborValue[]
  | Map<CborValue, CborValue>
  | boolean
  | null
  | undefined;

export interface CborDecodeResult {
  value: CborValue;
  offset: number;
}

function readUint(buf: Uint8Array, offset: number, ai: number): { val: number; next: number } {
  if (ai < 24) return { val: ai, next: offset };
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (ai === 24) return { val: buf[offset], next: offset + 1 };
  if (ai === 25) return { val: dv.getUint16(offset, false), next: offset + 2 };
  if (ai === 26) return { val: dv.getUint32(offset, false), next: offset + 4 };
  if (ai === 27) return { val: Number(dv.getBigUint64(offset, false)), next: offset + 8 };
  throw new Error(`Unsupported CBOR additional info: ${ai}`);
}

export function decodeFirst(buf: Uint8Array | ArrayBuffer, startOffset = 0): CborDecodeResult {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let offset = startOffset;

  function parse(): CborValue {
    if (offset >= u8.length) throw new Error('Unexpected end of CBOR');
    const initial = u8[offset++];
    const major = initial >>> 5;
    const ai = initial & 0x1f;

    if (major === 0) {
      const { val, next } = readUint(u8, offset, ai);
      offset = next;
      return val;
    }
    if (major === 1) {
      const { val, next } = readUint(u8, offset, ai);
      offset = next;
      return -1 - val;
    }
    if (major === 2) {
      const { val: len, next } = readUint(u8, offset, ai);
      offset = next;
      const bytes = u8.slice(offset, offset + len);
      offset += len;
      return bytes;
    }
    if (major === 3) {
      const { val: len, next } = readUint(u8, offset, ai);
      offset = next;
      const str = textDecoder.decode(u8.subarray(offset, offset + len));
      offset += len;
      return str;
    }
    if (major === 4) {
      const { val: len, next } = readUint(u8, offset, ai);
      offset = next;
      const arr: CborValue[] = [];
      for (let i = 0; i < len; i++) arr.push(parse());
      return arr;
    }
    if (major === 5) {
      const { val: len, next } = readUint(u8, offset, ai);
      offset = next;
      const map = new Map<CborValue, CborValue>();
      for (let i = 0; i < len; i++) {
        const k = parse();
        const v = parse();
        map.set(k, v);
      }
      return map;
    }
    if (major === 6) {
      const { next } = readUint(u8, offset, ai);
      offset = next;
      return parse();
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
      throw new Error(`Unsupported CBOR simple value: ${ai}`);
    }
    throw new Error(`Unknown CBOR major type ${major}`);
  }

  const value = parse();
  return { value, offset };
}

export function decode(buf: Uint8Array | ArrayBuffer): CborValue {
  return decodeFirst(buf, 0).value;
}
