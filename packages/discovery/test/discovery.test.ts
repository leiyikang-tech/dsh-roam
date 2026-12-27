import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  buildPublishDocument,
  dnsSdRecords,
  mergeRecords,
  RegistryProvider,
  serviceIdOf,
  StaticProvider,
  type ServiceRecord,
} from '../src/index.ts';
import { RoamError } from '../../../packages/kernel/src/index.ts';

const base = {
  displayName: '研发一部 Roam 控制面',
  baseUrl: 'https://roam.example.com',
  version: '0.5.1',
  specVersion: '1.1.0',
  operations: 95,
  capabilities: ['tasks.dispatch', 'sessions.events', 'terminal.ws'],
  auth: { type: 'oauth2' as const, protectedResourceMetadata: '/.well-known/oauth-protected-resource', scopes: ['task.write'] },
  now: new Date('2026-12-27T00:00:00.000Z'),
};

test('发布文档含四要素：地址、身份、鉴权、能力', () => {
  const doc = buildPublishDocument(base);
  assert.equal(doc.schema, 'dsh-roam.publish/1');
  assert.equal(doc.api.baseUrl, 'https://roam.example.com');
  assert.equal(doc.api.operations, 95);
  assert.equal(doc.auth.type, 'oauth2');
  assert.deepEqual(doc.capabilities, ['sessions.events', 'tasks.dispatch', 'terminal.ws']);
  assert.equal(doc.ttlSeconds, 300);
  assert.equal(doc.updatedAt, '2026-12-27T00:00:00.000Z');
});

test('serviceId 派生幂等：同一 baseUrl 尾斜杠/大小写不同也算同一个', () => {
  assert.equal(serviceIdOf('https://Roam.Example.com/'), serviceIdOf('https://roam.example.com'));
  assert.notEqual(serviceIdOf('https://roam.example.com'), serviceIdOf('https://other.example.com'));
  const a = buildPublishDocument(base);
  const b = buildPublishDocument({ ...base, displayName: '改个名字' });
  assert.equal(a.serviceId, b.serviceId);
});

test('发布文档拒绝内网地址与密钥字段', () => {
  assert.throws(
    () => buildPublishDocument({ ...base, baseUrl: 'http://192.168.1.10:7788' }),
    (error: unknown) => error instanceof RoamError && error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => buildPublishDocument({ ...base, displayName: 'token=abc123' }),
    (error: unknown) => error instanceof RoamError && error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => buildPublishDocument({ ...base, capabilities: [] }),
    (error: unknown) => error instanceof RoamError,
  );
});

test('本地回环允许 http（开发场景）', () => {
  const doc = buildPublishDocument({ ...base, baseUrl: 'http://127.0.0.1:7788' });
  assert.equal(doc.api.baseUrl, 'http://127.0.0.1:7788');
});

test('DNS-SD 记录：SRV 指向 host:port，TXT 带版本/路径/鉴权，单条 ≤255 字节', () => {
  const records = dnsSdRecords({
    domain: 'lab.corp',
    host: 'roam-01',
    port: 443,
    path: '/api/roam/v1',
    auth: 'mtls',
    fingerprint256: 'SHA256:abc',
    capabilities: ['terminal.ws', 'tasks.dispatch'],
    specVersion: '1.1.0',
    tenantHint: 'x-tenant-id',
    tls: true,
  });
  assert.equal(records.serviceType, '_roam-tls._tcp.lab.corp');
  assert.ok(records.srv.includes('SRV 10 5 443 roam-01.lab.corp.'));
  assert.ok(records.txt.includes('"v=roam1"'));
  assert.ok(records.txt.includes('"path=/api/roam/v1"'));
  assert.ok(records.txt.includes('"auth=mtls"'));
  assert.ok(records.txt.includes('"fp=SHA256:abc"'));
  assert.ok(records.txt.includes('"caps=terminal.ws,tasks.dispatch"'));
  assert.ok(records.zone.includes('_services._dns-sd._udp.lab.corp.'));

  for (const chunk of records.txt.match(/"[^"]*"/g) ?? []) {
    assert.ok(Buffer.byteLength(chunk.slice(1, -1), 'utf8') <= 255, `TXT 超长: ${chunk}`);
  }
});

test('超长 TXT 被截断而不是抛出（避免 DNS 报文非法）', () => {
  const records = dnsSdRecords({
    domain: 'lab.corp',
    host: 'roam-01',
    port: 443,
    capabilities: Array.from({ length: 40 }, (_, i) => `cap-${i}-${'x'.repeat(10)}`),
  });
  const chunks = records.txt.match(/"[^"]*"/g) ?? [];
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.slice(1, -1), 'utf8') <= 255));
});

test('StaticProvider 从 mcp.json 解析出 ServiceRecord', async () => {
  const provider = new StaticProvider({
    mcpServers: {
      'roam-lab': { url: 'https://roam.lab.corp/mcp', headers: { Authorization: 'Bearer x' } },
    },
  });
  const records = await provider.list();
  assert.equal(records.length, 1);
  assert.equal(records[0].endpoint, 'https://roam.lab.corp/mcp');
  assert.equal(records[0].auth, 'token');
  assert.equal(records[0].source, 'static');
});

test('注册表：announce → list 可见；withdraw 后再查为空；401 明确报错', async () => {
  const store = new Map<string, any>();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (String(req.headers.authorization ?? '') !== 'Bearer reg-token') {
        res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const url = String(req.url);
      if (req.method === 'POST' && url === '/registry/announce') {
        const doc = JSON.parse(body);
        store.set(doc.serviceId, { ...doc, source: 'registry', ttlSeconds: doc.ttlSeconds });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ serviceId: doc.serviceId, expiresAt: '2026-12-27T00:05:00.000Z' }));
        return;
      }
      if (req.method === 'GET' && url.startsWith('/registry/services')) {
        const capability = new URLSearchParams(url.split('?')[1] ?? '').get('capability');
        const items = [...store.values()].filter((item) => !capability || item.capabilities.includes(capability));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items }));
        return;
      }
      if (req.method === 'DELETE' && url.startsWith('/registry/services/')) {
        store.delete(decodeURIComponent(url.split('/').pop()!));
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const provider = new RegistryProvider({ baseUrl: `http://127.0.0.1:${port}`, token: 'reg-token' });

  const doc = buildPublishDocument(base);
  const announced = await provider.announce(doc);
  assert.equal(announced.serviceId, doc.serviceId);

  const listed = await provider.list({ capability: 'tasks.dispatch' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].source, 'registry');

  const none = await provider.list({ capability: 'nope' });
  assert.equal(none.length, 0);

  await provider.withdraw(doc.serviceId);
  assert.equal((await provider.list()).length, 0);

  const bad = new RegistryProvider({ baseUrl: `http://127.0.0.1:${port}`, token: 'wrong' });
  await assert.rejects(
    () => bad.list(),
    (error: unknown) => error instanceof RoamError && error.code === 'UNAUTHENTICATED',
  );
  await new Promise((resolve) => server.close(resolve));
});

test('多来源合并：指纹一致合并能力，不一致记冲突且静态优先', () => {
  const a: ServiceRecord = { serviceId: 'roam_x', endpoint: 'https://a', caps: ['x'], auth: 'mtls', fingerprint256: 'SHA256:1', source: 'registry', ttlSeconds: 60 };
  const b: ServiceRecord = { serviceId: 'roam_x', endpoint: 'https://a', caps: ['y'], auth: 'mtls', fingerprint256: 'SHA256:1', source: 'static', ttlSeconds: 0 };
  const merged = mergeRecords([a, b]);
  assert.equal(merged.conflicts.length, 0);
  assert.deepEqual(merged.merged[0].caps.sort(), ['x', 'y']);

  const c: ServiceRecord = { ...a, fingerprint256: 'SHA256:2' };
  const conflicted = mergeRecords([a, c]);
  assert.equal(conflicted.conflicts.length, 1);
  assert.match(conflicted.conflicts[0], /指纹不一致/);
});
