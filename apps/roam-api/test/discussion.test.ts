/**
 * 任务讨论：只追加、按渠道记录、可回溯到当时的任务版本。
 *
 * 用户要求：看板之外要有"针对单个任务的反复更新与讨论"，多渠道反馈都汇总到一条时间线上。
 * 这里钉住四件事：
 *   1) 追加成功且 seq 递增（两端读到的顺序一致）
 *   2) 内容不可改写：同一 entry 再写就是新条目，原条目保持原样
 *   3) 记录来源渠道（source）与设备（deviceId）
 *   4) kind 只接受白名单；空内容被拒
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-30T03:00:00.000Z');
const TENANT = 'tenant-disc';

const headers = (principal = 'alice', device = 'DEV-A') => ({
  authorization: 'Bearer disc-test',
  'x-tenant-id': TENANT,
  'x-principal-id': principal,
  'x-device-id': device,
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `disc-${Math.random().toString(36).slice(2)}`,
});

const app = () => buildServer({ clock: T0 });

async function task(server: ReturnType<typeof app>, title = '讨论用任务') {
  const res = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().data;
}

const post = (server: ReturnType<typeof app>, taskId: string, payload: Record<string, unknown>, principal = 'alice', device = 'DEV-A') =>
  server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/discussion`, headers: headers(principal, device), payload });

const list = (server: ReturnType<typeof app>, taskId: string) =>
  server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/discussion`, headers: headers() });

test('追加两条：seq 递增、作者与渠道记录、顺序稳定', async () => {
  const server = app();
  const t = await task(server);

  const first = await post(server, t.taskId, { body: '第一条：从 DSH 会话里补充的背景', kind: 'comment', source: 'dsh' });
  assert.equal(first.statusCode, 201, first.body);
  const e1 = first.json().data;
  assert.equal(e1.seq, 1);
  assert.equal(e1.author, 'alice');
  assert.equal(e1.source, 'dsh');
  assert.equal(e1.deviceId, 'DEV-A');
  assert.equal(e1.taskVersion, t.version, '要记下这条是对着哪个版本说的');

  const second = await post(server, t.taskId, { body: '第二条：A2A 对端给的反馈', kind: 'feedback', source: 'a2a' }, 'bob', 'DEV-B');
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().data.seq, 2);

  const all = await list(server, t.taskId);
  assert.equal(all.statusCode, 200, all.body);
  const items = all.json().data.items;
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i: any) => i.seq), [1, 2]);
  assert.deepEqual(items.map((i: any) => i.author), ['alice', 'bob']);
  assert.deepEqual(items.map((i: any) => i.source), ['dsh', 'a2a']);
});

test('只追加：后一条不能改写前一条，更正靠 replyTo 指向原条目', async () => {
  const server = app();
  const t = await task(server);
  const original = (await post(server, t.taskId, { body: '初版结论：走 REST', kind: 'decision' })).json().data;

  const correction = await post(server, t.taskId, {
    body: '更正：改走 A2A，理由见下',
    kind: 'retract',
    replyTo: original.entryId,
  });
  assert.equal(correction.statusCode, 201, correction.body);
  assert.equal(correction.json().data.replyTo, original.entryId);

  const items = (await list(server, t.taskId)).json().data.items;
  const again = items.find((i: any) => i.entryId === original.entryId);
  assert.equal(again.body, '初版结论：走 REST', '原条目必须原样保留');
  assert.equal(items.length, 2, '更正是一条新条目，不是覆盖');
});

test('kind 只收白名单；空内容与超长内容被拒', async () => {
  const server = app();
  const t = await task(server);

  const badKind = await post(server, t.taskId, { body: 'x', kind: 'gossip' });
  assert.equal(badKind.json().error.code, 'INVALID_ARGUMENT', badKind.body);

  const empty = await post(server, t.taskId, { body: '   ' });
  assert.equal(empty.json().error.code, 'INVALID_ARGUMENT', empty.body);

  const tooLong = await post(server, t.taskId, { body: 'x'.repeat(4001) });
  assert.equal(tooLong.json().error.code, 'INVALID_ARGUMENT', tooLong.body);

  const ok = await post(server, t.taskId, { body: '合法的更新', kind: 'update' });
  assert.equal(ok.statusCode, 201, ok.body);
});

test('任务不存在时 404，不会写出孤儿讨论', async () => {
  const server = app();
  const res = await post(server, 'task_not_exist', { body: '无主评论' });
  assert.equal(res.json().error.code, 'RESOURCE_NOT_FOUND', res.body);
});

test('两个任务各自独立编号，互不串线', async () => {
  const server = app();
  const a = await task(server, 'A 任务');
  const b = await task(server, 'B 任务');
  const ea = (await post(server, a.taskId, { body: 'A 的第一条' })).json().data;
  const eb = (await post(server, b.taskId, { body: 'B 的第一条' })).json().data;
  assert.equal(ea.seq, 1);
  assert.equal(eb.seq, 1, '每个任务自己的 seq 从 1 开始');
  assert.equal((await list(server, a.taskId)).json().data.items.length, 1);
  assert.equal((await list(server, b.taskId)).json().data.items.length, 1);
});

test('A2A 发来的正文自动进入讨论时间线（source=a2a）', async () => {
  const server = app();
  const rpc = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { ...headers('bob', 'DEV-PEER'), 'a2a-version': '1.0' },
    payload: {
      jsonrpc: '2.0',
      id: '1',
      method: 'SendMessage',
      params: { message: { role: 'user', messageId: 'm-1', parts: [{ kind: 'text', text: '对端反馈：这个任务的验收标准要补一条' }] } },
    },
  });
  assert.equal(rpc.statusCode, 200, rpc.body);
  const taskId = rpc.json().result.id;
  assert.ok(taskId, 'A2A 应建出任务');

  const thread = await list(server, taskId);
  assert.equal(thread.statusCode, 200, thread.body);
  const items = thread.json().data.items;
  assert.equal(items.length, 1, 'A2A 正文应留一条讨论');
  assert.equal(items[0].source, 'a2a');
  assert.equal(items[0].author, 'bob');
  assert.equal(items[0].deviceId, 'DEV-PEER');
  assert.match(items[0].body, /验收标准/);
});

test('并发更正：两个人同时更正同一条，两条都留下，且标出存在多个版本', async () => {
  const server = app();
  const t = await task(server);
  const original = (await post(server, t.taskId, { body: '初始结论：先做 A', kind: 'decision' })).json().data;

  const alice = await post(server, t.taskId, { body: '更正：应该先做 B', kind: 'retract', replyTo: original.entryId }, 'alice', 'DEV-A');
  const bob = await post(server, t.taskId, { body: '更正：应该先做 C', kind: 'retract', replyTo: original.entryId }, 'bob', 'DEV-B');
  assert.equal(alice.statusCode, 201, alice.body);
  assert.equal(bob.statusCode, 201, bob.body);

  // 第二条更正要明确告诉调用方"这条已经被别人更正过了"
  const conflict = bob.json().data.concurrentCorrections;
  assert.ok(conflict, '第二条更正没有提示并发更正');
  assert.equal(conflict.targetSeq, 1);
  assert.deepEqual(conflict.alsoCorrectedBy, [2]);
  assert.equal(alice.json().data.concurrentCorrections, undefined, '第一条更正不该报并发');

  const thread = (await list(server, t.taskId)).json().data;
  assert.equal(thread.correctionCount, 2, '两条更正都应保留');
  assert.equal(thread.contested, 1, '应统计出有 1 条被多个更正指着');

  const target = thread.items.find((item: any) => item.seq === 1);
  assert.deepEqual(target.correctedBy, [2, 3], '被更正条目应列出全部更正它的 seq');
  assert.equal(target.superseded, true);
  assert.equal(target.latestCorrectionSeq, 3, '最新的更正是 #3');

  const second = thread.items.find((item: any) => item.seq === 3);
  assert.equal(second.correctsSeq, 1, '更正条目要知道自己更正的是 #1');
});

test('普通回复不带更正标记，也不会把原条目标成被更正', async () => {
  const server = app();
  const t = await task(server);
  const first = (await post(server, t.taskId, { body: '先做 A', kind: 'decision' })).json().data;
  await post(server, t.taskId, { body: '补充一句', kind: 'comment', replyTo: first.entryId });
  const thread = (await list(server, t.taskId)).json().data;
  const target = thread.items.find((item: any) => item.seq === 1);
  assert.equal(target.correctedBy, undefined, '普通回复不算更正');
  assert.equal(thread.correctionCount, 0);
});

test('回复关系要落到数据里：replyTo 与 replyToSeq 都存下来', async () => {
  const server = app();
  const t = await task(server, '楼层要对得上');

  const first = await post(server, t.taskId, { body: '一楼' });
  assert.equal(first.statusCode, 201, first.body);
  const firstEntry = first.json().data;

  const reply = await post(server, t.taskId, { body: '回一楼', replyTo: firstEntry.entryId });
  assert.equal(reply.statusCode, 201, reply.body);
  const replyEntry = reply.json().data;
  assert.equal(replyEntry.replyTo, firstEntry.entryId);
  assert.equal(replyEntry.replyToSeq, firstEntry.seq, '要记下"回的是第几楼"');

  const listed = await list(server, t.taskId);
  const stored = listed.json().data.items.find((item: any) => item.entryId === replyEntry.entryId);
  assert.equal(stored.replyToSeq, firstEntry.seq);
  assert.equal(stored.replyToMissing, false);
});

test('回复一条不存在的讨论：404，不许悄悄当普通评论存下来', async () => {
  const server = app();
  const t = await task(server, '回不存在的楼层');
  const bad = await post(server, t.taskId, { body: '回一条没有的', replyTo: 'tdis_does_not_exist' });
  assert.equal(bad.statusCode, 404, `应 404，实际 ${bad.statusCode}: ${bad.body}`);
});

test('父楼层被删之后：列表仍然说得清"回的是第几楼"', async () => {
  const server = app();
  const t = await task(server, '父楼层会消失');
  const first = await post(server, t.taskId, { body: '一楼' });
  const firstEntry = first.json().data;
  const reply = await post(server, t.taskId, { body: '回一楼', replyTo: firstEntry.entryId });
  const replyEntry = reply.json().data;

  // 直接从存储里删掉父楼层，模拟"那条不在了"
  await (server as any).deps?.store?.delete?.(TENANT, 'task_discussion', firstEntry.entryId);

  const listed = await list(server, t.taskId);
  const stored = listed.json().data.items.find((item: any) => item.entryId === replyEntry.entryId);
  assert.equal(stored.replyToSeq, firstEntry.seq, '父楼层没了也要记得它是第几楼');
});
