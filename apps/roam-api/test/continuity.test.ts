/**
 * 看板接单 → 执行过程 → 换台机器接续：这条链路的完整性用例。
 *
 * 这条链路最容易"看着对"：
 *   · 事件重复写没人发现（网络重试就多一份）
 *   · 跳号或中途被改写，读出来照样像一份日志
 *   · 产物传一半截断，客户端以为存好了
 *   · 换机器时旧机器还在写，两台交错
 * 每一类都造一条会红的用例。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { eventHash, integrityOf } from '../../../packages/domain/src/continuity.ts';

const TOKENS = 'tok-owner=alice|tenant-cont|task.read,task.write; tok-other=bob|tenant-cont|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T06:00:00.000Z') });
};

const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-cont',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `cont-${Math.random().toString(36).slice(2, 12)}`,
  ...extra,
});

async function makeTask(server: ReturnType<typeof buildServer>, token = 'tok-owner') {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(token),
    payload: { title: '接续用例任务' },
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.taskId as string;
}

test('事件流：seq 连续、哈希链自洽、integrity 通过', async () => {
  const server = app();
  const taskId = await makeTask(server);

  const appended = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-owner'),
    payload: {
      events: [
        { eventId: 'e1', type: 'tool.call', payload: { tool: 'pwsh', cmd: 'dir' } },
        { eventId: 'e2', type: 'tool.result', payload: { exit: 0 } },
        { eventId: 'e3', type: 'file.write', payload: { path: 'out/report.md' } },
      ],
    },
  });
  assert.equal(appended.statusCode, 200, appended.body);
  assert.equal(appended.json().data.appended, 3);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/events`, headers: headers('tok-owner') });
  const data = listed.json().data;
  assert.deepEqual(data.items.map((item: { seq: number }) => item.seq), [1, 2, 3]);
  assert.equal(data.integrity.ok, true, JSON.stringify(data.integrity));
  assert.equal(data.integrity.checked, 3);
});

test('幂等：同一批事件重放，不会写第二份', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const batch = { events: [{ eventId: 'dup-1', type: 'tool.call', payload: { n: 1 } }] };

  const first = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/events`, headers: headers('tok-owner'), payload: batch });
  const second = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/events`, headers: headers('tok-owner'), payload: batch });
  assert.equal(first.json().data.appended, 1);
  assert.equal(second.json().data.appended, 0);
  assert.deepEqual(second.json().data.duplicates, ['dup-1']);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/events`, headers: headers('tok-owner') });
  assert.equal(listed.json().data.total, 1);
});

test('断点续读：after 只取后面的事件，hasMore 说得清', async () => {
  const server = app();
  const taskId = await makeTask(server);
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-owner'),
    payload: { events: [1, 2, 3, 4, 5].map((n) => ({ eventId: `s${n}`, type: 'step', payload: { n } })) },
  });

  const tail = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/events?after=2&limit=2`, headers: headers('tok-owner') });
  assert.deepEqual(tail.json().data.items.map((item: { seq: number }) => item.seq), [3, 4]);
  assert.equal(tail.json().data.hasMore, true);

  const rest = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/events?after=4`, headers: headers('tok-owner') });
  assert.deepEqual(rest.json().data.items.map((item: { seq: number }) => item.seq), [5]);
  assert.equal(rest.json().data.hasMore, false);
});

test('integrityOf：跳号与改内容都能定位到具体 seq', () => {
  const first = { seq: 1, eventId: 'x', type: 'a', payload: {}, prevHash: 'genesis' };
  const h1 = eventHash(first, 'genesis');
  assert.equal(integrityOf([{ ...first, hash: h1 }]).ok, true);

  const skipped = integrityOf([{ ...first, hash: h1 }, { seq: 3, eventId: 'z', type: 'c', payload: {}, prevHash: h1, hash: 'x' }]);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.brokenAtSeq, 3);
  assert.match(String(skipped.reason), /seq 不连续/);

  const tampered = integrityOf([{ ...first, payload: { evil: true }, hash: h1 }]);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.brokenAtSeq, 1);
  assert.match(String(tampered.reason), /hash/);
});

test('链是绑内容的：把第 2 条内容改掉，重新算 hash 也过不了（因为它绑着 prevHash）', () => {
  const one = { seq: 1, eventId: 'a', type: 't', payload: { v: 1 }, prevHash: 'genesis' };
  const h1 = eventHash(one, 'genesis');
  const two = { seq: 2, eventId: 'b', type: 't', payload: { v: 2 }, prevHash: h1 };
  const h2 = eventHash(two, h1);
  assert.equal(integrityOf([{ ...one, hash: h1 }, { ...two, hash: h2 }]).ok, true);

  // 攻击者改内容并顺手重算第 2 条的 hash：本条自洽，但第 3 条的 prevHash 会对不上
  const forgedPayload = { v: 999 };
  const forgedHash = eventHash({ ...two, payload: forgedPayload, prevHash: h1 }, h1);
  const three = { seq: 3, eventId: 'c', type: 't', payload: { v: 3 }, prevHash: h2 };
  const forged = integrityOf([{ ...one, hash: h1 }, { ...two, payload: forgedPayload, prevHash: h1, hash: forgedHash }, { ...three, hash: eventHash(three, h2) }]);
  assert.equal(forged.ok, false, '第 3 条仍按原链算，改过第 2 条就断');
});

test('产物：sha256 对不上就拒；对的存下来并能原样取回', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const content = Buffer.from('# 报告\n跨机接续测试\n', 'utf8');
  const sha256 = createHash('sha256').update(content).digest('hex');

  const bad = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers('tok-owner'),
    payload: { name: 'report.md', kind: 'output', sha256: 'f'.repeat(64), contentBase64: content.toString('base64') },
  });
  assert.equal(bad.statusCode, 400, bad.body);
  assert.match(bad.json().error.message, /sha256/);

  const good = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers('tok-owner'),
    payload: { name: 'report.md', kind: 'output', contentType: 'text/markdown', sha256, contentBase64: content.toString('base64') },
  });
  assert.equal(good.statusCode, 200, good.body);

  const list = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/artifacts`, headers: headers('tok-owner') });
  const items = list.json().data.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].sha256, sha256);
  assert.equal(items[0].size, content.length);
  assert.equal(items[0].contentBase64, undefined, '清单不该带内容');

  const download = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/artifacts/${good.json().data.artifactId}`,
    headers: headers('tok-owner'),
  });
  const back = Buffer.from(download.json().data.contentBase64, 'base64');
  assert.equal(createHash('sha256').update(back).digest('hex'), sha256, '取回内容必须与登记的一致');
});

test('产物：同内容重复上传复用，不堆垃圾', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const content = Buffer.from('same bytes', 'utf8');
  const sha256 = createHash('sha256').update(content).digest('hex');
  const payload = { name: 'a.txt', kind: 'log', sha256, contentBase64: content.toString('base64') };

  const first = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/artifacts`, headers: headers('tok-owner'), payload });
  const again = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/artifacts`, headers: headers('tok-owner'), payload });
  assert.equal(first.json().data.reused, false);
  assert.equal(again.json().data.reused, true);
  assert.equal(again.json().data.artifactId, first.json().data.artifactId);
});

test('产物：超过 1 MiB 明确拒绝并说明该走对象存储', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const big = Buffer.alloc(1024 * 1024 + 1, 0x41);
  const response = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers('tok-owner'),
    payload: { name: 'big.bin', kind: 'output', sha256: createHash('sha256').update(big).digest('hex'), contentBase64: big.toString('base64') },
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.json().error.message, /对象存储/);
});

test('断点：写进任务，读得回来', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const saved = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/checkpoint`,
    headers: headers('tok-owner'),
    payload: { seq: 3, note: '做完前两步，等数据' },
  });
  assert.equal(saved.statusCode, 200, saved.body);

  const task = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers('tok-owner') });
  assert.equal(task.json().data.resumePoint.seq, 3);
  assert.equal(task.json().data.resumePoint.note, '做完前两步，等数据');
});

test('别人拿着已认领的任务写事件：被拒，并告诉他谁持有', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const claimed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/claim`,
    headers: headers('tok-owner'),
    payload: {},
  });
  assert.equal(claimed.statusCode, 200, claimed.body);

  const blocked = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-owner', { 'x-principal-id': 'x' }),
    payload: { events: [{ eventId: 'b1', type: 'tool.call' }] },
  });
  // 同一个 token 换不掉身份（身份来自令牌表），所以这条一定是成功的；
  // 真正要验的是"另一个 principal 写不进去"——见下一条
  assert.equal(blocked.statusCode, 200, blocked.body);

  const other = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-other'),
    payload: { events: [{ eventId: 'b2', type: 'tool.call' }] },
  });
  assert.equal(other.statusCode, 409, other.body);
  assert.match(other.json().error.message, /alice/);
});

test('接续：同一个人换设备接着干——旧 epoch 立刻失效，新设备能续写', async () => {
  let nowMs = Date.parse('2026-12-31T06:00:00.000Z');
  const clock = new FixedClock(new Date(nowMs).toISOString());
  clock.now = () => new Date(nowMs);
  (clock as unknown as { nowMs: () => number }).nowMs = () => nowMs;
  process.env.ROAM_TOKENS = TOKENS;
  const server = buildServer({ clock });

  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-owner', { 'x-device-id': 'device-A' }),
    payload: { title: '换设备接续' },
  });
  const taskId = created.json().data.taskId as string;

  const claimed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/claim`,
    headers: headers('tok-owner', { 'x-device-id': 'device-A' }),
    payload: { leaseSeconds: 30 },
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  const epochA = Number(claimed.json().data.leaseEpoch);
  assert.equal(claimed.json().data.claimedDeviceId, 'device-A');

  // 设备 A 干活：一条事件 + 一个产物 + 一个断点
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-owner', { 'x-device-id': 'device-A' }),
    payload: { events: [{ eventId: 'a1', type: 'tool.call', payload: { cmd: 'npm test' } }], epoch: epochA },
  });

  const content = Buffer.from('中间产物', 'utf8');
  const artifact = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers('tok-owner', { 'x-device-id': 'device-A' }),
    payload: {
      name: 'mid.txt',
      kind: 'output',
      sha256: createHash('sha256').update(content).digest('hex'),
      contentBase64: content.toString('base64'),
      epoch: epochA,
    },
  });
  assert.equal(artifact.statusCode, 200, artifact.body);

  const checkpoint = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/checkpoint`,
    headers: headers('tok-owner', { 'x-device-id': 'device-A' }),
    payload: { seq: 1, note: '测试跑完一半，换机器继续', artifactIds: [artifact.json().data.artifactId], epoch: epochA },
  });
  assert.equal(checkpoint.statusCode, 200, checkpoint.body);

  // 租约到期，同一人换到设备 B
  nowMs += 31_000;
  const claimedB = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/claim`,
    headers: headers('tok-owner', { 'x-device-id': 'device-B' }),
    payload: { leaseSeconds: 600 },
  });
  assert.equal(claimedB.statusCode, 200, claimedB.body);
  const epochB = Number(claimedB.json().data.leaseEpoch);
  assert.ok(epochB > epochA, `epoch 必须自增：${epochA} → ${epochB}`);
  assert.equal(claimedB.json().data.claimedDeviceId, 'device-B');

  // 设备 A 拿旧 epoch 再写：被拒（围栏生效，两台机器不会交错）
  const stale = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-owner', { 'x-device-id': 'device-A' }),
    payload: { events: [{ eventId: 'a2', type: 'tool.call' }], epoch: epochA },
  });
  assert.equal(stale.statusCode, 409, stale.body);

  // 设备 B 接续：先读断点和事件流，再从断点续写
  const task = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}`,
    headers: headers('tok-owner', { 'x-device-id': 'device-B' }),
  });
  assert.equal(task.json().data.resumePoint.seq, 1, '断点要能读到');

  const events = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/events?after=1`,
    headers: headers('tok-owner', { 'x-device-id': 'device-B' }),
  });
  assert.equal(events.json().data.items.length, 0, '断点之后没有漏掉的事件');
  assert.equal(events.json().data.integrity.ok, true);

  const resume = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-owner', { 'x-device-id': 'device-B' }),
    payload: { events: [{ eventId: 'b1', type: 'tool.call', payload: { by: 'device-B' } }], epoch: epochB },
  });
  assert.equal(resume.statusCode, 200, resume.body);
  assert.equal(resume.json().data.items[0].seq, 2, '接续写入紧接着上一条，序号不断');
});

test('接续：另一个 principal 不能直接接管，需要 owner 批准', async () => {
  // 这个用例要看的是"租约过期后也过不了治理关"，所以时钟得推过期
  let nowMs = Date.parse('2026-12-31T06:00:00.000Z');
  const clock = new FixedClock(new Date(nowMs).toISOString());
  clock.now = () => new Date(nowMs);
  (clock as unknown as { nowMs: () => number }).nowMs = () => nowMs;
  process.env.ROAM_TOKENS = TOKENS;
  const server = buildServer({ clock });
  const taskId = await makeTask(server);
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/claim`,
    headers: headers('tok-owner'),
    payload: { leaseSeconds: 30 },
  });

  nowMs += 31_000;
  const other = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/claim`,
    headers: headers('tok-other'),
    payload: { takeover: true },
  });
  assert.equal(other.statusCode, 422, other.body);
  assert.equal(other.json().error.code, 'POLICY_DENIED');
  assert.match(other.json().error.message, /批准/);
});
