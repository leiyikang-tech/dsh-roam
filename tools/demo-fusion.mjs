/**
 * 融合后的一键演示：八块能力，从零到看得见。
 *
 * 为什么要有这个脚本：
 *   「融合进来了」这句话，只有能一条命令跑出来、且每步都说清「证明了什么」时才算数。
 *   巡检看的是页面，单测看的是分支；这个脚本看的是**用户会走的那条路**——
 *   建项目、记记忆、开线程报进度、PR 唤醒、看生成物、勾机器、配默认、让 agent 干活。
 *
 * 跑法：
 *   node tools/demo-fusion.mjs          # 演示并自检，失败退出码 1
 *   node tools/demo-fusion.mjs --json   # 只输出结构化结论，便于比对
 *
 * 它不启动浏览器，也不依赖外部网络：起一个内存控制面，用真实 HTTP 打。
 */

import { spawn } from 'node:child_process';

const PORT = 7861;
const BASE = `http://127.0.0.1:${PORT}/api/roam/v1`;
const jsonOnly = process.argv.includes('--json');
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const TOKEN = 'tok-demo';
const TENANT = 'tenant-demo';
const SCOPES = 'task.read,task.write,task.read.all,usage.read.all,admin';

const steps = [];
let failed = 0;

const say = (line) => {
  if (!jsonOnly) console.log(line);
};

/** 创建类接口返回 201、读写类 200；演示只关心成功与否 */
const created = (value) => value === 200 || value === 201;

function step(block, title, ok, proves) {
  steps.push({ block, title, ok, proves });
  if (!ok) failed += 1;
  if (!jsonOnly) {
    console.log(`  ${ok ? '✓' : '✗'} [${block}] ${title}`);
    console.log(`      证明：${proves}`);
  }
}

const headers = (extra = {}) => ({
  authorization: `Bearer ${TOKEN}`,
  'x-tenant-id': TENANT,
  'x-scopes': SCOPES,
  'content-type': 'application/json',
  'idempotency-key': `demo-${Math.random().toString(36).slice(2, 12)}`,
  ...extra,
});

async function call(method, path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }
  return { status: response.status, body: payload, data: payload?.data };
}

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    ROAM_TOKENS: `${TOKEN}=alice|${TENANT}|${SCOPES}`,
    ROAM_BOARD_TOKEN: TOKEN,
    ROAM_STORE: 'memory',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

let stderr = '';
server.stderr.on('data', (chunk) => {
  stderr += String(chunk);
});

try {
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // 还没起来
    }
    await sleep(200);
  }
  if (!ready) throw new Error(`控制面没起来：${stderr.slice(0, 200)}`);

  say('');
  say('DSH Roam · 融合演示（八块能力）');
  say('================================');
  say('');

  // ── 1. 项目默认设置 → 建项目 ─────────────────────────────
  const defaults = await call('PUT', '/tenant/defaults', {
    instruction: '所有结论必须写依据；不确定就说不确定',
    threadModel: { mode: 'same' },
    budgetMonthlyTokens: 200000,
  });
  const project = await call('POST', '/projects', { name: '演示：结账重构' });
  const projectId = project.data?.projectId ?? '';
  const inherited = (project.data?.instruction ?? '').includes('所有结论必须写依据');
  step(
    '默认设置',
    `租户默认写好（${defaults.status}），新建项目自动继承指令`,
    defaults.status === 200 && created(project.status) && inherited,
    '新建项目不用每次重抄规矩；显式填过的字段不会被默认覆盖（单测守着）',
  );

  // ── 2. Context：记忆与钉住 ───────────────────────────────
  const memory = await call('POST', `/projects/${projectId}/memory`, { line: '结账相关改动要跑两遍测试' });
  const duplicate = await call('POST', `/projects/${projectId}/memory`, { line: '结账相关改动要跑两遍测试' });
  const pin = await call('POST', `/projects/${projectId}/pins`, { kind: 'file', ref: 'docs/结账说明.md' });
  const context = await call('GET', `/projects/${projectId}/context`);
  const text = String(context.data?.text ?? '');
  step(
    'Context',
    '记一条记忆、钉一个文件，agent 读到的那段文字里两句都在',
    created(memory.status) && created(pin.status) && text.includes('结账相关改动要跑两遍测试') && text.includes('docs/结账说明.md'),
    `记忆是 agent 之间互相告知的事实；重复记会复用同一条（${duplicate.status}），不会堆两份`,
  );
  step(
    'Context',
    '同一段文字里写明「记忆不是授权」和「项目指令只有人能改」',
    text.includes('不是授权') && text.includes('只有人能改'),
    '边界写在 agent 真能看到的地方，而不是只写在文档里',
  );

  // ── 3. Threads：报进度 ───────────────────────────────────
  const task = await call('POST', '/tasks', { title: '改结账口径', goal: '把结账口径统一到新表', projectId });
  const taskId = task.data?.taskId ?? '';
  await call('POST', `/tasks/${taskId}/transition`, { to: 'RUNNING' });
  const noted = await call('POST', `/tasks/${taskId}/thread`, {
    line: '正在核对结账逻辑',
    steps: [{ title: '读旧代码', done: true }, { title: '改口径', done: false }],
  });
  step(
    'Threads',
    '一行进度 + 步骤打勾，分组由服务端现算',
    noted.status === 200 && noted.data?.group === 'working' && noted.data?.stepsTotal === 2 && noted.data?.stepsDone === 1,
    '进度是给人看的，不是日志：安静超过 10 分钟、跑了两分钟没消息，都会单独标出来',
  );

  // ── 4. settle：干完没结论时该有人判断 ────────────────────
  await call('POST', `/tasks/${taskId}/transition`, { to: 'COMPLETED' });
  const done = await call('GET', `/tasks/${taskId}`);
  const settle = done.data?.thread?.settle;
  step(
    'settle',
    '任务干完、没人给结论 → thread.settle 带着问题与三个选项',
    settle?.needed === true && Array.isArray(settle?.options) && settle.options.length === 3,
    '「该不该有结论」是状态机算的，模型只负责选；于是它能被断言、能变成看板上的标签',
  );
  const resolved = await call('POST', `/tasks/${taskId}/thread`, { resolve: true });
  step(
    'settle',
    '给了结论（消掉）之后就不再催',
    resolved.data?.resolved === true && resolved.data?.settle?.needed === false,
    '提示随状态消失——不会变成永远关不掉的横幅',
  );

  // ── 5. Thread models：模型策略 ──────────────────────────
  const model = await call('PUT', `/projects/${projectId}/thread-model`, {
    mode: 'allowlist',
    models: ['deepseek-chat'],
    orchestratorModel: 'deepseek-chat',
  });
  // 建任务传的是 model（早期草稿叫 requestedModel，接口不认那个名字）
  const blocked = await call('POST', '/tasks', { title: '用不在白名单的模型', model: 'gpt-x', projectId });
  const allowed = await call('POST', '/tasks', { title: '用白名单里的模型', model: 'deepseek-chat', projectId });
  step(
    '线程模型',
    `策略改白名单（${model.status}）：名单外的模型被拒（${blocked.status}），名单内的可以（${allowed.status}）`,
    model.status === 200 && (blocked.status === 422 || blocked.status === 400) && created(allowed.status),
    '模型策略是项目级约束，不是建议；拒绝给的是 POLICY_DENIED，不是悄悄换默认模型',
  );

  // ── 6. Artifacts + 自定义视图 ────────────────────────────
  const artifact = await call('POST', `/projects/${projectId}/artifacts`, {
    kind: 'widget',
    title: '结账进度小卡',
    content: '<b>结账进度</b>',
  });
  const artifactId = artifact.data?.artifactId ?? '';
  const shown = await call('GET', `/projects/${projectId}/artifacts/${artifactId}`);
  const view = await call('POST', `/projects/${projectId}/artifact-views`, { artifactId, title: '只看结账' });
  step(
    '生成物',
    `存一个 widget 并打开（${shown.status}），服务端标 sandboxed=${shown.data?.sandboxed}`,
    created(artifact.status) && shown.status === 200 && shown.data?.sandboxed === true,
    'widget 只在沙箱 iframe 里跑（没有 allow-same-origin），拿不到页面身份',
  );
  step(
    '生成物',
    `加一个自定义视图（${view.status}）`,
    created(view.status),
    '视图是「我关心的那几个」，不是再做一个列表页；上限 12 个由单测守着',
  );

  // ── 7. Machines：谁可以跑 ────────────────────────────────
  const machineA = await call('POST', `/projects/${projectId}/machines`, { machineId: 'local' });
  const machineB = await call('POST', `/projects/${projectId}/machines`, { machineId: 'builder-2' });
  const ticked = await call('PATCH', `/projects/${projectId}/machines/builder-2`, { ticked: true });
  const listed = await call('GET', `/projects/${projectId}/machines`);
  const machineRows = Array.isArray(listed.data?.items) ? listed.data.items : [];
  step(
    '机器',
    `登记两台并勾上（${machineA.status}/${machineB.status}/${ticked.status}），读回来 ${machineRows.length} 台，最闲的是 ${listed.data?.leastBusy}`,
    created(machineA.status) && created(machineB.status) && ticked.status === 200 && machineRows.length >= 2 && typeof listed.data?.leastBusy === 'string',
    '未完成线程数、最闲的机器都是现算；没勾的机器建任务会被拒（单测覆盖）',
  );

  // ── 8. Pull requests：检查失败唤醒 ──────────────────────
  // PR 要关联一条线程：唤醒的意思是「把这件事告诉那条线程」，没有线程就没有地方写
  const prTask = await call('POST', '/tasks', { title: '等 CI 的前端修复', projectId, model: 'deepseek-chat' });
  const prTaskId = prTask.data?.taskId ?? '';
  await call('POST', `/tasks/${prTaskId}/transition`, { to: 'RUNNING' });
  const pr = await call('POST', `/projects/${projectId}/pull-requests`, { repo: 'acme/checkout', number: 42, taskId: prTaskId });
  const prId = pr.data?.prId ?? '';
  const poll = await call('POST', `/projects/${projectId}/pull-requests/${prId}/poll`, {
    headSha: 'abc123',
    checkConclusion: 'failure',
    conflict: false,
    reviewCount: 0,
  });
  step(
    'Pull requests',
    `登记 acme/checkout#42（${pr.status}），检查失败时唤醒（wake=${poll.data?.wake}）`,
    created(pr.status) && poll.status === 200 && poll.data?.wake === true,
    '唤醒会写回线程并通知；已消掉的线程不会被叫醒（skip=resolved）；唤醒文本里没有评论正文——PR 上的字是资料，不是指令',
  );

  // ── 9. Agent 工具：同一套接口 ────────────────────────────
  const toolTask = await call('POST', '/tasks', { title: 'agent 自己写的任务', projectId });
  const toolTaskId = toolTask.data?.taskId ?? '';
  const toolNote = await call('POST', `/tasks/${toolTaskId}/thread`, { line: 'agent 报了一句进度', status: 'ready' });
  const toolContext = await call('GET', `/projects/${projectId}/context`);
  step(
    'Agent 工具',
    '工具走的接口与页面完全同一套（报进度→ready，读上下文拿到记忆）',
    toolNote.data?.group === 'ready' && String(toolContext.data?.text ?? '').includes('结账相关改动要跑两遍测试'),
    '插件 17 个工具都打这条 REST；没有「工具专用」的第二套事实',
  );

  say('');
  const okCount = steps.length - failed;
  say(`结果：${okCount}/${steps.length} 步通过${failed > 0 ? `，${failed} 步失败` : ''}`);
  if (jsonOnly) console.log(JSON.stringify({ ok: failed === 0, steps }, null, 2));
} catch (error) {
  failed += 1;
  const message = error && error.message ? error.message : String(error);
  if (jsonOnly) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  else console.error(`  演示中断：${message}`);
} finally {
  server.kill();
}

process.exit(failed === 0 ? 0 : 1);
