// 插件医生：查"装好的包在哪、能不能加载"，能修的自己修
//
// 治的是这类故障：
//   有人手工删了 .generations/live 里的旧代际 → 运行中的进程还按老路径找 → 激活失败 →
//   宿主把整包安装回滚 → 11 个工具全部消失，数据还在，但插件"不见了"。
//
// 用法：
//   node tools/plugin-doctor.mjs              # 只体检
//   node tools/plugin-doctor.mjs --fix        # 修 locator 指针
//
// 它检查四件事：
//   1. locator.json 指的目录还在不在
//   2. profile 里 node_modules/@local/dsh-roam 解析到哪、在不在
//   3. .generations/live 里有哪些代际、哪些已经失效
//   4. 三处（locator / profile / 最新代际）是否一致

import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const fix = args.includes('--fix');

const home = (process.env.DSH_HOME ?? '').trim() || join(process.env.APPDATA ?? process.env.HOME ?? '', 'dsh-desktop', 'harness');
const ledgerFile = join(home, 'roam-ledger', 'locator.json');
const profilesDir = join(home, 'profiles');
const liveDir = join(profilesDir, '.generations', 'live');

const problems = [];
const notes = [];
const say = (line) => console.log(line);

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};

const realOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

say(`DSH_HOME：${home}`);

// 1) locator
const locator = readJson(ledgerFile);
const locatorDir = typeof locator?.packageDir === 'string' ? locator.packageDir : '';
if (locatorDir.length === 0) {
  notes.push('没有 locator.json（按约定从 profile 解析，正常）');
} else {
  const real = realOrNull(locatorDir);
  if (real === null) {
    problems.push(`locator.json 指向的目录不存在：${locatorDir}`);
  } else {
    const version = readJson(join(real, 'package.json'))?.version ?? '未知';
    notes.push(`locator → ${version}（${real}）`);
  }
}

// 2) profile 入口
let profiles = [];
try {
  profiles = readdirSync(profilesDir).filter((name) => !name.startsWith('.'));
} catch {
  problems.push(`读不到 profiles 目录：${profilesDir}`);
}
for (const name of profiles) {
  const entry = join(profilesDir, name, 'node_modules', '@local', 'dsh-roam');
  if (!existsSync(entry)) continue;
  const real = realOrNull(entry);
  if (real === null) {
    problems.push(`profile ${name} 里的 roam 入口是断链：${entry}`);
    continue;
  }
  const version = readJson(join(real, 'package.json'))?.version ?? '未知';
  notes.push(`profile ${name} → ${version}（${real}）`);
}

// 3) 代际
let generations = [];
try {
  generations = readdirSync(liveDir).filter((name) => name.startsWith('local+dsh-roam+'));
} catch {
  problems.push(`读不到代际目录：${liveDir}`);
}
const versioned = generations
  .map((name) => ({ name, version: name.split('+')[2] ?? '0', dir: join(liveDir, name, 'node_modules', '@local', 'dsh-roam') }))
  .map((item) => ({ ...item, ok: realOrNull(item.dir) !== null }))
  .sort((a, b) => {
    const pa = a.version.split('.').map(Number);
    const pb = b.version.split('.').map(Number);
    for (let i = 0; i < 3; i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
    return 0;
  });

for (const item of versioned) say(`  代际 ${item.version} ｜ ${item.ok ? '完好' : '目录缺失'} ｜ ${item.name}`);
const newest = versioned.find((item) => item.ok);
if (!newest) {
  problems.push('没有任何可用的 roam 代际——需要用插件管理器重新安装');
}
for (const item of versioned.filter((entry) => !entry.ok)) {
  notes.push(`失效代际（可交给插件管理器清理）：${item.name}`);
}

// 4) 一致性
if (newest && locatorDir.length > 0) {
  const real = realOrNull(locatorDir);
  if (real !== null && real !== realOrNull(newest.dir)) {
    // 允许"故意指向某个代际"，只提示
    notes.push(`locator 指的不是最新代际（最新 ${newest.version}），如果不是故意固定的就不用管`);
  }
}

// 结论
say('');
if (problems.length === 0) {
  say('体检通过：没有发现断链。');
} else {
  say('发现以下问题：');
  for (const problem of problems) say(`  ✖ ${problem}`);
}
if (notes.length > 0) {
  say('补充信息：');
  for (const note of notes) say(`  · ${note}`);
}

if (problems.length > 0 && fix && newest) {
  const target = realOrNull(newest.dir);
  writeFileSync(ledgerFile, JSON.stringify({ packageDir: target.replace(/\\/g, '/') }, null, 2) + '\n', 'utf8');
  say(`\n已修：locator.json → ${newest.version}（${target}）`);
  say('注意：profile 入口的断链要由插件管理器重新安装来修，本工具不直接改 profile。');
  process.exit(0);
}

process.exit(problems.length === 0 ? 0 : 1);
