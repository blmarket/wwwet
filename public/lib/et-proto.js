// Minimal Protobuf wire encoder/decoder for EternalTerminal's ET.proto & ETerminal.proto.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const ET_PROTOCOL_VERSION = 6;

export const EtPacketType = {
  HEARTBEAT: 254,
  INITIAL_PAYLOAD: 253,
  INITIAL_RESPONSE: 252,
};

export const ConnectStatus = {
  NEW_CLIENT: 1,
  RETURNING_CLIENT: 2,
  INVALID_KEY: 3,
  MISMATCHED_PROTOCOL: 4,
};

export const TerminalPacketType = {
  KEEP_ALIVE: 0,
  TERMINAL_BUFFER: 1,
  TERMINAL_INFO: 2,
  PORT_FORWARD_DESTINATION_REQUEST: 5,
  PORT_FORWARD_DESTINATION_RESPONSE: 6,
  PORT_FORWARD_DATA: 7,
  TERMINAL_USER_INFO: 8,
  TERMINAL_INIT: 9,
  JUMPHOST_INIT: 10,
};

function encodeVarint(val) {
  let n = BigInt(val);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: Number(BigInt.asIntN(64, result)), offset: pos };
    }
    shift += 7n;
  }
  throw new Error('Truncated varint');
}

function concatChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function writeVarintField(chunks, fieldNum, val) {
  chunks.push(new Uint8Array(encodeVarint((fieldNum << 3) | 0)));
  chunks.push(new Uint8Array(encodeVarint(val)));
}

function writeBytesField(chunks, fieldNum, bytes) {
  chunks.push(new Uint8Array(encodeVarint((fieldNum << 3) | 2)));
  chunks.push(new Uint8Array(encodeVarint(bytes.length)));
  chunks.push(bytes);
}

function writeStringField(chunks, fieldNum, str) {
  writeBytesField(chunks, fieldNum, encoder.encode(str));
}

function parseFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.offset;
    const fieldNum = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.offset;
      fields.push({ fieldNum, wireType, value: v.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.offset;
      const bytes = buf.subarray(pos, pos + len.value);
      pos += len.value;
      fields.push({ fieldNum, wireType, value: bytes });
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType}`);
    }
  }
  return fields;
}

export function encodeConnectRequest({ clientId, version = ET_PROTOCOL_VERSION }) {
  const chunks = [];
  if (clientId !== undefined) writeStringField(chunks, 1, clientId);
  if (version !== undefined) writeVarintField(chunks, 2, version);
  return concatChunks(chunks);
}

export function decodeConnectResponse(buf) {
  const out = { status: 0, error: '' };
  for (const f of parseFields(buf)) {
    if (f.fieldNum === 1) out.status = f.value;
    else if (f.fieldNum === 2) out.error = decoder.decode(f.value);
  }
  return out;
}

export function encodeSequenceHeader(sequenceNumber) {
  const chunks = [];
  writeVarintField(chunks, 1, sequenceNumber);
  return concatChunks(chunks);
}

export function decodeSequenceHeader(buf) {
  let sequenceNumber = 0;
  for (const f of parseFields(buf)) {
    if (f.fieldNum === 1) sequenceNumber = f.value;
  }
  return { sequenceNumber };
}

export function encodeCatchupBuffer(buffers) {
  const chunks = [];
  for (const b of buffers) {
    writeBytesField(chunks, 1, b);
  }
  return concatChunks(chunks);
}

export function decodeCatchupBuffer(buf) {
  const buffers = [];
  for (const f of parseFields(buf)) {
    if (f.fieldNum === 1) buffers.push(new Uint8Array(f.value));
  }
  return { buffers };
}

export function encodeInitialPayload({ jumphost = false } = {}) {
  const chunks = [];
  writeVarintField(chunks, 1, jumphost ? 1 : 0);
  return concatChunks(chunks);
}

export function decodeInitialResponse(buf) {
  const out = { error: '' };
  for (const f of parseFields(buf)) {
    if (f.fieldNum === 1) out.error = decoder.decode(f.value);
  }
  return out;
}

export function encodeTerminalBuffer(bytes) {
  const chunks = [];
  writeBytesField(chunks, 1, bytes);
  return concatChunks(chunks);
}

export function decodeTerminalBuffer(buf) {
  let buffer = new Uint8Array(0);
  for (const f of parseFields(buf)) {
    if (f.fieldNum === 1) buffer = new Uint8Array(f.value);
  }
  return { buffer };
}

export function encodeTerminalInfo({ id = '', row, column, width = 0, height = 0 }) {
  const chunks = [];
  if (id) writeStringField(chunks, 1, id);
  if (row !== undefined) writeVarintField(chunks, 2, row);
  if (column !== undefined) writeVarintField(chunks, 3, column);
  if (width !== undefined) writeVarintField(chunks, 4, width);
  if (height !== undefined) writeVarintField(chunks, 5, height);
  return concatChunks(chunks);
}
