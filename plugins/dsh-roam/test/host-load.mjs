#!/usr/bin/env node
/**
 * 宿主加载测试：不启动 DSH，也能证明插件 bundle 装得上、守卫生效。
 *
 * 做法：用假的 cordis ctx 调 apply(ctx)，检查
 *   1) 17 个工具都注册了；
 *   2) tools/pre-execute 钩子注册了；
 *   3) 绑定任务 WAITING 时，write 被 deny，read 放行；
 *   4) 任务恢复 RUNNING 后，write 放行。
 *
 * 用法：
 *   node plugins/dsh-roam/test/host-load.mjs            # 测仓库里的 bundle
 *   node plugins/dsh-roam/test/host-load.mjs <bundle>   # 测已安装的 bundle
 */
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// 明确测仓库里的 bundle：内核默认会优先用"已安装的包"，那样本地与 CI 会测到两个版本
process.env.ROAM_PLUGIN_DIR = resolve(import.meta.dirname, '..');

const bundleArg = process.argv[2];
const bundlePath = bundleArg
  ? resolve(bundleArg)
  : resolve(import.meta.dirname, '..', 'index.js');

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) {
    console.log(`  ✔ ${label}`);
  } else {
    failures += 1;
    console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const home = await mkdtemp(join(tmpdir(), 'roam-host-'));
process.env.DSH_HOME = home;
const ledgerDir = join(home, 'roam-ledger');
await mkdir(ledgerDir, { recursive: true });

const sessionId = 'session-host-load-test';
const ledger = {
  schemaVersion: 1,
  tasks: {
    task_probe: {
      taskId: 'task_probe',
      title: '守卫探针',
      goal: '证明 WAITING 时拦截写操作',
      priority: 'high',
      state: 'WAITING',
      waitingOn: '等人回答',
      version: 3,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
      history: [],
    },
  },
  clientKeys: {},
  bindings: { [sessionId]: { taskId: 'task_probe', boundAt: '2026-12-27T00:00:00.000Z' } },
};
await writeFile(join(ledgerDir, 'tasks.json'), JSON.stringify(ledger, null, 2), 'utf8');

console.log(`bundle: ${bundlePath}`);
const mod = await import(pathToFileURL(bundlePath).href);

const tools = [];
const hooks = new Map();
const ctx = {
  tools: {
    register(tool) {
      tools.push(tool);
      return tool;
    },
  },
  on(event, handler) {
    hooks.set(event, handler);
  },
  inject() {},
  slots: { inject() {} },
  logger: { info() {}, warn() {}, error() {} },
};

check('bundle 导出 apply()', typeof mod.apply === 'function');
await mod.apply(ctx);

check('注册了 17 个工具', tools.length === 17, `实际 ${tools.length}: ${tools.map((t) => t.name).join(',')}`);
for (const name of [
  'roam_task_create',
  'roam_task_list',
  'roam_task_view',
  'roam_task_update',
  'roam_task_bind',
  'roam_task_current',
  'roam_a2a_delegate',
  'roam_diagnostics',
]) {
  check(`工具 ${name}`, tools.some((tool) => (tool.name ?? tool?.definition?.name) === name));
}

check('注册了 tools/pre-execute 钩子', hooks.has('tools/pre-execute'));
const guard = hooks.get('tools/pre-execute');
if (typeof guard === 'function') {
  const exec = (name) => ({ name, arguments: {}, agent: { session: { id: sessionId } } });
  let nextCalled = 0;
  const next = async () => {
    nextCalled += 1;
    return { kind: 'allow' };
  };

  const denied = await guard(exec('write'), next);
  check('WAITING 时 write 被 deny', denied?.kind === 'deny', JSON.stringify(denied));
  check('deny 理由提到 WAITING', /WAITING/.test(denied?.reason ?? ''));

  const bashDenied = await guard(exec('pwsh'), next);
  check('WAITING 时 pwsh 被 deny', bashDenied?.kind === 'deny');

  const readAllowed = await guard(exec('read'), next);
  check('WAITING 时 read 放行（无副作用）', readAllowed?.kind !== 'deny' && nextCalled === 1);

  // 恢复 RUNNING 后放行
  const path = join(ledgerDir, 'tasks.json');
  const current = JSON.parse(await readFile(path, 'utf8'));
  current.tasks.task_probe.state = 'RUNNING';
  await writeFile(path, JSON.stringify(current, null, 2), 'utf8');
  const afterResume = await guard(exec('write'), next);
  check('RUNNING 后 write 放行', afterResume?.kind !== 'deny' && nextCalled === 2);
}

// A2A 委派：起一个假对端，验证请求与返回
{
  const { createServer } = await import('node:http');
  const calls = [];
  const peer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      calls.push({ method: payload.method, params: payload.params, headers: req.headers });
      if (payload.method === 'SendMessage') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { id: 'peer_task_9', status: { state: 'TASK_STATE_SUBMITTED' } } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32601, message: 'nope' } }));
    });
  });
  await new Promise((done) => peer.listen(0, '127.0.0.1', done));
  const port = peer.address().port;
  const delegate = tools.find((t) => t.name === 'roam_a2a_delegate');

  const ok = await delegate.execute({ endpoint: `http://127.0.0.1:${port}/a2a`, text: '帮我把构建跑一遍' }, {});
  check('roam_a2a_delegate 能派发并拿到对端任务号', ok?.peerTaskId === 'peer_task_9' && ok?.state === 'TASK_STATE_SUBMITTED', JSON.stringify(ok));
  check('派发请求带 a2a-version 与 SendMessage', calls[0]?.method === 'SendMessage' && calls[0]?.headers['a2a-version'] === '1.0');
  check('委派文本进 parts', calls[0]?.params?.message?.parts?.[0]?.text === '帮我把构建跑一遍');

  const bad = await delegate.execute({ endpoint: 'http://127.0.0.1:1/a2a', text: 'x', timeoutSeconds: 2 }, {});
  check('对端不可达返回 upstream_unavailable', bad?.code === 'upstream_unavailable', JSON.stringify(bad));

  const missing = await delegate.execute({ endpoint: '', text: '' }, {});
  check('缺参数返回 invalid_input', missing?.code === 'invalid_input', JSON.stringify(missing));

  await new Promise((done) => peer.close(done));
}

// 只读面板路由：/roam/tasks 必须注册，且能返回任务数组
{
  const routes = new Map();
  const routeCtx = {
    tools: { register: () => {} },
    on: () => {},
    inject: (services, callback) => {
      if (!services.includes('webServer')) return;
      callback({
        effect: (factory) => factory(),
        webServer: {
          register: (route) => {
            routes.set(route.path, route.handler);
            return () => {};
          },
        },
      });
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  const fresh = await import(pathToFileURL(bundlePath).href + '?panel=1');
  await fresh.apply(routeCtx);
  check('/roam/tasks 路由已注册', routes.has('/roam/tasks'));

  const handler = routes.get('/roam/tasks');
  if (typeof handler === 'function') {
    const chunks = [];
    const fakeRes = {
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        if (body) chunks.push(String(body));
      },
    };
    await handler({ method: 'GET', url: '/roam/tasks', headers: {} }, fakeRes);
    const payload = JSON.parse(chunks.join('') || '{}');
    check('/roam/tasks 返回任务数组', Array.isArray(payload?.data?.items), JSON.stringify(payload).slice(0, 120));
  }
}

// 诊断文件应记录 guard 状态
const diagPath = join(home, 'roam-ledger', 'diagnostics.json');
try {
  const diag = JSON.parse(await readFile(diagPath, 'utf8'));
  check('diagnostics 记录 guard 状态', Boolean(diag.guard?.status), JSON.stringify(diag.guard ?? null));
} catch (error) {
  check('diagnostics 记录 guard 状态', false, String(error.message));
}

// 宿主契约探测：适配矩阵的守门人（在热内核里，不在 index.js——探测不该逼人重启）
{
  const kernel = await import(pathToFileURL(join(dirname(bundlePath), 'kernel', 'k1.js')).href);
  const { assertHostContract, SUPPORTED_DSH } = kernel;

  check('声明了适配的 DSH 版本范围', typeof SUPPORTED_DSH === 'string' && SUPPORTED_DSH.length > 0, SUPPORTED_DSH);

  // 连工具都注册不了的宿主：必须当场报错，而不是装成功之后一片哑
  let threw = null;
  try {
    assertHostContract({});
  } catch (error) {
    threw = error;
  }
  check('缺少 ctx.tools.register 时拒绝挂载', threw instanceof Error && /tools\.register/.test(threw.message), String(threw?.message));

  // 能力不全但能挂：降级而不是拒绝（没有 webServer 的 CLI 宿主也应当能用工具）
  const degraded = assertHostContract({ tools: { register() {} } });
  check('缺 inject/on/plugin 时返回降级清单', Array.isArray(degraded) && degraded.length === 3, JSON.stringify(degraded));

  const full = assertHostContract({
    tools: { register() {} },
    inject() {},
    on() {},
    plugin() {},
  });
  check('能力齐备时无降级', Array.isArray(full) && full.length === 0, JSON.stringify(full));
}

console.log(failures === 0 ? '\n宿主加载测试通过' : `\n宿主加载测试失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
