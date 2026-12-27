/**
 * 热升级测试：不重启、不重新 apply(ctx)，只换实现文件，2 秒内新代码生效。
 *
 *   node plugins/dsh-roam/test/hot-reload.mjs
 *
 * 用两个桩实现（各自注册一个同名工具，返回不同标记）来验证引导层语义；
 * 真实业务逻辑由 smoke.mjs / host-load.mjs 覆盖。
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'roam-impl-'));
const implDir = join(dir, 'impl');
await mkdir(implDir, { recursive: true });

const implSource = (version, marker) => `export const IMPL_VERSION = '${version}';
export function apply(ctx) {
  const off = ctx.tools.register({
    name: 'roam_probe',
    description: 'probe',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true } },
    async execute() { return { marker: ${JSON.stringify(marker)}, version: '${version}' }; },
  });
  return () => { if (typeof off === 'function') off(); };
}
`;

await writeFile(join(implDir, 'v1.js'), implSource('0.0.1', 'A'), 'utf8');
process.env.ROAM_IMPL_DIR = implDir;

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
};

const bootstrap = await import(pathToFileURL(join(import.meta.dirname, '..', 'index.js')).href + '?hot=1');
const bootstrapInfo = () => bootstrap.implInfo();

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ✔ ${label}`);
  else {
    failures += 1;
    console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

await bootstrap.apply(ctx);
check('首次挂载后工具可用', (await tools.get('roam_probe')?.execute({})).marker === 'A');
check('诊断能看到实现版本 0.0.1', bootstrapInfo().implVersion === '0.0.1', JSON.stringify(bootstrapInfo()));

// 加一个新实现：不重新 apply，不重启
await writeFile(join(implDir, 'v2.js'), implSource('0.0.2', 'B'), 'utf8');

const deadline = Date.now() + 6000;
let marker = 'A';
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 250));
  marker = (await tools.get('roam_probe')?.execute({}))?.marker ?? marker;
  if (marker === 'B') break;
}

check('2 秒轮询内自动切到 v2（无需重启）', marker === 'B', `当前 marker=${marker}`);
check('诊断里的实现版本跟着变成 0.0.2', bootstrapInfo().implVersion === '0.0.2', JSON.stringify(bootstrapInfo()));
check('工具名没变（模型侧无感）', tools.has('roam_probe'));

// 写坏一个实现：不能把插件弄死，旧实现继续服务
await writeFile(join(implDir, 'v3.js'), 'export function apply() { throw new Error("坏实现"); }', 'utf8');
await new Promise((r) => setTimeout(r, 2500));
const afterBad = await tools.get('roam_probe')?.execute({});
check('坏实现被拒绝，旧实现继续可用', afterBad?.marker === 'B', JSON.stringify(afterBad));

// 显式 reload（current.json 钉住 v1）
await writeFile(join(implDir, 'current.json'), JSON.stringify({ file: 'v1.js' }), 'utf8');
await bootstrap.reload(ctx);
const pinned = await tools.get('roam_probe')?.execute({});
check('current.json 可钉住指定实现', pinned?.marker === 'A', JSON.stringify(pinned));

// 卸载
const dispose = await bootstrap.apply(ctx);
if (typeof dispose === 'function') dispose();

await rm(dir, { recursive: true, force: true });
delete process.env.ROAM_IMPL_DIR;

console.log(failures === 0 ? '\n热升级测试通过' : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
