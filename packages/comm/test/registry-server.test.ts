/**
 * 注册表测试：签名、TTL、过滤、撤销、幂等更新。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ServiceRegistry,
  REGISTRY_SIGNATURE_HEADER,
  signRegistryDoc,
  signaturePayload,
  type PublishDocLike,
} from '../src/registry-server.ts';

const SECRET = 'test-secret-0001';
const T0 = new Date('2026-12-27T00:00:00.000Z');

const doc = (over: Partial<PublishDocLike> = {}): PublishDocLike => ({
  schema: 'dsh-roam.publish/1',
  serviceId: 'roam_abc',
  version: '0.5.3',
  api: { baseUrl: 'https://roam.example.com/', operations: 95, spec: '1.1.0' },
  auth: { type: 'oauth2' },
  capabilities: ['tasks.dispatch', 'sessions.events'],
  identity: { fingerprint256: 'SHA256:abc' },
  ttlSeconds: 300,
  ...over,
});

const build = (now = T0) => {
  const clock = { value: now };
  const registry = new ServiceRegistry({ secret: SECRET, clock: () => clock.value });
  return { registry, clock };
};

const announce = (registry: ServiceRegistry, payload = doc(), secret = SECRET) =>
  registry.announce(payload, signRegistryDoc(payload, secret));

test('签名正确 → 入库；返回规范化的 endpoint 与过期时间', () => {
  const { registry } = build();
  const result = announce(registry);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entry.endpoint, 'https://roam.example.com');
  assert.equal(result.entry.expiresAt, '2026-12-27T00:05:00.000Z');
  assert.deepEqual(result.entry.capabilities, ['sessions.events', 'tasks.dispatch']);
});

test('缺签名 / 签名不匹配 → 401', () => {
  const { registry } = build();
  const missing = registry.announce(doc(), undefined);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 401);

  const wrong = registry.announce(doc(), signRegistryDoc(doc(), 'other-secret'));
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.equal(wrong.code, 'UNAUTHENTICATED');
});

test('签名字段顺序稳定：能力顺序不同不影响签名', () => {
  const a = doc({ capabilities: ['a.b', 'c.d'] });
  const b = doc({ capabilities: ['c.d', 'a.b'] });
  assert.equal(signaturePayload(a), signaturePayload(b));
  assert.equal(signRegistryDoc(a, SECRET), signRegistryDoc(b, SECRET));
});

test('改任何一个签名字段都会导致验签失败（防篡改）', () => {
  const { registry } = build();
  const original = doc();
  const signature = signRegistryDoc(original, SECRET);
  const tampered = doc({ api: { baseUrl: 'https://evil.example.com', operations: 95, spec: '1.1.0' } });
  const result = registry.announce(tampered, signature);
  assert.equal(result.ok, false);
});

test('结构校验：schema / serviceId / baseUrl / capabilities', () => {
  const { registry } = build();
  const cases: PublishDocLike[] = [
    doc({ schema: 'other/1' }),
    doc({ serviceId: undefined }),
    doc({ api: { baseUrl: 'not-a-url' } }),
    doc({ capabilities: [] }),
  ];
  for (const payload of cases) {
    const result = registry.announce(payload, signRegistryDoc(payload, SECRET));
    assert.equal(result.ok, false, JSON.stringify(payload));
    if (!result.ok) assert.equal(result.code, 'INVALID_ARGUMENT');
  }
});

test('TTL 被夹在上限内：声明 10 小时也只给 1 小时', () => {
  const { registry } = build();
  const result = announce(registry, doc({ ttlSeconds: 36_000 }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entry.expiresAt, '2026-12-27T01:00:00.000Z');
});

test('过期后 list 不可见，snapshot 仍保留（可审计）', () => {
  const { registry, clock } = build();
  announce(registry);
  assert.equal(registry.list().length, 1);

  clock.value = new Date('2026-12-27T00:06:00.000Z');
  assert.equal(registry.list().length, 0);
  assert.equal(registry.snapshot().length, 1);
  assert.equal(registry.snapshot()[0].revoked, undefined);
});

test('同一 serviceId 重复发布只更新，不新增', () => {
  const { registry } = build();
  announce(registry);
  announce(registry, doc({ version: '0.5.4' }));
  assert.equal(registry.list().length, 1);
  assert.equal(registry.list()[0].version, '0.5.4');
});

test('按能力过滤、按关键字搜索', () => {
  const { registry } = build();
  announce(registry);
  announce(registry, doc({ serviceId: 'roam_def', api: { baseUrl: 'https://lab.corp', operations: 95 }, capabilities: ['media.upload'] }));

  assert.equal(registry.list({ capability: 'tasks.dispatch' }).length, 1);
  assert.equal(registry.list({ capability: 'nope' }).length, 0);
  assert.equal(registry.list({ q: 'lab.corp' }).length, 1);
  assert.equal(registry.list({ q: 'ROAM_ABC' }).length, 1);
});

test('撤销后立即不可见，重复撤销返回 false', () => {
  const { registry } = build();
  announce(registry);
  assert.equal(registry.withdraw('roam_abc'), true);
  assert.equal(registry.list().length, 0);
  assert.equal(registry.withdraw('roam_abc'), false);
  assert.equal(registry.withdraw('roam_missing'), false);
});

test('签名头常量与客户端约定一致', () => {
  assert.equal(REGISTRY_SIGNATURE_HEADER, 'x-roam-signature');
});
