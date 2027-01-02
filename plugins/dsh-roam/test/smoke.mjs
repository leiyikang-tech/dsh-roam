/**
 * dsh-roam 插件的行为测试（不依赖 DSH 运行时）
 * 用假 ctx 捕获工具注册，直接调用 execute，验证状态机、守卫与幂等。
 *   node plugins/dsh-roam/test/smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// 明确测仓库里的 bundle：内核默认会优先用"已安装的包"，那样本地与 CI 会测到两个版本
process.env.ROAM_PLUGIN_DIR = resolve(import.meta.dirname, '..');

const home = await mkdtemp(join(tmpdir(), 'dsh-roam-test-'));
process.env.DSH_HOME = home;
// 这条用例只测本地账本：宿主环境里的共享板配置必须清掉，否则工具会去打真控制面，
// 断言就变成在测远端（曾导致整套跑时这两条偶发失败）。
delete process.env.ROAM_API_URL;
delete process.env.ROAM_API_TOKEN;

const mod = await import('../index.js');

const registered = new Map();
const routes = new Map();
const hooks = new Map();
const ctx = {
  on: (event, handler) => hooks.set(event, handler),
  tools: { register: (definition) => registered.set(definition.name, definition) },
  inject: (services, callback) => {
    if (!services.includes('webServer')) return;
    callback({
      effect: (factory) => factory(),
      webServer: {
        register: (route) => {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
    });
  },
};
await mod.apply(ctx);

const call = (tool, args, sessionId = 'sess_test') =>
  registered.get(tool).execute(args, { agent: { session: { id: sessionId } } });

let failures = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`  ok   ${label}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${label}\n       ${error.message}`);
  }
};

console.log('注册与元数据');
check('注册十七个工具且 inject 声明 tools', () => {
  assert.deepEqual(
    [...registered.keys()].sort(),
    [
        'roam_a2a_delegate',
        'roam_artifact_show',
        'roam_diagnostics',
        'roam_project_add_files',
        'roam_project_brief',
        'roam_project_edit_memory',
        'roam_project_remember',
        'roam_task_bind',
        'roam_task_claim',
        'roam_task_create',
        'roam_task_current',
        'roam_task_discuss',
        'roam_task_list',
        'roam_task_thread',
        'roam_task_update',
        'roam_task_view',
        'roam_thread_note',
    ],
  );
  assert.deepEqual(mod.inject, ['tools']);
  assert.equal(mod.name, 'dsh-roam');
});
check('每个工具都有 output.schema 与 render（注册表硬性要求）', () => {
  for (const def of registered.values()) {
    assert.equal(typeof def.output.render, 'function');
    assert.equal(typeof def.output.schema, 'object');
    assert.equal(def.parameters.type, 'object');
    assert.equal(def.parameters.additionalProperties, false);
  }
});

console.log('创建与幂等');
const created = await call('roam_task_create', { title: '把 Session Sync 接到 Provider', goal: '事件可回放' });
check('创建返回 QUEUED / version 1 / taskId', () => {
  assert.equal(created.state, 'QUEUED');
  assert.equal(created.version, 1);
  assert.match(created.taskId, /^task_/);
});

const dup = await call('roam_task_create', { title: '另一个标题', clientKey: 'k-1' });
const dup2 = await call('roam_task_create', { title: '改了标题', clientKey: 'k-1' });
check('同 clientKey 重复创建返回同一任务', () => {
  assert.equal(dup.taskId, dup2.taskId, '必须命中幂等，不新建');
  assert.equal(dup2.title, '另一个标题', '返回既有记录，不覆盖标题');
});

check('空标题被拒绝', async () => {
  const res = await call('roam_task_create', { title: '   ' });
  assert.equal(res.code, 'invalid_input');
});
check('非法 dueAt 被拒绝', async () => {
  const res = await call('roam_task_create', { title: 'x', dueAt: '明天' });
  assert.equal(res.code, 'invalid_input');
});

console.log('状态机与守卫');
const id = created.taskId;
const step = (args) => call('roam_task_update', { taskId: id, ...args });

const running = await step({ action: 'start' });
check('QUEUED --start--> RUNNING，版本 +1', () => {
  assert.equal(running.state, 'RUNNING');
  assert.equal(running.version, 2);
});

const waitRejected = await step({ action: 'wait' });
check('wait 缺 waitingOn 被守卫拒绝（fail-closed）', () => {
  assert.equal(waitRejected.code, 'guard_rejected');
  assert.equal(waitRejected.guard, 'interactionPendingOrExternalDep');
  assert.equal(waitRejected.from, 'RUNNING');
});

const waiting = await step({ action: 'wait', waitingOn: '用户在手机上确认' });
check('wait 带 waitingOn 进入 WAITING 并记录等待对象', () => {
  assert.equal(waiting.state, 'WAITING');
  assert.equal(waiting.waitingOn, '用户在手机上确认');
});

const resumeRejected = await step({ action: 'resume' });
check('从 WAITING resume 缺 resolution 被拒绝', () => {
  assert.equal(resumeRejected.code, 'guard_rejected');
  assert.equal(resumeRejected.guard, 'decisionApprovedAndDelegationValid');
});

const resumed = await step({ action: 'resume', resolution: '用户批准，委托仍有效' });
check('resume 成功后清空 waitingOn', () => {
  assert.equal(resumed.state, 'RUNNING');
  assert.equal(resumed.waitingOn, undefined);
});

const pauseRejected = await step({ action: 'pause' });
check('pause 缺 safePoint 被拒绝', () => {
  assert.equal(pauseRejected.code, 'guard_rejected');
  assert.equal(pauseRejected.guard, 'safePointReached');
});

const paused = await step({ action: 'pause', safePoint: true });
check('pause 到 PAUSED 后 requeue 回 QUEUED', async () => {});
check('PAUSED --requeue--> QUEUED', () => {
  assert.equal(paused.state, 'PAUSED');
});

const requeued = await step({ action: 'requeue' });
check('requeue 回到 QUEUED', () => assert.equal(requeued.state, 'QUEUED'));

const conflict = await step({ action: 'start', expectedVersion: 1 });
check('expectedVersion 不匹配返回 version_conflict', () => {
  assert.equal(conflict.code, 'version_conflict');
});

await step({ action: 'start' });
const completed = await step({ action: 'complete', note: 'Provider 已接好' });
check('RUNNING --complete--> COMPLETED 并记录 note', () => {
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.lastNote, 'Provider 已接好');
});

const afterTerminal = await step({ action: 'cancel' });
check('终态拒绝任何动作', () => {
  assert.equal(afterTerminal.code, 'invalid_transition');
});

check('不存在的任务返回 not_found', async () => {
  const res = await call('roam_task_update', { taskId: 'task_nope', action: 'start' });
  assert.equal(res.code, 'not_found');
});

console.log('列表与持久化');
const listed = await call('roam_task_list', {});
check('列表返回全部任务与状态计数', () => {
  assert.equal(listed.total, 2, '创建了 2 条（1 条幂等命中不算）');
  assert.equal(listed.counts.COMPLETED, 1);
  assert.equal(listed.counts.QUEUED, 1);
});

const runningOnly = await call('roam_task_list', { state: 'RUNNING' });
check('按状态过滤生效', () => {
  assert.equal(runningOnly.items.length, 0);
  assert.equal(runningOnly.total, 0);
});

check('limit 越界被拒绝', async () => {
  const res = await call('roam_task_list', { limit: 999 });
  assert.equal(res.code, 'invalid_input');
});

const reloaded = await import('../index.js?reload=1');
const registered2 = new Map();
await reloaded.apply({ tools: { register: (d) => registered2.set(d.name, d) } });
const again = await registered2.get('roam_task_list').execute({}, {});
check('重新加载后账本仍在（文件持久化）', () => {
  assert.equal(again.total, 2);
});

console.log('会话绑定');
const unbound = await registered2.get('roam_task_current').execute({}, { agent: { session: { id: 'sess_other' } } });
check('未绑定的会话返回 not_bound', () => {
  assert.equal(unbound.code, 'not_bound');
});

const openTask = await call('roam_task_create', { title: '待绑定的任务' });
const bound = await call('roam_task_bind', { taskId: openTask.taskId });
check('绑定返回任务本身且状态不变', () => {
  assert.equal(bound.taskId, openTask.taskId);
  assert.equal(bound.state, 'QUEUED');
  assert.equal(bound.version, 1);
});

const current = await call('roam_task_current', {});
check('current 返回绑定任务、会话 id 与绑定时间', () => {
  assert.equal(current.taskId, openTask.taskId);
  assert.equal(current.sessionId, 'sess_test');
  assert.equal(typeof current.boundAt, 'string');
  assert.equal(current.state, 'QUEUED');
});

const currentOther = await registered2
  .get('roam_task_current')
  .execute({}, { agent: { session: { id: 'sess_other2' } } });
check('绑定是按会话隔离的', () => {
  assert.equal(currentOther.code, 'not_bound');
});

const viewed = await call('roam_task_view', { taskId: openTask.taskId });
check('view 能单独读取任务', () => {
  assert.equal(viewed.taskId, openTask.taskId);
  assert.equal(viewed.title, '待绑定的任务');
});

check('绑定不存在的任务返回 not_found', async () => {
  const res = await call('roam_task_bind', { taskId: 'task_missing' });
  assert.equal(res.code, 'not_found');
});

check('view 空 id 返回 invalid_input', async () => {
  const res = await call('roam_task_view', { taskId: '   ' });
  assert.equal(res.code, 'invalid_input');
});

// ---------------------------------------------------------------- HTTP 面

console.log('HTTP 面（模式 L：DSH 自己提供只读接口）');

function fakeRes() {
  const chunks = [];
  return {
    status: 0,
    headers: {},
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
      return this;
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(String(chunk));
      this.body = chunks.join('');
    },
    get json() {
      return JSON.parse(this.body);
    },
  };
}

async function request(method, url) {
  const res = fakeRes();
  await routes.get('/api/roam/v1/')({ method, url }, res);
  return res;
}

check('注册了 prefix 路由 /api/roam/v1/', () => {
  assert.ok(routes.has('/api/roam/v1/'), '路由未注册');
});

const health = await request('GET', '/api/roam/v1/healthz');
check('GET healthz 返回 200 与传输标识', () => {
  assert.equal(health.status, 200);
  assert.equal(health.json.status, 'ok');
  assert.equal(health.json.transport, 'dsh-webServer');
  assert.match(health.headers['content-type'], /application\/json/);
});

const listHttp = await request('GET', '/api/roam/v1/tasks');
check('GET tasks 返回 data/meta 包络', () => {
  assert.equal(listHttp.status, 200);
  assert.ok(Array.isArray(listHttp.json.data.items));
  assert.equal(listHttp.json.data.total, 3);
  assert.deepEqual(Object.keys(listHttp.json.meta).sort(), ['requestId', 'schemaVersion', 'serverTime', 'traceId']);
  assert.match(listHttp.json.meta.requestId, /^req_/);
});

const filteredHttp = await request('GET', '/api/roam/v1/tasks?state=QUEUED');
check('GET tasks 支持 state 过滤', () => {
  assert.equal(filteredHttp.status, 200);
  assert.ok(filteredHttp.json.data.items.every((t) => t.state === 'QUEUED'));
});

const badLimit = await request('GET', '/api/roam/v1/tasks?limit=999');
check('非法 limit 返回 400 错误包络', () => {
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.json.error.code, 'invalid_input');
});

const oneHttp = await request('GET', `/api/roam/v1/tasks/${openTask.taskId}`);
check('GET tasks/:id 返回单个任务', () => {
  assert.equal(oneHttp.status, 200);
  assert.equal(oneHttp.json.data.taskId, openTask.taskId);
});

const missingHttp = await request('GET', '/api/roam/v1/tasks/task_nope');
check('未知任务返回 404 RESOURCE_NOT_FOUND', () => {
  assert.equal(missingHttp.status, 404);
  assert.equal(missingHttp.json.error.code, 'RESOURCE_NOT_FOUND');
  assert.equal(missingHttp.json.error.retryable, false);
});

const unknownRoute = await request('GET', '/api/roam/v1/nope');
check('未知子路由返回 404', () => {
  assert.equal(unknownRoute.status, 404);
});

const writeAttempt = await request('POST', '/api/roam/v1/tasks');
check('写方法一律 405（只读面）', () => {
  assert.equal(writeAttempt.status, 405);
  assert.equal(writeAttempt.headers.allow, 'GET, HEAD');
});

const headRequest = await request('HEAD', '/api/roam/v1/tasks');
check('HEAD 返回头部但不带响应体', () => {
  assert.equal(headRequest.status, 200);
  assert.equal(headRequest.body, '');
  assert.ok(Number(headRequest.headers['content-length']) > 0);
});

console.log('诊断工具');
const diag = await call('roam_diagnostics', {});
check('roam_diagnostics 返回 http 状态与账本汇总', () => {
  assert.equal(typeof diag.pid, 'number');
  assert.ok(diag.http, 'http 字段缺失');
  assert.equal(typeof diag.ledger.tasks, 'number');
  assert.equal(diag.ledger.bindings, 1);
  assert.equal(diag.ledger.tasks, 3);
});

console.log('工具守卫（tools/pre-execute）');
const guard = hooks.get('tools/pre-execute');
check('守卫已注册', () => {
  assert.equal(typeof guard, 'function');
});

let nextCalls = 0;
const next = async () => {
  nextCalls += 1;
  return { kind: 'allow' };
};

const guardTask = await call('roam_task_create', { title: '等审批的任务', goal: 'x' });
await call('roam_task_bind', { taskId: guardTask.taskId });
await call('roam_task_update', { taskId: guardTask.taskId, action: 'start', note: '开工' });
await call('roam_task_update', { taskId: guardTask.taskId, action: 'wait', waitingOn: '等安全评审' });

const denied = await guard({ name: 'pwsh', agent: { session: { id: 'sess_test' } } }, next);
check('WAITING 时副作用工具被拒，并说明在等什么', () => {
  assert.equal(denied.kind, 'deny');
  assert.ok(denied.reason.includes('等安全评审'));
});

const readOnly = await guard({ name: 'roam_task_view', agent: { session: { id: 'sess_test' } } }, next);
check('只读工具放行', () => {
  assert.equal(readOnly.kind, 'allow');
  assert.equal(nextCalls, 1);
});

const otherSession = await guard({ name: 'write', agent: { sessionId: 'session-other' } }, next);
check('未绑定任务的会话放行', () => {
  assert.equal(otherSession.kind, 'allow');
  assert.equal(nextCalls, 2);
});

const anonymous = await guard({ name: 'write' }, next);
check('无会话信息时放行（不误伤）', () => {
  assert.equal(anonymous.kind, 'allow');
  assert.equal(nextCalls, 3);
});

await call('roam_task_update', { taskId: guardTask.taskId, action: 'resume', resolution: '评审通过' });
const afterResume = await guard({ name: 'write', agent: { session: { id: 'sess_test' } } }, next);
check('恢复后放行', () => {
  assert.equal(afterResume.kind, 'allow');
  assert.equal(nextCalls, 4);
});

await rm(home, { recursive: true, force: true });
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
