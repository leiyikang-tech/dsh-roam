/**
 * 文档体检：找出"还停在老版本"的说明文件。
 *
 * 为什么要有它：docs/ 下有 50 多个文件，横跨几十个版本。一份写着 0.1.2 的
 * implementation-status.md 不会自己报错，但会让人得出"这项目还早"的错误结论——
 * 而且这种错比代码错更贵，因为没人会去验证一段看起来很正经的旧文字。
 *
 *   node tools/docs-audit.mjs            # 表格
 *   node tools/docs-audit.mjs --json     # 机器可读
 *
 * 判定只做一件事：**这份文档最后提到的版本号离当前版本有多远**。
 * 它不是精确的科学，但足够把"明显过时"的那几份挑出来。
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';

const CURRENT = JSON.parse(readFileSync('package.json', 'utf8')).version;
const jsonMode = process.argv.includes('--json');
const checkMode = process.argv.includes('--check');

const files = readdirSync('docs').filter((name) => name.endsWith('.md'));
const rows = [];

for (const name of files) {
  const text = readFileSync(`docs/${name}`, 'utf8');
  const versions = [...text.matchAll(/\b0\.(\d+)\.(\d+)\b/g)].map((match) => ({
    raw: match[0],
    minor: Number(match[1]),
    patch: Number(match[2]),
  }));
  // 版本按 minor*10000+patch 折成可比的数：0.1.77 → 10077
  const value = (item) => item.minor * 10000 + item.patch;
  const currentValue = value({ minor: Number(CURRENT.split('.')[1]), patch: Number(CURRENT.split('.')[2]) });
  const maxMinor = versions.length > 0 ? Math.max(...versions.map(value)) : null;
  const minMinor = versions.length > 0 ? Math.min(...versions.map(value)) : null;
  const gap = maxMinor === null ? null : Math.round((currentValue - maxMinor) / 1) % 10000;

  // 判定
  let verdict = 'ok';
  if (maxMinor === null) verdict = 'no-version';       // 没提版本，通常是设计/adr，不一定是坏的
  else if (gap >= 20) verdict = 'stale';               // 落后 20 个版本以上，基本可以确定过时
  else if (gap >= 8) verdict = 'drifting';             // 落后 8-19，可能已经不准

  rows.push({ name, count: versions.length, minMinor, maxMinor, gap, verdict, bytes: text.length });
}

const order = { stale: 0, drifting: 1, 'no-version': 2, ok: 3 };
rows.sort((a, b) => order[a.verdict] - order[b.verdict] || (b.gap ?? -1) - (a.gap ?? -1) || a.name.localeCompare(b.name));

// --check：只对"没复核过的 STALE"报错。审计是发现器，不是判官——
// 一份 0.1.15 写的机制说明可能仍然完全正确，所以"旧"不等于"错"，要有复核记录。
if (checkMode) {
  const reviewPath = 'docs/docs-review.json';
  const reviewed = existsSync(reviewPath)
    ? new Set(JSON.parse(readFileSync(reviewPath, 'utf8')).entries.map((entry) => entry.file))
    : new Set();
  const unreviewed = rows.filter((row) => (row.verdict === 'stale' || row.verdict === 'drifting') && !reviewed.has(row.name));
  if (unreviewed.length === 0) {
    console.log(`  文档审计：通过（${rows.filter((row) => row.verdict === 'stale' || row.verdict === 'drifting').length} 份旧文档都已复核）`);
    process.exit(0);
  }
  console.log('  文档审计：有未复核的旧文档');
  for (const row of unreviewed) console.log(`    ${row.name}（落后 ${row.gap} 个版本）`);
  console.log('  处理方式：更新它，或在 docs/docs-review.json 里记下"为什么它旧但仍然正确"');
  process.exit(1);
}

if (jsonMode) {
  mkdirSync('dist', { recursive: true });
  writeFileSync('dist/docs-audit.json', JSON.stringify({ current: CURRENT, rows }, null, 2), 'utf8');
  console.log(`已写 dist/docs-audit.json（当前 ${CURRENT}）`);
} else {
  const label = { stale: 'STALE ', drifting: 'DRIFT ', 'no-version': 'NOVER ', ok: 'OK    ' };
  console.log(`  当前版本 ${CURRENT}，共 ${rows.length} 份文档\n`);
  for (const row of rows) {
    const fmt = (raw) => (raw === null ? '—' : `0.${Math.floor(raw / 10000)}.${raw % 10000}`);
    const span = row.minMinor === null ? '—' : row.minMinor === row.maxMinor ? fmt(row.maxMinor) : `${fmt(row.minMinor)}–${fmt(row.maxMinor)}`;
    console.log(`  ${label[row.verdict]} ${row.name.padEnd(38)} ${span.padEnd(14)} 落后 ${row.gap === null ? '?' : row.gap} 个版本`);
  }
  const stale = rows.filter((row) => row.verdict === 'stale');
  const drifting = rows.filter((row) => row.verdict === 'drifting');
  console.log(`\n  STALE ${stale.length} 份 ｜ DRIFT ${drifting.length} 份 ｜ 其余 ${rows.length - stale.length - drifting.length} 份`);
}
