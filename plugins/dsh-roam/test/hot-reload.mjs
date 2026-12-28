/**
 * 热升级测试：不重启、不重新 apply(ctx)，只换实现文件，2 秒内新代码生效，
 * 且**注册表只动一次**（工具、守卫钩子、HTTP 路由都不会重复注册）。
 *
 *   node plugins/dsh-roam/test/hot-reload.mjs
 *
 * 用桩实现验证引导层语义；真实业务逻辑由 smoke.mjs / host-load.mjs 覆盖。
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'roam-impl-'));
// 账本落在 $DSH_HOME/roam-ledger：不隔离就会写进真实的 ~/.dsh，
// 并行跑时几个测试还会互相覆盖（2026-12-28 的偶发失败来源）。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-impl-home-'));
const implDir = join(dir, 'impl');
await mkdir(implDir, { recursive: true });

const implSource = (version, marker) => `export const IMPL_VERSION = '${version}';
export function apply(ctx) {
  ctx.tools.register({
    name: 'roam_probe',
    description: 'probe',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true } },
    async run() { return { marker: ${JSON.stringify(marker)}, version: '${version}' }; },
  });
  ctx.on('tools/pre-execute', async (exec, next) => next());
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: '/probe',
      handler: (req, res) => { res.end(${JSON.stringify(marker)}); },
    }), 'probe.route()');
  });
  return () => {};
}
`;

await writeFile(join(implDir, 'v1.js'), implSource('0.0.1', 'A'), 'utf8');
process.env.ROAM_IMPL_DIR = implDir;

// 记录注册次数：用来证明热升级不重新注册
const registrations = { tools: 0, hooks: 0, routes: 0 };
const tools = new Map();
const hooks = new Map();
const routes = new Map();

const ctx = {
  tools: {
    register(tool) {
      registrations.tools += 1;
      tools.set(tool.name, tool);
      return () => tools.delete(tool.name);
    },
  },
  on(event, handler) {
    registrations.hooks += 1;
    hooks.set(event, handler);
    return () => hooks.delete(event);
  },
  inject(services, callback) {
    callback({
      effect: (factory) => factory(),
      webServer: {
        host: '127.0.0.1',
        port: 0,
        register(route) {
          registrations.routes += 1;
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
    });
  },
  effect: (fn) => fn(),
  logger: { info() {}, warn() {}, error() {} },
};

const bootstrap = await import(pathToFileURL(join(import.meta.dirname, '..', 'index.js')).href + '?hot=1');
// 微内核不导出 info；热内核把信息挂在 globalThis 上
const info = () => globalThis.__dshRoamStub?.info?.() ?? {};
const implVersion = () => info().impl?.implVersion;

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ✔ ${label}`);
  else {
    failures += 1;
    console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const callTool = async () => (await tools.get('roam_probe')?.execute({}))?.marker;
const callRoute = async () => {
  let body = '';
  const res = { end: (value) => { body = String(value); }, writeHead() {} };
  await routes.get('/probe')?.({}, res);
  return body;
};

await bootstrap.apply(ctx);
check('首次挂载后工具可用', (await callTool()) === 'A');
check('首次挂载后路由可用', (await callRoute()) === 'A');
check('注册次数：工具 1 / 钩子 1 / 路由 1', registrations.tools === 1 && registrations.hooks === 1 && registrations.routes === 1, JSON.stringify(registrations));
check('诊断能看到实现版本 0.0.1', implVersion() === '0.0.1', JSON.stringify(info()));

// 加新实现：不重新 apply，不重启
await writeFile(join(implDir, 'v2.js'), implSource('0.0.2', 'B'), 'utf8');
const deadline = Date.now() + 6000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 250));
  if ((await callTool()) === 'B') break;
}

check('2 秒内工具行为切到 v2（无需重启）', (await callTool()) === 'B', `marker=${await callTool()}`);
check('2 秒内 HTTP 路由行为也切到 v2', (await callRoute()) === 'B', `body=${await callRoute()}`);
check('注册次数没变（工具 1 / 钩子 1 / 路由 1）', registrations.tools === 1 && registrations.hooks === 1 && registrations.routes === 1, JSON.stringify(registrations));
check('诊断里的实现版本变成 0.0.2', implVersion() === '0.0.2', JSON.stringify(info()));

// 写坏一个实现：不能把插件弄死
await writeFile(join(implDir, 'v3.js'), 'export function apply() { throw new Error("坏实现"); }\n', 'utf8');
await new Promise((r) => setTimeout(r, 2500));
check('坏实现被拒绝，旧实现继续可用', (await callTool()) === 'B' && (await callRoute()) === 'B');

// current.json 钉住 v1
await writeFile(join(implDir, 'current.json'), JSON.stringify({ file: 'v1.js' }), 'utf8');
await globalThis.__dshRoamStub.reload();
check('current.json 可钉住指定实现', (await callTool()) === 'A' && (await callRoute()) === 'A');
check('钉版本也不额外注册', registrations.tools === 1 && registrations.routes === 1, JSON.stringify(registrations));

await rm(dir, { recursive: true, force: true });
delete process.env.ROAM_IMPL_DIR;

console.log(failures === 0 ? '\n热升级测试通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
