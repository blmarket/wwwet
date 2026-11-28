import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { defineConfig, type Plugin } from 'vite';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 64 * 1024 * 1024;

interface TcpTarget {
  host: string;
  port: number;
}

function parseHostPort(raw: string): TcpTarget | null {
  const value = raw.trim();
  if (!value) return null;

  let host: string;
  let portStr: string;

  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']:');
    if (closeIdx === -1) return null;
    host = value.slice(1, closeIdx);
    portStr = value.slice(closeIdx + 2);
  } else {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx === -1) return null;
    host = value.slice(0, colonIdx);
    portStr = value.slice(colonIdx + 1);
  }

  const port = Number(portStr);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { host, port };
}

function loadTargetMap(): Map<string, TcpTarget> {
  const targets = new Map<string, TcpTarget>();
  const configPath = process.env.WEBSSH_TARGET_CONFIG;

  if (configPath) {
    const content = fs.readFileSync(configPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const sep = line.indexOf(':');
      if (sep === -1) continue;
      const token = line.slice(0, sep).trim();
      const target = parseHostPort(line.slice(sep + 1));
      if (token && target) {
        targets.set(token, target);
      }
    }
    return targets;
  }

  const sshTarget = parseHostPort(process.env.WEBSSH_SSH_TARGET || '127.0.0.1:22');
  const etTarget = parseHostPort(process.env.WEBSSH_ET_TARGET || '127.0.0.1:2022');
  if (sshTarget) targets.set('localhost-ssh', sshTarget);
  if (etTarget) targets.set('localhost-et', etTarget);
  return targets;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain\r\n' +
      `Content-Length: ${Buffer.byteLength(message)}\r\n` +
      '\r\n' +
      message
  );
  socket.destroy();
}

function bridgeWebSocketToTcp(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: TcpTarget
): void {
  const wsKey = req.headers['sec-websocket-key'];
  if (typeof wsKey !== 'string' || !wsKey) {
    rejectUpgrade(socket, 400, 'Missing Sec-WebSocket-Key');
    return;
  }

  const tcp = net.createConnection({ host: target.host, port: target.port });
  let upgraded = false;
  let closed = false;
  let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (!tcp.destroyed) tcp.destroy();
    if (!socket.destroyed) socket.destroy();
  };

  const processWsBuffer = () => {
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuf.length < 4) return;
        payloadLen = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuf.length < 10) return;
        const bigLen = rxBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          cleanup();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (rxBuf.length < frameLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = rxBuf.subarray(offset, offset + 4);
        const dataOffset = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rxBuf[dataOffset + i] ^ mask[i & 3];
        }
      } else {
        rxBuf.copy(payload, 0, offset, offset + payloadLen);
      }

      rxBuf = rxBuf.subarray(frameLen);

      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        if (payload.length > 0 && !tcp.destroyed) {
          tcp.write(payload);
        }
      } else if (opcode === 0x8) {
        if (!socket.destroyed) {
          socket.end(encodeWsFrame(0x8, payload.subarray(0, 2)));
        }
        cleanup();
        return;
      } else if (opcode === 0x9) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0xA, payload));
        }
      }
    }
  };

  tcp.once('connect', () => {
    upgraded = true;
    const acceptKey = crypto
      .createHash('sha1')
      .update(wsKey + WS_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
    ];

    const reqProto = req.headers['sec-websocket-protocol'];
    if (typeof reqProto === 'string' && reqProto.trim()) {
      const firstProto = reqProto.split(',')[0]?.trim();
      if (firstProto) {
        headers.push(`Sec-WebSocket-Protocol: ${firstProto}`);
      }
    }

    socket.write(`${headers.join('\r\n')}\r\n\r\n`);

    if (head.length > 0) {
      rxBuf = Buffer.concat([rxBuf, head]);
      processWsBuffer();
    }
  });

  tcp.on('data', (chunk: Buffer) => {
    if (!socket.destroyed) {
      socket.write(encodeWsFrame(0x2, chunk));
    }
  });

  tcp.on('end', () => {
    if (!socket.destroyed) {
      socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
    }
    cleanup();
  });

  tcp.on('error', (err) => {
    if (!upgraded && !socket.destroyed) {
      rejectUpgrade(socket, 502, `Upstream TCP error: ${err.message}`);
    }
    cleanup();
  });

  socket.on('data', (chunk: Buffer) => {
    rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
    processWsBuffer();
  });

  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

function websshDevServerPlugin(useBuiltinWsBridge: boolean): Plugin {
  return {
    name: 'webssh-dev-server',
    apply: 'serve',
    configureServer(server) {
      const publicDir = path.resolve(server.config.publicDir);
      const reloadIfPublic = (file: string) => {
        const resolved = path.resolve(file);
        if (resolved === publicDir || resolved.startsWith(`${publicDir}${path.sep}`)) {
          server.ws.send({ type: 'full-reload' });
        }
      };

      server.watcher.on('change', reloadIfPublic);
      server.watcher.on('add', reloadIfPublic);
      server.watcher.on('unlink', reloadIfPublic);

      if (!useBuiltinWsBridge) return;

      server.httpServer?.on('upgrade', (req, socket, head) => {
        if (!req.url) return;
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname !== '/ws') return;

        const token = url.searchParams.get('token') ?? '';
        let targets: Map<string, TcpTarget>;
        try {
          targets = loadTargetMap();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          rejectUpgrade(socket, 500, `Failed to load target config: ${msg}`);
          return;
        }

        const target = targets.get(token);
        if (!target) {
          rejectUpgrade(socket, 404, `Unknown websockify token: ${token}`);
          return;
        }

        bridgeWebSocketToTcp(req, socket, head, target);
      });
    },
  };
}

const wsTarget = process.env.WEBSSH_WS_TARGET;

export default defineConfig({
  plugins: [websshDevServerPlugin(!wsTarget)],
  server: {
    host: process.env.WEBSSH_DEV_HOST || '127.0.0.1',
    port: Number(process.env.WEBSSH_DEV_PORT || 5173),
    proxy: wsTarget
      ? {
          '/ws': {
            target: wsTarget,
            ws: true,
          },
        }
      : undefined,
  },
});
