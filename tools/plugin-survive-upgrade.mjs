/**
 * 插件能不能活过一次 DSH 升级？先用这个工具把"活的定义"记下来，升级后再核对一遍。
 *
 * 背景（真实翻车）：我删了一个宿主仍挂着的旧代际，插件管理器激活失败；
 * 重启后那条失败登记被丢弃、代际被回收，**插件等于没了**。
 * 所以"升级后插件还在"这件事，不能靠口头保证，得能一条命令查出来、一条命令装回去。
 *
 * 用法：
 *   node tools/plugin-survive-upgrade.mjs --snapshot   # 升级前：记下当前装的是什么
 *   node tools/plugin-survive-upgrade.mjs              # 升级后：核对还在不在、版本合不合
 *   node tools/plugin-survive-upgrade.mjs --restore    # 掉了怎么办：打印/执行恢复所需的一步步
 *
 * 判定依据（都可核对，不猜）：
 *   1) 代际目录在不在（locator 指向的）
 *   2) desired.json 里有没有登记这条代际（宿主下次启动会不会加载它）
 *   3) 插件 engines.dsh 与当前桌面版是否相容（版本不兼容会被直接拒装）
 *   4) 包里 impl 常量与 package.json 版本是否一致（防止挂了半截）
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const harnessHome = process.env.DSH_HARNESS_HOME ?? join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness');
const repo = process.env.ROAM_REPO ?? new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const ledgerDir = join(harnessHome, 'roam-ledger');
const statePath = join(ledgerDir, 'plugin-state.json');
const generationsRoot = join(harnessHome, 'profiles', '.generations', 'live');
const desiredPath = join(harnessHome, 'profiles', '.generations', 'desired.json');

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

/** dsh 核心版本：桌面版号（如 0.14.1）与 engines 要求（如 0.2.2-rc.5）不是一套编号，必须显式给 */
const argValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
};
const coreVersion = argValue('--dsh-version') ?? process.env.DSH_VERSION ?? null;

/** 桌面版版本：优先 runtime.json，其次桌面安装状态 */
function desktopVersion() {
  const runtime = readJson(join(harnessHome, 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json'));
  if (runtime?.desktopVersion) return { version: runtime.desktopVersion, from: 'runtime.json' };
  const install = readJson(join(harnessHome, '.desktop-install-state.json'));
  if (install?.firstSeenVersion) return { version: install.firstSeenVersion, from: '.desktop-install-state.json（首次见到的版本，可能偏旧）' };
  return { version: null, from: '（读不出来）' };
}

/** 插件当前状态：定位 → 版本 → 登记 → 引擎 */
function inspect() {
  const locator = readJson(join(ledgerDir, 'locator.json'));
  const packageDir = locator?.packageDir ? String(locator.packageDir) : null;
  const generation = packageDir ? packageDir.split('/').slice(-4)[0] : null;

  const pkg = packageDir ? readJson(join(packageDir, 'package.json')) : null;
  const implPath = packageDir ? join(packageDir, 'impl', 'v1.js') : null;
  let implVersion = null;
  if (implPath && existsSync(implPath)) {
    implVersion = /IMPL_VERSION\s*=\s*'([^']+)'/.exec(readFileSync(implPath, 'utf8'))?.[1] ?? null;
  }

  const desired = readJson(desiredPath);
  const desiredText = desired ? JSON.stringify(desired) : '';
  const registered = generation ? desiredText.includes(generation) : false;

  const dirExists = packageDir ? existsSync(packageDir) : false;
  const generationExists = generation ? existsSync(join(generationsRoot, generation)) : false;

  return {
    packageDir,
    generation,
    dirExists,
    generationExists,
    registered,
    pluginVersion: pkg?.version ?? null,
    implVersion,
    engines: pkg?.engines?.dsh ?? null,
  };
}

/** 极简范围判断：只认 ">=x.y.z-a <x.y.z-b" 这种两端写法（我们只用这种） */
function compareVersion(left, right) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value));
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? null };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  // 同号时：正式版 > 预发布
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

function enginesOk(range, version) {
  if (!range || !version) return { ok: null, reason: '缺 engines 或版本，无法判断' };
  const match = /^>=\s*([^\s]+)\s+<\s*([^\s]+)$/.exec(range.trim());
  if (!match) return { ok: null, reason: `范围写法不认识：${range}` };
  const lower = compareVersion(version, match[1]);
  const upper = compareVersion(version, match[2]);
  if (lower === null || upper === null) return { ok: null, reason: '版本号解析失败' };
  if (lower < 0) return { ok: false, reason: `${version} 低于要求 ${match[1]}` };
  if (upper >= 0) return { ok: false, reason: `${version} 已达到上限 ${match[2]}` };
  return { ok: true, reason: `${version} 在 ${range} 之内` };
}

function sha256(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').toUpperCase();
  } catch {
    return null;
  }
}

function latestTgz() {
  const dist = join(repo, 'dist');
  if (!existsSync(dist)) return null;
  const files = readdirSync(dist)
    .filter((name) => /^local-dsh-roam-\d+\.\d+\.\d+\.tgz$/.test(name))
    .map((name) => ({ name, full: join(dist, name), mtime: statSync(join(dist, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return files[0] ?? null;
}

// ---------------------------------------------------------------- snapshot
if (flag('--snapshot')) {
  const state = inspect();
  const desktop = desktopVersion();
  const tgz = latestTgz();
  const record = {
    at: new Date().toISOString(),
    desktopVersion: desktop.version,
    desktopVersionFrom: desktop.from,
    pluginVersion: state.pluginVersion,
    implVersion: state.implVersion,
    engines: state.engines,
    generation: state.generation,
    registered: state.registered,
    tgz: tgz ? { path: tgz.full, sha256: sha256(tgz.full) } : null,
  };
  writeFileSync(statePath, JSON.stringify(record, null, 2), 'utf8');
  console.log('已记下当前状态：');
  console.log(`  桌面版 ${record.desktopVersion ?? '未知'}（来自 ${record.desktopVersionFrom}）`);
  console.log(`  插件 ${record.pluginVersion ?? '未知'} ｜ 代际 ${record.generation ?? '未知'} ｜ 已登记 ${record.registered}`);
  console.log(`  安装包 ${record.tgz?.path ?? '（没找到 tgz）'}`);
  console.log(`  记录写入 ${statePath}`);
  process.exit(0);
}

// ---------------------------------------------------------------- verify
const state = inspect();
const desktop = desktopVersion();
const saved = readJson(statePath);
const engine = coreVersion
  ? enginesOk(state.engines, coreVersion)
  : { ok: null, reason: '没给 dsh 核心版本（用 --dsh-version 指定，桌面版号不等于核心版本号）' };

const problems = [];
if (!state.generation || !state.generationExists) problems.push('代际目录不存在（插件没装上，或被回收了）');
if (!state.registered) problems.push('desired.json 里没登记这条代际（宿主重启后不会加载）');
if (engine.ok === false) problems.push(`版本不兼容：${engine.reason}`);
if (state.pluginVersion && state.implVersion && state.pluginVersion !== state.implVersion) {
  problems.push(`版本不一致：包 ${state.pluginVersion}，impl 常量 ${state.implVersion}`);
}

console.log(`桌面版：${desktop.version ?? '未知'}（${desktop.from}）`);
console.log(`插件：${state.pluginVersion ?? '未知'} ｜ impl ${state.implVersion ?? '未知'} ｜ 代际 ${state.generation ?? '未知'}`);
console.log(`登记：${state.registered ? '已登记' : '未登记'} ｜ 代际目录：${state.generationExists ? '在' : '不在'}`);
console.log(`引擎要求：${state.engines ?? '未声明'} → ${engine.reason}`);

if (saved) {
  console.log(`\n升级前记录：桌面版 ${saved.desktopVersion ?? '未知'} ｜ 插件 ${saved.pluginVersion ?? '未知'} ｜ 安装包 ${saved.tgz?.path ?? '未记录'}`);
  if (saved.desktopVersion && desktop.version && saved.desktopVersion !== desktop.version) {
    console.log(`  ↳ 桌面版变了：${saved.desktopVersion} → ${desktop.version}（这正是要核对的场景）`);
  }
  if (saved.pluginVersion && state.pluginVersion && saved.pluginVersion !== state.pluginVersion) {
    console.log(`  ↳ 插件版本变了：${saved.pluginVersion} → ${state.pluginVersion}`);
  }
}

if (problems.length === 0) {
  console.log('\n结论：插件在，版本对，登记在。升级没把它弄丢。');
  process.exit(0);
}

console.log('\n结论：需要处理');
for (const problem of problems) console.log(`  · ${problem}`);

const restoreTgz = saved?.tgz?.path && existsSync(saved.tgz.path) ? saved.tgz.path : latestTgz()?.full ?? null;
console.log('\n恢复步骤');
console.log(`  1) 确认安装包：${restoreTgz ?? '（没有可用 tgz，需要重新下载）'}`);
if (saved?.tgz?.sha256) console.log(`     期望 SHA256：${saved.tgz.sha256}`);
console.log('  2) 用插件管理器装回去（不要手删/手拷代际目录）：');
console.log(`     plugin_manager install_bundle target=${restoreTgz ?? '<tgz 路径>'}`);
console.log('  3) 装完再跑一次本命令核对（应输出"插件在，版本对"）');

if (flag('--restore')) {
  console.log('\n--restore 只做能自动做的那部分：把 locator 指回当前代际（如果代际目录其实还在）。');
  if (state.generationExists && state.packageDir) {
    writeFileSync(join(ledgerDir, 'locator.json'), JSON.stringify({ packageDir: state.packageDir }, null, 0), 'utf8');
    console.log(`  已把 locator 指回 ${state.packageDir}`);
  } else {
    console.log('  代际目录不在，没法只靠 locator 恢复——按上面第 2 步重装。');
  }
}

process.exit(2);
