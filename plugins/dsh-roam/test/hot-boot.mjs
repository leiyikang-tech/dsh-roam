/**
 * 引导层热重载测试：连"加工具/加路由/改注册逻辑"这类改动，也不重启宿主。
 *
 *   node plugins/dsh-roam/test/hot-boot.mjs
 *
 * 机制：stub（index.js）用 ctx.plugin() 把引导层当子插件挂上；文件变了就
 * dispose 旧子插件（宿主框架回收它注册的工具/钩子/路由），再挂新的。
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'roam-boot-'));
// 同 hot-reload：账本按 $DSH_HOME 解析，必须隔离到临时目录
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-boot-home-'));
const bootDir = join(dir, 'boot');
await mkdir(bootDir, { recursive: true });

const bootSource = (marker, toolName = 'roam_probe', description = 'probe') => `export const BOOTSTRAP_VERSION = 'test-${marker}';
export function apply(ctx) {
  ctx.tools.register({
    name: '${toolName}',
    description: '${description}',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true } },
    async run() { return { marker: '${marker}' }; },
  });
  return () => {};
}
`;

await writeFile(join(bootDir, 'v1.js'), bootSource('A'), 'utf8');
process.env.ROAM_BOOT_DIR = bootDir;

// 假 ctx：带 plugin()，按子插件粒度回收注册（模拟 Cordis fiber）
const tools = new Map();
const ctx = {
  tools: {
    register(tool) {
      tools.set(tool.name, tool);
      return () => tools.delete(tool.name);
    },
  },
  on: () => () => {},
  inject: () => {},
  effect: (fn) => fn(),
  logger: { info() {}, warn() {}, error() {} },
  plugin(mod) {
    const before = new Set(tools.keys());
    let disposed = false;
    try {
      const result = mod.apply(this);
      if (result && typeof result.then === 'function') {
        result.catch((error) => console.warn('子插件异步失败', error.message));
      }
    } catch (error) {
      // 同步抛错要冒泡给 stub，让它回滚
      for (const name of [...tools.keys()]) if (!before.has(name)) tools.delete(name);
      throw error;
    }
    return {
      async dispose() {
        if (disposed) return;
        disposed = true;
        for (const name of [...tools.keys()]) if (!before.has(name)) tools.delete(name);
      },
    };
  },
};

const stub = await import(pathToFileURL(join(import.meta.dirname, '..', 'index.js')).href + '?boot=1');

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ✔ ${label}`);
  else {
    failures += 1;
    console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

// 桩实现直接给 run（没经过 tool() 包装），真实实现给 execute；两个都认
const invoke = async (name) => {
  const tool = tools.get(name);
  const fn = tool?.execute ?? tool?.run;
  if (typeof fn !== 'function') return undefined;
  const result = await fn({});
  return result?.marker;
};
const call = () => invoke('roam_probe');
const callByName = (name) => invoke(name);

await stub.apply(ctx);
// 子插件是异步挂载的，等它注册完
for (let i = 0; i < 20 && !tools.has('roam_probe'); i += 1) {
  await new Promise((r) => setTimeout(r, 100));
}
check('引导层挂上后工具可用', (await call()) === 'A');
// 微内核不再导出 info；热内核把信息挂在 globalThis 上
const info = globalThis.__dshRoamStub?.info?.() ?? {};
check('热内核报告 hotBoot=true', info.hotBoot === true, JSON.stringify(info));
check('热内核自己也是可换的一层', typeof info.kernel === 'string', JSON.stringify(info));

// 换引导层：逻辑变了
await writeFile(join(bootDir, 'v2.js'), bootSource('B'), 'utf8');
const deadline = Date.now() + 6000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 250));
  if ((await call()) === 'B') break;
}
check('2 秒内切到新的引导层（未重启）', (await call()) === 'B', `marker=${await call()}`);
check('旧引导层注册被回收，没有重复工具', tools.size === 1, `工具数=${tools.size}`);

// 换引导层：连工具名都变（这就是"改注册面"，原本必须重启）
await writeFile(join(bootDir, 'v3.js'), bootSource('C', 'roam_probe_v2'), 'utf8');
const deadline2 = Date.now() + 6000;
while (Date.now() < deadline2) {
  await new Promise((r) => setTimeout(r, 250));
  if (tools.has('roam_probe_v2')) break;
}
check('新增工具名也能生效（注册面可变）', (await callByName('roam_probe_v2')) === 'C', `工具=${[...tools.keys()].join(',')}`);
check('旧工具名已被回收', !tools.has('roam_probe'));

// 只改描述/schema（不换工具名）：这一条是"要不要因为改 schema 重启宿主"的证据。
// 引导层作为子插件被卸载再挂载，新 schema 会随新注册一起生效——不需要重启。
await writeFile(join(bootDir, 'v4.js'), bootSource('D', 'roam_probe_v2', 'probe-v2-renamed'), 'utf8');
const deadline3 = Date.now() + 6000;
while (Date.now() < deadline3) {
  await new Promise((r) => setTimeout(r, 250));
  if (tools.get('roam_probe_v2')?.description === 'probe-v2-renamed') break;
}
check(
  '只改工具描述/schema 也能热生效（不需要重启）',
  tools.get('roam_probe_v2')?.description === 'probe-v2-renamed',
  `description=${tools.get('roam_probe_v2')?.description}`,
);

// 坏引导层：不能把插件弄死
await writeFile(join(bootDir, 'v9.js'), 'export function apply() { throw new Error("坏引导层"); }\n', 'utf8');
await new Promise((r) => setTimeout(r, 2500));
check('坏引导层被拒绝，旧引导层继续服务', (await callByName('roam_probe_v2')) === 'D');

await rm(dir, { recursive: true, force: true });
delete process.env.ROAM_BOOT_DIR;

console.log(failures === 0 ? '\n引导层热重载测试通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
