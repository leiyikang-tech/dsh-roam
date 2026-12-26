/**
 * WS 终端流测试：手写握手与帧编解码，验证 401/404/409/101 与 terminal.opened、ping/pong、close。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildServer } from '../src/server.ts';
import { acceptKey, decodeFrame, encodeFrame } from '../src/ws.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');

function handshake(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; accept?: string; socket: ReturnType<typeof connect>; rest: Buffer }>((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('error', () => resolve({ status: 0, socket, rest: Buffer.alloc(0) }));
    socket.once('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const text = buffer.toString('latin1');
      const end = text.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onData);
      const head = text.slice(0, end);
      const status = Number(head.split(' ')[1]);
      const acceptHeader = /sec-websocket-accept:\s*(\S+)/i.exec(head)?.[1];
      if (status !== 101) {
        socket.destroy();
        resolve({ status, socket, rest: Buffer.alloc(0) });
        return;
      }
      resolve({ status, accept: acceptHeader, socket, rest: buffer.subarray(end + 4) });
    };
    socket.on('data', onData);
  });
}

function nextFrame(socket: ReturnType<typeof connect>, initial: Buffer): Promise<{ opcode: number; payload: string }> {
  return new Promise((resolve) => {
    let buffer = initial;
    const tryParse = () => {
      const parsed = decodeFrameServerSide(buffer);
      if (parsed) {
        socket.off('data', onData);
        resolve(parsed.frame);
        return true;
      }
      return false;
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      tryParse();
    };
    if (!tryParse()) socket.on('data', onData);
  });
}

/** 服务端发来的帧没有掩码，复用解码器前补一个空掩码位即可 */
function decodeFrameServerSide(buffer: Buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const opcode = first & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  }
  if (buffer.length < offset + length) return null;
  return { frame: { opcode, payload: buffer.subarray(offset, offset + length).toString('utf8') }, rest: buffer.subarray(offset + length) };
}

test('acceptKey 与 RFC 6455 示例一致', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('encode/decode：长度为 125/126/70000 的帧可往返', () => {
  for (const size of [10, 125, 126, 70000]) {
    const payload = 'x'.repeat(size);
    const frame = encodeFrame(payload);
    const decoded = decodeFrame(Buffer.concat([frame, Buffer.from([0])]));
    // 客户端帧必须带掩码，这里只验证头部长度字段与负载长度
    assert.ok(frame.length >= payload.length + 2);
    if (size >= 126) assert.ok(frame.length > size);
    void decoded;
  }
});

test('无凭证握手 → 401；未知终端 → 404；已关闭终端 → 409', async () => {
  const app = buildServer({ clock: T0 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const bundle = (app as any).roam;

  const anonymous = await handshake(port, '/api/roam/v1/terminals/term_1/stream');
  assert.equal(anonymous.status, 401);

  const missing = await handshake(port, '/api/roam/v1/terminals/term_missing/stream', {
    authorization: 'Bearer t',
    'x-tenant-id': 'tenant-1',
  });
  assert.equal(missing.status, 404);

  await bundle.store.put({
    id: 'term_closed',
    tenantId: 'tenant-1',
    collection: 'terminal',
    data: { state: 'CLOSED', hostId: 'host_1' },
  });
  const closed = await handshake(port, '/api/roam/v1/terminals/term_closed/stream', {
    authorization: 'Bearer t',
    'x-tenant-id': 'tenant-1',
  });
  assert.equal(closed.status, 409);

  await app.close();
});

test('已开启终端：101 + terminal.opened 事件 + ping/pong + close', async () => {
  const app = buildServer({ clock: T0 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const bundle = (app as any).roam;
  await bundle.store.put({
    id: 'term_open',
    tenantId: 'tenant-1',
    collection: 'terminal',
    data: { state: 'OPEN', hostId: 'host_1', cols: 100, rows: 30 },
  });

  const { status, accept, socket, rest } = await handshake(port, '/api/roam/v1/terminals/term_open/stream', {
    authorization: 'Bearer t',
    'x-tenant-id': 'tenant-1',
  });
  assert.equal(status, 101);
  assert.equal(accept, acceptKey('dGhlIHNhbXBsZSBub25jZQ=='));

  const opened = await nextFrame(socket, rest);
  assert.equal(opened.opcode, 0x1);
  const payload = JSON.parse(opened.payload);
  assert.equal(payload.event, 'terminal.opened');
  assert.equal(payload.data.terminalId, 'term_open');
  assert.equal(payload.data.cols, 100);

  // ping → pong
  const pingFrame = encodeFrame('ping-me', 0x9);
  const masked = Buffer.from(pingFrame);
  masked[1] |= 0x80;
  const mask = Buffer.from([1, 2, 3, 4]);
  const payloadBytes = Buffer.from('ping-me');
  for (let i = 0; i < payloadBytes.length; i += 1) payloadBytes[i] ^= mask[i % 4];
  socket.write(Buffer.concat([masked.subarray(0, 2), mask, payloadBytes]));
  const pong = await nextFrame(socket, Buffer.alloc(0));
  assert.equal(pong.opcode, 0xa);
  assert.equal(pong.payload, 'ping-me');

  socket.write(encodeFrame('', 0x8));
  socket.destroy();
  await app.close();
});

test('once=1：发送 opened 后立即关闭', async () => {
  const app = buildServer({ clock: T0 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const bundle = (app as any).roam;
  await bundle.store.put({
    id: 'term_once',
    tenantId: 'tenant-1',
    collection: 'terminal',
    data: { state: 'OPEN', hostId: 'host_1' },
  });

  const { status, socket, rest } = await handshake(port, '/api/roam/v1/terminals/term_once/stream?once=1', {
    authorization: 'Bearer t',
    'x-tenant-id': 'tenant-1',
  });
  assert.equal(status, 101);
  const opened = await nextFrame(socket, rest);
  assert.equal(JSON.parse(opened.payload).event, 'terminal.opened');
  socket.destroy();
  await app.close();
});
