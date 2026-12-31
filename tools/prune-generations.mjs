/**
 * 清理插件的历史代际（generation）与旧安装包。
 *
 * 为什么要有它：手删 generation 出过事——删掉正在用的那个，profile 的挂载就断了，
 * 安装事务回滚，插件等于掉线。所以清理必须满足两条：
 *   1) 只删"没被任何地方引用"的代际（locator + profile 里登记的都不许动）
 *   2) 默认只演练（dry-run），要真删必须显式 --apply
 *
 * 用法：
 *   node tools/prune-generations.mjs            # 只列出会删什么
 *   node tools/prune-generations.mjs --apply    # 真的删
 *   node tools/prune-generations.mjs --keep 2   # 除了活动版，额外保留 2 个最近的（默认 0）
 */

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const keepIndex = args.indexOf('--keep');
// 默认保留最近 3 个非活动代际：宿主进程可能还挂在上面，删了会让插件激活失败
const keep = (() => { const i = args.indexOf('--keep'); if (i < 0) return 3; const value = Number(args[i + 1]); return Number.isFinite(value) ? value : 3; })();
const freshHours = (() => { const i = args.indexOf('--fresh-hours'); if (i < 0) return 24; const value = Number(args[i + 1]); return Number.isFinite(value) ? value : 24; })();

const harnessHome = process.env.DSH_HARNESS_HOME ?? join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness');
const ledgerDir = join(harnessHome, 'roam-ledger');
const generationsRoot = join(harnessHome, 'profiles', '.generations', 'live');
const distDir = process.env.ROAM_DIST_DIR ?? new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** 正在用的目录：locator 指向的 + profile 里挂载指向的，都不许删 */
function activeTargets() {
  const targets = new Set();
  const locatorFile = join(ledgerDir, 'locator.json');
  if (existsSync(locatorFile)) {
    try {
      const parsed = JSON.parse(readFileSync(locatorFile, 'utf8'));
      if (parsed?.packageDir) {
        const dir = String(parsed.packageDir).replace(/\/node_modules\/@local\/dsh-roam$/, '');
        targets.add(dir.replace(/\//g, '\\').toLowerCase());
      }
    } catch {
      // 读不出来就当没有：后面还有 profile 那道保险
    }
  }
  const profilesRoot = join(harnessHome, 'profiles');
  if (existsSync(profilesRoot)) {
    for (const name of readdirSync(profilesRoot)) {
      const link = join(profilesRoot, name, 'node_modules', '@local', 'dsh-roam');
      if (!existsSync(link)) continue;
      try {
        const real = statSync(link).isSymbolicLink() ? readFileSync(link) : null;
        if (real) {
          const text = String(real);
          const match = text.match(/live[\\/]([^\\/]+)/);
          if (match) targets.add(join(generationsRoot, match[1]).toLowerCase());
        }
      } catch {
        // 不是符号链接（真目录）就跳过，不擅自判断
      }
    }
  }
  return targets;
}

const active = activeTargets();
console.log(`harness：${harnessHome}`);
console.log(`活动代际：${active.size ? [...active].join('、') : '（没读出来，保守起见什么都不删）'}`);
// 保留策略先说清楚：删早了会让宿主激活失败（0.1.24 那次就是这么翻车的）
console.log(`保留：活动代际 + 最近 ${keep} 个非活动代际 + ${freshHours} 小时内新建的`);
console.log('注意：宿主进程可能仍引用更早的代际。稳妥做法是先重启 DSH 再清理，或清理后重启一次。');

const candidates = [];
if (existsSync(generationsRoot) && active.size > 0) {
  const dirs = readdirSync(generationsRoot)
    .filter((name) => name.startsWith('local+dsh-roam+'))
    .map((name) => ({ name, full: join(generationsRoot, name), mtime: statSync(join(generationsRoot, name)).mtimeMs }))
    // 太新的一律不动：可能是刚装好还没被引用的
    .filter((item) => (Date.now() - item.mtime) / 3600000 >= freshHours)
    .sort((a, b) => b.mtime - a.mtime);

  const activeNames = new Set([...active].map((dir) => dir.split('\\').pop()));
  const spare = dirs.filter((item) => !activeNames.has(item.name));
  const keepSet = new Set(spare.slice(0, keep).map((item) => item.name));
  for (const item of spare) {
    if (keepSet.has(item.name)) continue;
    candidates.push({ full: item.full, label: item.name });
  }
}

const tgzDir = join(distDir, 'dist');
if (existsSync(tgzDir)) {
  const tgz = readdirSync(tgzDir)
    .filter((name) => /^local-dsh-roam-0\.\d+\.\d+\.tgz$/.test(name))
    .map((name) => ({ name, full: join(tgzDir, name), version: name.match(/(\d+\.\d+\.\d+)/)[1] }))
    .sort((a, b) => {
      const left = a.version.split('.').map(Number);
      const right = b.version.split('.').map(Number);
      return right[0] - left[0] || right[1] - left[1] || right[2] - left[2];
    });
  for (const item of tgz.slice(1 + keep)) candidates.push({ full: item.full, label: item.name });
}

if (candidates.length === 0) {
  console.log('没有可清理的东西。');
  process.exit(0);
}

console.log(`\n待清理 ${candidates.length} 项：`);
for (const item of candidates) console.log(`  ${item.label}`);

if (!apply) {
  console.log('\n这是演练（dry-run）。确认无误后加 --apply 真删。');
  process.exit(0);
}

let removed = 0;
for (const item of candidates) {
  try {
    rmSync(item.full, { recursive: true, force: true });
    removed += 1;
    console.log(`  已删 ${item.label}`);
  } catch (error) {
    console.log(`  删不掉 ${item.label}：${String(error?.message ?? error).slice(0, 100)}`);
  }
}
console.log(`\n共删除 ${removed}/${candidates.length} 项。`);
