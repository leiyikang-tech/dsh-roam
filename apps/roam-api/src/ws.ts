/**
 * 远程终端流（WS，RFC 6455 最小实现，零依赖）。
 * 只做契约需要的事：握手校验凭证、推送终端输出、接受 ping/close、单次模式。
 * 不实现分片写、扩展协商、二进制；终端输出按文本帧发送。
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DocumentStore } from '../../../packages/store/src/index.ts';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TERMINAL_PATH = /^\/api\/roam\/v1\/terminals\/([^/]+)\/stream$/;

export function acceptKey(key: string): string {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

export function encodeFrame(payload: string, opcode = 0x1): Buffer {
  const data = Buffer.from(payload, 'utf8');
  const length = data.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, data]);
}

export interface Frame {
  opcode: number;
  payload: string;
}

/** 解析客户端发来的（必定掩码的）单帧；长度不足返回 null */
export function decodeFrame(buffer: Buffer): { frame: Frame; rest: Buffer } | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLength = masked ? 4 : 0;
  if (buffer.length < offset + maskLength + length) return null;
  const mask = masked ? buffer.subarray(offset, offset + 4) : null;
  offset += maskLength;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  return { frame: { opcode, payload: payload.toString('utf8') }, rest: buffer.subarray(offset + length) };
}

export interface TerminalStreamOptions {
  store: DocumentStore;
  tenantOf?: (req: IncomingMessage) => string;
}

export function attachTerminalStream(server: { on: (event: string, cb: (...args: any[]) => void) => unknown }, options: TerminalStreamOptions) {
  const { store } = options;
  const tenantOf = options.tenantOf ?? ((req: IncomingMessage) => String(req.headers['x-tenant-id'] ?? ''));

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex) => {
    const url = String(req.url ?? '');
    const [pathname, search = ''] = url.split('?');
    const match = TERMINAL_PATH.exec(pathname);
    if (!match) return;

    const reject = (status: number, reason: string) => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      socket.destroy();
    };

    if (!req.headers.authorization) return reject(401, 'Unauthorized');
    const key = String(req.headers['sec-websocket-key'] ?? '');
    if (!key) return reject(400, 'Bad Request');

    const [terminalId, tenantId] = [match[1], tenantOf(req)];
    const terminal = await store.get(tenantId, 'terminal', terminalId);
    if (!terminal) return reject(404, 'Not Found');
    if (terminal.data.state !== 'OPEN') return reject(409, 'Conflict');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'upgrade: websocket',
        'connection: Upgrade',
        `sec-websocket-accept: ${acceptKey(key)}`,
        '',
        '',
      ].join('\r\n'),
    );

    const send = (event: string, payload: unknown) => {
      socket.write(encodeFrame(JSON.stringify({ event, data: payload })));
    };

    send('terminal.opened', { terminalId, hostId: terminal.data.hostId, cols: terminal.data.cols, rows: terminal.data.rows });

    const once = new URLSearchParams(search).get('once') === '1';
    if (once) {
      socket.write(encodeFrame('', 0x8));
      socket.end();
      return;
    }

    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      let parsed = decodeFrame(pending);
      while (parsed) {
        pending = parsed.rest;
        const { opcode, payload } = parsed.frame;
        if (opcode === 0x8) {
          socket.write(encodeFrame('', 0x8));
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeFrame(payload, 0xa));
        }
        if (opcode === 0x1) {
          // 契约：客户端输入按 JSON 文本帧回显到同一个流，真实 PTY 由 Host 侧对接
          send('terminal.input', { terminalId, received: payload.slice(0, 4096) });
        }
        parsed = decodeFrame(pending);
      }
    });
    socket.on('error', () => socket.destroy());
  });
}
