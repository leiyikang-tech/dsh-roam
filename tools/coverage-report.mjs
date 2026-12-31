/**
 * 覆盖报告：把 `docs/mandatory-checks.md` 的每一条，对到「谁验的、验到什么程度」。
 *
 * 为什么要有它：能力做了很多之后，最容易出问题的是**说不清哪些真验过**。
 * 清单写在文档里、脚本散在 tools 里，两边迟早对不上——
 * 这条工具就是把它们绑在一起：清单里标 AUTO 的，脚本里必须真跑；标 MANUAL 的，手册里必须有。
 *
 *   node tools/coverage-report.mjs            # 生成 docs/coverage-report.md
 *   node tools/coverage-report.mjs --check    # 只校验，不写文件（给 verify-all 用）
 */

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const PORT = 7842;
const BASE = `http://127.0.0.1:${PORT}`;
const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** 清单行：| 1.2 | 项目 | AUTO | 方式 | 预期 | */
function parseChecklist(text) {
  const items = [];
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+)$/.exec(raw);
    if (heading) {
      section = heading[1].trim();
      continue;
    }
    if (!/^\|\s*\d+\.\d+\s*\|/.test(raw)) continue;
    const cells = raw.split('|').map((cell) => cell.trim());
    items.push({
      id: cells[1],
      name: cells[2],
      tag: cells[3],
      how: cells[4],
      expect: cells[5],
      section,
    });
  }
  return items;
}

const coverageMap = JSON.parse(readFileSync('docs/coverage-map.json', 'utf8')).items;
const verifyAll = readFileSync('tools/verify-all.mjs', 'utf8');

const checklist = parseChecklist(readFileSync('docs/mandatory-checks.md', 'utf8'));
const auto = checklist.filter((item) => item.tag === 'AUTO');
const manual = checklist.filter((item) => item.tag !== 'AUTO');

if (!checkOnly) {
  // 起一个临时控制面，把 AUTO 项真跑一遍
  const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROAM_TOKENS: 'tok-check=checker|tenant-check|task.read,task.write,usage.read.all',
      ROAM_BOARD_TOKEN: 'tok-check',
      ROAM_STORE: 'memory',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  try {
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        if ((await fetch(`${BASE}/healthz`)).ok) {
          ready = true;
          break;
        }
      } catch {
        /* 等 */
      }
      await sleep(250);
    }
    if (!ready) throw new Error('控制面没起来');

    const run = spawn(process.execPath, [
      'tools/checklist-run.mjs',
      '--base',
      BASE,
      '--tenant',
      'tenant-check',
      '--token',
      'Bearer tok-check',
      '--board-token',
      'Bearer tok-check',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let out = '';
    run.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    await new Promise((resolvePromise) => run.on('close', resolvePromise));

    const ranIds = new Set([...out.matchAll(/^(?:PASS|FAIL|SKIP)\s+(\d+\.\d+)/gm)].map((m) => m[1]));
    const failed = [...out.matchAll(/^FAIL\s+(\d+\.\d+)/gm)].map((m) => m[1]);

    const handout = readFileSync('docs/manual-checks-handout.md', 'utf8');
    const missingAuto = auto.filter((item) => !ranIds.has(item.id) && !coverageMap[item.id]);
    const badMap = Object.entries(coverageMap)
      .filter(([, entry]) => !existsSync(entry.by))
      .map(([id, entry]) => `${id} → ${entry.by}（文件不存在）`)
      .concat(
        Object.entries(coverageMap)
          .filter(([, entry]) => existsSync(entry.by) && !verifyAll.includes(entry.by.replace('tools/', '')))
          .map(([id, entry]) => `${id} → ${entry.by}（没在 verify-all 里跑）`),
      );

    const missingManual = manual.filter((item) => !handout.includes(item.id));

    // 分节统计
    const sections = new Map();
    for (const item of checklist) {
      const entry = sections.get(item.section) ?? { auto: 0, manual: 0, total: 0, ids: [] };
      entry.total += 1;
      if (item.tag === 'AUTO') entry.auto += 1;
      else entry.manual += 1;
      sections.set(item.section, entry);
    }

    const lines = [];
    lines.push('# 覆盖报告：每一项谁验的、验到什么程度', '');
    lines.push('> 这份文件由 `node tools/coverage-report.mjs` 生成，不要手改。');
    lines.push('> 数据来源：`docs/mandatory-checks.md`（清单）+ `tools/checklist-run.mjs`（真跑）+ `docs/manual-checks-handout.md`（手工项手册）。', '');
    lines.push('## 一句话结论', '');
    lines.push(`- 清单共 **${checklist.length}** 项：自动 **${auto.length}** 项、手工/环境 **${manual.length}** 项。`);
    lines.push(`- 自动项这次真的跑了 **${ranIds.size}** 项，失败 **${failed.length}** 项；另有 **${Object.keys(coverageMap).length}** 项由别的脚本验（见覆盖映射）。`);
    lines.push(`- 手工/环境项里，手册覆盖 **${manual.length - missingManual.length}** 项。`);
    lines.push('');
    lines.push('## 分节', '');
    lines.push('| 章节 | 项数 | 自动 | 手工/环境 |');
    lines.push('|---|---|---|---|');
    for (const [name, entry] of sections) {
      lines.push(`| ${name} | ${entry.total} | ${entry.auto} | ${entry.manual} |`);
    }
    lines.push('');
    if (badMap.length > 0) {
      console.error(`  覆盖映射有问题：${badMap.join('; ')}`);
      process.exitCode = 1;
    }
    if (missingAuto.length > 0) {
      lines.push('## 问题：清单说自动、脚本没跑', '');
      for (const item of missingAuto) lines.push(`- ${item.id} ${item.name}`);
      lines.push('');
    }
    if (missingManual.length > 0) {
      lines.push('## 问题：手工项没进手册', '');
      for (const item of missingManual) lines.push(`- ${item.id} ${item.name}`);
      lines.push('');
    }
    if (badMap.length > 0) {
      lines.push('## 问题：覆盖映射指向的脚本不存在或没在跑', '');
      for (const row of badMap) lines.push(`- ${row}`);
      lines.push('');
    }
    if (missingAuto.length === 0 && missingManual.length === 0 && badMap.length === 0) {
      lines.push('## 结论', '', '清单与脚本、手册三边一致：没有「标了自动却没跑」的项，也没有「手工项却没写进手册」的项。', '');
    }

    writeFileSync('docs/coverage-report.md', lines.join('\n'), 'utf8');
    console.log(`  覆盖报告已生成：清单 ${checklist.length} 项（自动 ${auto.length} / 手工 ${manual.length}），实跑 ${ranIds.size} 项，失败 ${failed.length} 项`);

    if (missingAuto.length > 0) {
      console.error(`  清单说自动但脚本没跑：${missingAuto.map((item) => item.id).join(', ')}`);
      process.exitCode = 1;
    }
    if (missingManual.length > 0) {
      console.error(`  手工项没进手册：${missingManual.map((item) => item.id).join(', ')}`);
      process.exitCode = 1;
    }
  } finally {
    server.kill();
  }
} else {
  // --check：只比对文档，不跑服务（verify-all 里已经跑过行为项了）
  const handout = existsSync('docs/manual-checks-handout.md') ? readFileSync('docs/manual-checks-handout.md', 'utf8') : '';
  const missingManual = manual.filter((item) => !handout.includes(item.id));
  const reportExists = existsSync('docs/coverage-report.md');
  console.log(`  清单 ${checklist.length} 项（自动 ${auto.length} / 手工 ${manual.length}）；手册覆盖 ${manual.length - missingManual.length} 项；报告${reportExists ? '已生成' : '缺失'}`);
  if (missingManual.length > 0) {
    console.error(`  手工项没进手册：${missingManual.map((item) => item.id).join(', ')}`);
    process.exitCode = 1;
  }
  if (!reportExists) {
    console.error('  docs/coverage-report.md 还没生成：先跑 node tools/coverage-report.mjs');
    process.exitCode = 1;
  }
}
