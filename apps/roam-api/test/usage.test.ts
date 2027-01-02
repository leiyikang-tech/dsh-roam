/**
 * 成本归集：只收 token 计数。
 *
 * 这块的唯一真实风险是"顺手把内容也存下来"，所以用例里最重要的一条不是聚合算得对不对，
 * 而是**带 prompt 字段的请求必须被拒**——拒绝而不是忽略，否则内容还是进了库。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS =
  'tok-alice=alice|tenant-use|task.read,task.write; ' +
  'tok-bob=bob|tenant-use|task.read,task.write; ' +
  'tok-admin=admin|tenant-use|task.read,task.write,usage.read.all';

class MutableClock extends FixedClock {
  mark = '2026-12-31T09:00:00.000Z';
  now(): Date {
    return new Date(this.mark);
  }
  nowMs(): number {
    return Date.parse(this.mark);
  }
}

const clock = new MutableClock('2026-12-31T09:00:00.000Z');
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  delete process.env.ROAM_USAGE_QUOTA_TOKENS;
  return buildServer({ clock });
};

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-use',
  'x-scopes': token === 'tok-admin' ? 'task.read,task.write,usage.read.all' : 'task.read,task.write',
  'idempotency-key': `use-${Math.random().toString(36).slice(2, 12)}`,
});

const record = (server: ReturnType<typeof buildServer>, token: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers(token), payload });

test('记一笔：算出 total，principal 只能是调用者自己', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const created = await record(server, 'tok-alice', { inputTokens: 1200, outputTokens: 300, model: 'deepseek-chat' });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().data.totalTokens, 1500);

  const summary = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers('tok-alice') });
  const groups = summary.json().data.groups;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, 'alice', '没写 principalId 也要记在自己名下');
});

test('带内容字段直接拒（不是忽略）：prompt / messages 一律 INVALID_ARGUMENT', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  for (const field of ['prompt', 'messages', 'content']) {
    const rejected = await record(server, 'tok-alice', {
      inputTokens: 10,
      outputTokens: 10,
      [field]: '这是一段不该被上传的内容',
    });
    assert.equal(rejected.statusCode, 400, `${field} 应被拒：${rejected.body}`);
    assert.match(rejected.json().error.message, /只收 token 计数/);
  }
  // 未知字段也拒，避免"以后再加个字段顺手把内容带进来"
  const unknown = await record(server, 'tok-alice', { inputTokens: 10, outputTokens: 10, foo: 'bar' });
  assert.equal(unknown.statusCode, 400, unknown.body);
});

test('全 0 或负数拒：0 token 的记录没有归集价值', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const zero = await record(server, 'tok-alice', { inputTokens: 0, outputTokens: 0 });
  assert.equal(zero.statusCode, 400, zero.body);
  const negative = await record(server, 'tok-alice', { inputTokens: -5, outputTokens: 10 });
  assert.equal(negative.statusCode, 400, negative.body);
});

test('默认只看自己；带 usage.read.all 才能看全租户', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  await record(server, 'tok-alice', { inputTokens: 1000, outputTokens: 0 });
  await record(server, 'tok-bob', { inputTokens: 500, outputTokens: 0 });

  const aliceView = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers('tok-alice') });
  assert.equal(aliceView.json().data.scope, 'self');
  assert.equal(aliceView.json().data.totals.totalTokens, 1000);

  const adminView = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers('tok-admin') });
  assert.equal(adminView.json().data.scope, 'tenant');
  assert.equal(adminView.json().data.totals.totalTokens, 1500);
  assert.equal(adminView.json().data.groups.length, 2);
});

test('按模型/按天分组，且按总量倒序', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  await record(server, 'tok-admin', { inputTokens: 100, outputTokens: 0, model: 'cheap' });
  await record(server, 'tok-admin', { inputTokens: 900, outputTokens: 100, model: 'expensive' });
  await record(server, 'tok-admin', { inputTokens: 50, outputTokens: 0, model: 'cheap', at: '2026-12-30T23:00:00.000Z' });

  const byModel = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary?groupBy=model', headers: headers('tok-admin') });
  const models = byModel.json().data.groups;
  assert.equal(models[0].key, 'expensive', '总量大的在前');
  assert.equal(models.find((g: { key: string }) => g.key === 'cheap').totalTokens, 150);

  const byDay = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary?groupBy=day', headers: headers('tok-admin') });
  const days = byDay.json().data.groups.map((g: { key: string }) => g.key).sort();
  assert.deepEqual(days, ['2026-12-30', '2026-12-31']);
});

test('归到项目：任务挂项目才归得到，没挂就是"未归属项目"', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const project = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: { name: '归集测试项目' },
  });
  const projectId = project.json().data.projectId as string;
  const task = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-alice'),
    payload: { title: '烧 token 的任务', projectId },
  });
  const taskId = task.json().data.taskId as string;

  const withProject = await record(server, 'tok-alice', { inputTokens: 700, outputTokens: 300, taskId });
  assert.equal(withProject.json().data.projectId, projectId, '记的时候就把项目归一化下来');

  const loose = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-alice'),
    payload: { title: '没挂项目的任务' },
  });
  await record(server, 'tok-alice', { inputTokens: 400, outputTokens: 0, taskId: loose.json().data.taskId });

  const byProject = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary?groupBy=project', headers: headers('tok-alice') });
  const groups = byProject.json().data.groups;
  const mine = groups.find((g: { key: string }) => g.key === projectId);
  assert.equal(mine.totalTokens, 1000);
  assert.ok(groups.some((g: { key: string }) => g.key === '未归属项目'), '如实显示未归属，不假装归到某个项目');
});

test('配额：设了上限，超了只在汇总里标 overQuota，不阻断写入', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();

  const nonAdmin = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/quota',
    headers: headers('tok-alice'),
    payload: { monthlyTokens: 1000 },
  });
  assert.ok([403, 422].includes(nonAdmin.statusCode), nonAdmin.body);
  assert.equal(nonAdmin.json().error.code, 'PERMISSION_DENIED', '普通账号不能改配额');

  const ok = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/quota',
    headers: headers('tok-admin'),
    payload: { monthlyTokens: 1000 },
  });
  assert.equal(ok.statusCode, 200, ok.body);

  await record(server, 'tok-admin', { inputTokens: 800, outputTokens: 0 });
  const under = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers('tok-admin') });
  assert.equal(under.json().data.quota.overQuota, false);
  assert.equal(under.json().data.quota.usedThisMonth, 800);

  const stillAccepted = await record(server, 'tok-admin', { inputTokens: 500, outputTokens: 0 });
  assert.equal(stillAccepted.statusCode, 201, '超配额不阻断——归集只负责说清楚，阻断是策略层的事');

  const over = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers('tok-admin') });
  assert.equal(over.json().data.quota.overQuota, true);
  assert.equal(over.json().data.quota.remaining, 0);
});

test('导出：JSONL 与 CSV 都只含计数与归属，不含内容', async () => {
  clock.mark = '2026-12-31T09:15:00.000Z';
  const server = app();
  await record(server, 'tok-alice', { inputTokens: 100, outputTokens: 50, model: 'm1' });

  const jsonl = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/export?format=jsonl', headers: headers('tok-alice') });
  const lines = jsonl.json().data.content.trim().split('\n');
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.principalId, 'alice');
  assert.equal(parsed.totalTokens, 150);
  assert.equal(parsed.prompt, undefined, '导出里不该有任何内容字段');

  const csv = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/export?format=csv', headers: headers('tok-alice') });
  const rows = csv.json().data.content.trim().split('\n');
  assert.equal(rows[0], 'at,principalId,model,taskId,projectId,inputTokens,outputTokens,cachedTokens,totalTokens,source');
  assert.ok(rows[1].includes('alice'));
});

test('时间范围过滤：from/to 都按 ISO 字符串比较', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  await record(server, 'tok-admin', { inputTokens: 100, outputTokens: 0, at: '2026-12-01T00:00:00.000Z' });
  await record(server, 'tok-admin', { inputTokens: 200, outputTokens: 0, at: '2026-12-15T00:00:00.000Z' });

  const ranged = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/usage/summary?from=2026-12-10T00:00:00.000Z&to=2026-12-20T00:00:00.000Z',
    headers: headers('tok-admin'),
  });
  assert.equal(ranged.json().data.totals.totalTokens, 200);
  assert.equal(ranged.json().data.records, 1);
});


test('项目归集：按人拆开，没有 usage.read.all 只看自己', async () => {
  const app = buildServer({ clock: new FixedClock('2026-12-31T08:00:00.000Z') } as never);
  const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-use', 'x-scopes': 'task.read,task.write', 'idempotency-key': 'k' + Math.random() });

  const project = await app.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '成本项目' } });
  assert.equal(project.statusCode, 201, project.body);
  const projectId = project.json().data.projectId;

  const task = await app.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('tok-alice'), payload: { title: '成本任务', projectId } });
  assert.equal(task.statusCode, 201, task.body);
  const taskId = task.json().data.taskId;

  for (const [token, input, output] of [['tok-alice', 120, 80], ['tok-bob', 30, 20]] as const) {
    const recorded = await app.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers(token), payload: { taskId, inputTokens: input, outputTokens: output } });
    assert.equal(recorded.statusCode, 201, recorded.body);
  }

  const mine = await app.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/token-usage`, headers: headers('tok-bob') });
  assert.equal(mine.statusCode, 200, mine.body);
  assert.equal(mine.json().data.scope, 'mine');
  assert.equal(mine.json().data.byPrincipal.length, 1, '没有 usage.read.all 只该看到自己');
  assert.equal(mine.json().data.byPrincipal[0].principalId, 'bob');

  const all = await app.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/token-usage`, headers: headers('tok-admin') });
  const data = all.json().data;
  assert.equal(data.scope, 'project');
  assert.equal(data.totalTokens, 250);
  assert.equal(data.byPrincipal[0].principalId, 'alice');
  assert.equal(data.byPrincipal[0].share, 80);
  assert.equal(data.records, 2);
});


test('预算刹车：被拦下要留痕，项目里查得到原因', async () => {
  const app = buildServer({ clock: new FixedClock('2026-12-31T08:00:00.000Z') } as never);
  const headers = (token: string, scopes = 'task.read,task.write') => ({
    authorization: `Bearer ${token}`,
    'x-tenant-id': 'tenant-use',
    'x-scopes': scopes,
    'idempotency-key': 'k' + Math.random(),
  });

  // 预算存在 quota 文档里（enforce 才生效），由带 usage.read.all 的账号设置
  const quota = await app.inject({ method: 'POST', url: '/api/roam/v1/usage/quota', headers: headers('tok-admin', 'task.read,task.write,usage.read.all'), payload: { enforce: true, monthlyTokens: 1 } });
  assert.equal(quota.statusCode, 200, quota.body);

  const project = await app.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '预算项目' } });
  const projectId = project.json().data.projectId;
  const task = await app.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('tok-alice'), payload: { title: '预算任务', projectId } });
  const taskId = task.json().data.taskId;

  await app.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers('tok-alice'), payload: { taskId, inputTokens: 5, outputTokens: 5 } });

  const claim = await app.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-alice'), payload: {} });
  assert.equal(claim.statusCode, 422, claim.body);

  const blocks = await app.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/budget-blocks`, headers: headers('tok-alice') });
  assert.equal(blocks.statusCode, 200, blocks.body);
  assert.equal(blocks.json().data.count, 1, blocks.body);
  const first = blocks.json().data.items[0];
  assert.equal(first.scope, 'tenant-month');
  assert.equal(first.limit, 1);
  assert.ok(first.used >= 10, `应记下当时已用，实际 ${first.used}`);
  assert.ok(first.taskId);
});
test('预算面板的开关跟着权限走：能改的人才看得到', async () => {
  const app = buildServer({ clock: new FixedClock('2026-12-31T08:00:00.000Z') } as never);
  const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-use', 'x-scopes': 'task.read,task.write', 'idempotency-key': 'k' + Math.random() });

  const project = await app.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '权限项目' } });
  const projectId = project.json().data.projectId;

  const mine = await app.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/token-usage`, headers: headers('tok-alice') });
  assert.equal(mine.json().data.canManageBudget, false, '普通成员不该看到预算面板');

  const admin = await app.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/token-usage`, headers: { ...headers('tok-admin'), 'x-scopes': 'task.read,task.write,usage.read.all' } });
  assert.equal(admin.json().data.canManageBudget, true, '带 usage.read.all 的人应该能改');

  // 界面上不给按钮，接口上也要挡住
  const denied = await app.inject({ method: 'POST', url: '/api/roam/v1/usage/quota', headers: headers('tok-alice'), payload: { monthlyTokens: 10 } });
  assert.equal(denied.statusCode, 403, denied.body);
});

test('趋势：按天摊开、缺数据补 0，窗口外的记录单独计数', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '趋势项目' } });
  const projectId = project.json().data.projectId;
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('tok-alice'), payload: { title: '趋势任务', projectId } });
  const taskId = task.json().data.taskId;

  // 今天两条、昨天一条、很久以前一条（窗口外）
  for (const [at, input] of [
    ['2026-12-31T02:00:00.000Z', 100],
    ['2026-12-31T05:00:00.000Z', 50],
    ['2026-12-30T05:00:00.000Z', 30],
    ['2026-01-01T05:00:00.000Z', 7],
  ]) {
    const recorded = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/usage/records',
      headers: headers('tok-alice'),
      payload: { taskId, inputTokens: input, outputTokens: 0, at },
    });
    assert.equal(recorded.statusCode, 201, recorded.body);
  }

  const trend = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/usage-trend?days=7`,
    headers: headers('tok-admin'),
  });
  assert.equal(trend.statusCode, 200, trend.body);
  const data = trend.json().data;
  assert.equal(data.items.length, 7, '要补满 7 天，不能缺格');
  assert.equal(data.items[6].date, '2026-12-31', '最后一天是今天');
  assert.equal(data.items[6].totalTokens, 150);
  assert.equal(data.items[5].totalTokens, 30);
  assert.equal(data.items[0].totalTokens, 0, '没有数据的那天是 0，不是缺格');
  assert.equal(data.totalTokens, 180, '窗口外的那 7 个 token 不算进来');
  assert.equal(data.outsideWindow, 1, '但要告诉你有多少条在窗口外');
  assert.equal(data.peakDay, '2026-12-31');
  assert.equal(data.peakTokens, 150);
});

test('趋势：没有 usage.read.all 的人只看得到自己的', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '趋势项目2' } });
  const projectId = project.json().data.projectId;
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('tok-alice'), payload: { title: '趋势任务2', projectId } });
  const taskId = task.json().data.taskId;

  for (const [token, input] of [['tok-alice', 100], ['tok-bob', 40]] as const) {
    await server.inject({
      method: 'POST',
      url: '/api/roam/v1/usage/records',
      headers: headers(token),
      payload: { taskId, inputTokens: input, outputTokens: 0, at: '2026-12-31T03:00:00.000Z' },
    });
  }

  const mine = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/usage-trend?days=3`,
    headers: headers('tok-bob'),
  });
  assert.equal(mine.json().data.scope, 'mine');
  assert.equal(mine.json().data.totalTokens, 40, mine.body);

  const all = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/usage-trend?days=3`,
    headers: headers('tok-admin'),
  });
  assert.equal(all.json().data.scope, 'project');
  assert.equal(all.json().data.totalTokens, 140, all.body);
});

test('趋势：天数有上限，days 乱填不会把库扫穿', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '趋势项目3' } });
  const projectId = project.json().data.projectId;

  for (const days of ['0', '-5', '10000', 'abc']) {
    const trend = await server.inject({
      method: 'GET',
      url: `/api/roam/v1/projects/${projectId}/usage-trend?days=${days}`,
      headers: headers('tok-admin'),
    });
    assert.equal(trend.statusCode, 200, `days=${days} 不该 500：${trend.body}`);
    const data = trend.json().data;
    assert.ok(data.items.length >= 1 && data.items.length <= 90, `days=${days} 被夹到 1..90，实际 ${data.items.length}`);
  }
});

test('预算预警：花到 80% 先提醒一次，不等到超了才拦', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  {
    const server = app();
    const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '预警项目' } });
    const projectId = project.json().data.projectId;
    // 配额走接口设：环境变量会被 app() 清掉
    const quota = await server.inject({ method: 'POST', url: '/api/roam/v1/usage/quota', headers: headers('tok-admin'), payload: { monthlyTokens: 1000 } });
    assert.ok(quota.statusCode < 300, quota.body);
    const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('tok-alice'), payload: { title: '预警任务', projectId } });
    const taskId = task.json().data.taskId;

    // 先用掉 500：50%，不该提醒
    await server.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers('tok-alice'), payload: { taskId, inputTokens: 500, outputTokens: 0 } });
    let notes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers('tok-alice') });
    assert.equal(notes.json().data.items.filter((item: any) => item.kind === 'budget.warn').length, 0, '没到 80% 不该提醒');

    // 再用 350：85%，该提醒一次
    await server.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers('tok-alice'), payload: { taskId, inputTokens: 350, outputTokens: 0 } });
    // 预警诊断：先看记账时 projectId 有没有反查出来、配额是多少
    const usageNow = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/token-usage`, headers: headers('tok-admin') });
    const usageData = usageNow.json().data;
    assert.ok(usageData.budget.monthlyQuota > 0, `配额应当是 1000，实际 ${usageData.budget.monthlyQuota}`);
    assert.ok(usageData.budget.spentThisMonth >= 850, `本月已用应当 >=850，实际 ${usageData.budget.spentThisMonth}`);

    notes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers('tok-alice') });
    const warns = notes.json().data.items.filter((item: any) => item.kind === 'budget.warn');
    assert.equal(warns.length, 1, notes.body);
    assert.match(warns[0].title, /80%|85%|预算/);

    // 继续用：不该重复提醒（每项目每月一次）
    await server.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers('tok-alice'), payload: { taskId, inputTokens: 50, outputTokens: 0 } });
    notes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers('tok-alice') });
    assert.equal(notes.json().data.items.filter((item: any) => item.kind === 'budget.warn').length, 1, '同一个月的提醒只该有一条');
  }
});

test('预算预警：没有配额时什么都不发（别在没配额的项目上制造噪音）', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '无配额项目' } });
  const projectId = project.json().data.projectId;
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('tok-alice'), payload: { title: '无配额任务', projectId } });
  const taskId = task.json().data.taskId;

  await server.inject({ method: 'POST', url: '/api/roam/v1/usage/records', headers: headers('tok-alice'), payload: { taskId, inputTokens: 999999, outputTokens: 0 } });
  const notes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers('tok-alice') });
  assert.equal(notes.json().data.items.filter((item: any) => item.kind === 'budget.warn').length, 0, notes.body);
});
