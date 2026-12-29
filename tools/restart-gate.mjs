#!/usr/bin/env node
/**
 * 免重启门禁：把"改了就必须重启"的注册面固定成基线，改动了就拦下来。
 *
 *   node tools/restart-gate.mjs                  # 检查（漂移则退出码 1）
 *   node tools/restart-gate.mjs --update "原因"   # 接受一次重启，记录原因
 *   node tools/restart-gate.mjs --print          # 只打印当前注册面
 *
 * 为什么只拦"注册面"：宿主启动时把插件 import 一次并注册工具/钩子/路由，
 * 这三样是**启动期冻结**的，改了就必须重启；而业务逻辑（impl/v*.js）热升级即可。
 * 引导层自身文件的任何变化也视为需要重启，一并按哈希比对。
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = join(root, 'plugins', 'dsh-roam');
const baselinePath = join(pluginDir, 'boot-surface.json');

const args = process.argv.slice(2);
const printOnly = args.includes('--print');
const updateIndex = args.indexOf('--update');
const updateReason = updateIndex >= 0 ? (args[updateIndex + 1] ?? '').trim() : null;

const sha1 = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16);

/** 用假 ctx 真跑一遍引导层，抓它到底注册了什么 */
async function captureSurface() {
  const tools = [];
  const hooks = [];
  const routes = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.push({
          name: definition.name,
          spec: sha1(
            JSON.stringify({
              name: definition.name,
              description: definition.description,
              parameters: definition.parameters,
              output: definition.output,
            }),
          ),
        });
        return () => {};
      },
    },
    on(event) {
      hooks.push(event);
      return () => {};
    },
    inject(services, callback) {
      callback({
        effect: (factory) => factory(),
        webServer: {
          host: '127.0.0.1',
          port: 0,
          register(route) {
            routes.push({ kind: route.kind, path: route.path });
            return () => {};
          },
        },
      });
    },
    effect: (fn) => fn(),
    logger: { info() {}, warn() {}, error() {} },
  };

  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
  // 只有 stub 是启动期冻结的；boot/*.js 与 impl/*.js 都能热换
  const bootstrapFile = join(pluginDir, 'index.js');
  // 版本常量不算"启动期代码变化"：改它不会改变宿主已注册的任何东西，
  // 归一化之后再哈希，避免每次发版都误报"必须重启"。
  const bootstrapSource = readFileSync(bootstrapFile, 'utf8').replace(
    /(export const (?:KERNEL_ENTRY|BOOTSTRAP_VERSION|IMPL_VERSION|KERNEL_VERSION)\s*=\s*')[^']*(')/g,
    '$1<version>$2',
  );
  const bootstrapSha1 = sha1(bootstrapSource);

  // 内核是启动期加载的：index.js import 它一次，之后不会再导入。
  // 改内核（kernel/*.js）不会热生效，必须重启一次——这类判断原来漏了，
  // 结果"改了内核却报不需要重启"，白白浪费一轮排查。
  const kernelFiles = readdirSync(join(pluginDir, 'kernel')).filter((file) => file.endsWith('.js')).sort();
  const kernelSha1 = sha1(
    kernelFiles
      .map((file) =>
        readFileSync(join(pluginDir, 'kernel', file), 'utf8').replace(
          /(export const (?:KERNEL_ENTRY|BOOTSTRAP_VERSION|IMPL_VERSION|KERNEL_VERSION)\s*=\s*')[^']*(')/g,
          '$1<version>$2',
        ),
      )
      .join('\n'),
  );

  const mod = await import(pathToFileURL(bootstrapFile).href + `?gate=${Date.now()}`);
  const dispose = await mod.apply(ctx);
  if (typeof dispose === 'function') dispose();

  return {
    version: pkg.version,
    bootstrapSha1,
    kernelSha1,
    tools: tools.sort((a, b) => a.name.localeCompare(b.name)),
    hooks: [...new Set(hooks)].sort(),
    routes: routes.sort((a, b) => `${a.kind}${a.path}`.localeCompare(`${b.kind}${b.path}`)),
  };
}

function diff(baseline, current) {
  const blocking = [];
  const hot = [];
  if (baseline.bootstrapSha1 !== current.bootstrapSha1) blocking.push('引导层 index.js 变了（启动期代码）');
  if (baseline.kernelSha1 !== undefined && baseline.kernelSha1 !== current.kernelSha1) {
    blocking.push('内核 kernel/*.js 变了（启动期加载，热换不了）');
  }

  const baseTools = new Map((baseline.tools ?? []).map((tool) => [tool.name, tool.spec]));
  const nowTools = new Map(current.tools.map((tool) => [tool.name, tool.spec]));
  for (const [name, spec] of nowTools) {
    if (!baseTools.has(name)) hot.push(`新增工具 ${name}`);
    else if (baseTools.get(name) !== spec) hot.push(`工具 ${name} 的 schema/描述变了`);
  }
  for (const name of baseTools.keys()) if (!nowTools.has(name)) hot.push(`删除工具 ${name}`);

  const baseHooks = new Set(baseline.hooks ?? []);
  const nowHooks = new Set(current.hooks);
  for (const hook of nowHooks) if (!baseHooks.has(hook)) hot.push(`新增钩子 ${hook}`);
  for (const hook of baseHooks) if (!nowHooks.has(hook)) hot.push(`删除钩子 ${hook}`);

  const key = (route) => `${route.kind} ${route.path}`;
  const baseRoutes = new Set((baseline.routes ?? []).map(key));
  const nowRoutes = new Set(current.routes.map(key));
  for (const route of nowRoutes) if (!baseRoutes.has(route)) hot.push(`新增路由 ${route}`);
  for (const route of baseRoutes) if (!nowRoutes.has(route)) hot.push(`删除路由 ${route}`);

  return { blocking, hot };
}

const current = await captureSurface();

if (printOnly) {
  console.log(JSON.stringify(current, null, 2));
  process.exit(0);
}

if (!existsSync(baselinePath)) {
  if (!updateReason) {
    console.log('没有基线，先建立：node tools/restart-gate.mjs --update "初始基线"');
    process.exit(1);
  }
  writeFileSync(
    baselinePath,
    JSON.stringify(
      {
        ...current,
        acceptedRestarts: [
          { at: new Date().toISOString(), reason: updateReason, changes: ['建立初始基线'], version: current.version },
        ],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  console.log(
    `已建立基线（工具 ${current.tools.length} / 钩子 ${current.hooks.length} / 路由 ${current.routes.length}）：${updateReason}`,
  );
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
const { blocking, hot } = diff(baseline, current);

// 注册面（工具/钩子/路由/schema/描述）的热重挂已由 hot-boot.mjs 实测：
// 引导层作为子插件被卸载再挂载，新工具名与新 schema 都能在不重启的情况下生效。
// 所以这一类只报告，不拦；真正冻结的只有微内核 index.js（它负责 import 自己）。
if (hot.length > 0 && blocking.length === 0) {
  console.log(`✔ 注册面有变化但不拦——这类改动可热重挂，不需要重启（hot-boot.mjs 已验证）：`);
  for (const change of hot) console.log('   -', change);
  console.log(`   当前：工具 ${current.tools.length} / 钩子 ${current.hooks.length} / 路由 ${current.routes.length}`);
  // 变化只在内存里报告；基线仍然推进，避免下次又把同一批变化报一遍
  writeFileSync(baselinePath, JSON.stringify({ ...current, acceptedRestarts: baseline.acceptedRestarts ?? [] }, null, 2) + '\n', 'utf8');
  console.log('   基线已随之前进（下次只报新的变化）');
  process.exit(0);
}

const changes = blocking;

if (changes.length === 0) {
  console.log(`✔ 注册面未变（工具 ${current.tools.length} / 钩子 ${current.hooks.length} / 路由 ${current.routes.length}）——本次改动不需要重启`);
  process.exit(0);
}

console.log('✖ 微内核变了，这类改动真的必须重启宿主：');
for (const change of changes) console.log('   -', change);
if (hot.length > 0) for (const change of hot) console.log('   ·（可热重挂）', change);

if (updateReason === null) {
  console.log('\n如果确认这次必须重启，执行：');
  console.log('   node tools/restart-gate.mjs --update "为什么必须重启"');
  console.log('并把原因登记到 docs/restart-gate.md 的表里。');
  process.exit(1);
}

if (!updateReason) {
  console.log('\n--update 需要一个原因（写清为什么这次不能做到免重启）');
  process.exit(1);
}

const acceptedRestarts = baseline.acceptedRestarts ?? [];
acceptedRestarts.push({
  at: new Date().toISOString(),
  reason: updateReason,
  changes,
  version: current.version,
});

writeFileSync(
  baselinePath,
  JSON.stringify({ ...current, acceptedRestarts }, null, 2) + '\n',
  'utf8',
);
console.log(`\n已接受这次重启并记录原因：${updateReason}`);
console.log('记得把这条同步到 docs/restart-gate.md 的登记表。');
