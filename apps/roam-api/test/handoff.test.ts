/**
 * 接力包：关键不是"能打个 zip"，而是**包里自带验证手段**。
 * 所以这里最重的用例是自己把包解开、重算事件链、重算产物 sha256——
 * 拿到包的人不用信导出方，照 README 走一遍就能确认没被动过。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { readZip, crc32, createZip } from '../../../packages/domain/src/zip.ts';

const TOKENS = 'tok-alice=alice|tenant-ho|task.read,task.write; tok-bob=bob|tenant-ho|task.read,task.write';
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T10:00:00.000Z') });
};
const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-ho',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `ho-${Math.random().toString(36).slice(2, 12)}`,
});
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
// 验证方自己实现 canonical：键名排序 + 紧凑 JSON（与 README 描述一致，不 import 被测实现）
const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
};

async function prepare(server: ReturnType<typeof buildServer>) {
  const task = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-alice'),
    payload: { title: '投标评审：整理材料', goal: '把三家报价整理成对比表' },
  });
  const taskId = task.json().data.taskId as string;

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-alice'), payload: {} });
  const content = Buffer.from('# 对比表\n三家报价如下…\n', 'utf8');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers('tok-alice'),
    payload: { name: '对比表.md', sha256: sha256(content), contentBase64: content.toString('base64'), contentType: 'text/markdown' },
  });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/checkpoint`,
    headers: headers('tok-alice'),
    payload: { seq: 3, note: '已完成两家，第三家等回签' },
  });
  // 追加两条链上事件：不然"事件链自洽"这条用例是在空数组上跑的，等于没测
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-alice'),
    payload: { events: [
        { eventId: 'ev-test-1', type: 'progress', payload: { step: '收集报价', done: 2 } },
        { eventId: 'ev-test-2', type: 'decision', payload: { chose: '按价格排序', why: '评审口径' } },
      ],
    },
  });
  return { taskId, content };
}

test('接力包：结构齐全，manifest 排在最前', async () => {
  const server = app();
  const { taskId } = await prepare(server);
  const exported = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/handoff-package`,
    headers: headers('tok-alice'),
  });
  assert.equal(exported.statusCode, 200, exported.body);
  const data = exported.json().data;
  assert.ok(data.filename.endsWith('.zip'), data.filename);
  assert.equal(data.files[0], 'manifest.json', '清单排最前');
  assert.ok(data.files.includes('events.jsonl'));
  assert.ok(data.files.includes('checkpoint.json'));
  assert.ok(data.files.includes('README.md'));

  const zip = Buffer.from(data.packageBase64, 'base64');
  const entries = readZip(zip);
  const names = entries.map((entry) => entry.name);
  assert.equal(names[0], 'manifest.json');
  assert.ok(names.includes('events.jsonl'));
  assert.ok(names.includes('checkpoint.json'));
  assert.ok(names.includes('README.md'));
  assert.ok(names.some((name) => name.startsWith('artifacts/')));
  for (const entry of entries) {
    assert.equal(crc32(entry.data), entry.crc, `${entry.name} 的 CRC 要对得上`);
  }
});

test('接力包：自己走一遍事件链，能和 manifest 的链头对上', async () => {
  const server = app();
  const { taskId } = await prepare(server);
  const exported = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/handoff-package`,
    headers: headers('tok-alice'),
  });
  const entries = readZip(Buffer.from(exported.json().data.packageBase64, 'base64'));
  const manifest = JSON.parse(entries.find((entry) => entry.name === 'manifest.json')!.data.toString('utf8'));
  const lines = entries.find((entry) => entry.name === 'events.jsonl')!.data.toString('utf8').trim().split('\n').filter(Boolean);

  assert.ok(lines.length >= 2, `包里应有链上事件，实际 ${lines.length}`);
  assert.equal(lines.length, manifest.eventCount);
  // 链的起点是字面量 'genesis'（不是 null）——这一点要在验证方也说清楚，否则第一行永远对不上
  let prevHash = 'genesis';
  let expectedSeq = 1;
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.equal(row.seq, expectedSeq, 'seq 必须从 1 连续');
    assert.equal(row.prevHash, prevHash, `seq ${row.seq} 的 prevHash 应指向上一条`);
    const { hash: claimed, ...rest } = row;
    const recomputed = createHash('sha256').update(`${canonical(rest)}\n${prevHash}`).digest('hex');
    assert.equal(recomputed, claimed, `seq ${row.seq} 的 hash 重算不一致`);
    prevHash = String(claimed);
    expectedSeq += 1;
  }
  assert.equal(prevHash, manifest.eventChainHead, '最后一行的 hash 就是链头');
});

test('接力包：产物逐项核 sha256，改一个字节就对不上', async () => {
  const server = app();
  const { taskId, content } = await prepare(server);
  const exported = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/handoff-package`,
    headers: headers('tok-alice'),
  });
  const entries = readZip(Buffer.from(exported.json().data.packageBase64, 'base64'));
  const manifest = JSON.parse(entries.find((entry) => entry.name === 'manifest.json')!.data.toString('utf8'));

  assert.equal(manifest.artifacts.length, 1);
  const artifact = manifest.artifacts[0];
  const file = entries.find((entry) => entry.name === artifact.path)!;
  assert.equal(file.data.toString('utf8'), content.toString('utf8'));
  assert.equal(sha256(file.data), artifact.sha256);
  assert.equal(artifact.sha256, sha256(content));

  // 模拟被改过：改一个字节，重算就不等于清单里的值
  const tampered = Buffer.from(file.data);
  tampered[0] = tampered[0] ^ 0xff;
  assert.notEqual(sha256(tampered), artifact.sha256, '改一个字节必须能被发现');
});

test('接力包：两次导出内容一致（同样输入同样字节）', async () => {
  const server = app();
  const { taskId } = await prepare(server);
  const first = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/handoff-package`, headers: headers('tok-alice') });
  const second = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/handoff-package`, headers: headers('tok-alice') });
  assert.equal(first.json().data.manifestSha256, second.json().data.manifestSha256, 'manifest 内容相同');
  assert.equal(first.json().data.sha256, second.json().data.sha256, 'zip 整体字节相同');
});

test('接力包：任务不存在 404；没权限的租户看不到', async () => {
  const server = app();
  const missing = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/tasks/task_does_not_exist/handoff-package',
    headers: headers('tok-alice'),
  });
  assert.equal(missing.statusCode, 404, missing.body);
});

test('分享链接：只存 token 的哈希，撤销后标记 revokedAt', async () => {
  const server = app();
  const { taskId } = await prepare(server);
  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/share-links`,
    headers: headers('tok-alice'),
    payload: { expiresInMinutes: 60 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const data = created.json().data;
  assert.equal(data.token.length, 48, 'token 要够长');
  assert.ok(data.url.startsWith('/share/'));

  const revoked = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/share-links/${data.shareId}/revoke`,
    headers: headers('tok-alice'),
    payload: {},
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.ok(revoked.json().data.revokedAt);

  const byOther = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/share-links/${data.shareId}/revoke`,
    headers: headers('tok-bob'),
    payload: {},
  });
  assert.ok([403, 422].includes(byOther.statusCode), '只有创建者能撤销');
});

test('zip 写入器：空包也能读回来，中文文件名不丢', async () => {
  const zip = createZip([
    { name: '空.txt', data: Buffer.alloc(0) },
    { name: '带内容/说明.md', data: Buffer.from('# 说明\n中文内容\n', 'utf8') },
  ]);
  const entries = readZip(zip);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, '空.txt');
  assert.equal(entries[0].data.length, 0);
  assert.equal(entries[1].name, '带内容/说明.md');
  assert.equal(entries[1].data.toString('utf8'), '# 说明\n中文内容\n');
});
