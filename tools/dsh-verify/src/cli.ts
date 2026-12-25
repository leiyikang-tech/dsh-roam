#!/usr/bin/env node
/**
 * DSH 核验表 CLI
 *   node tools/dsh-verify/src/cli.ts                 # 校验并输出摘要；未全部 VERIFIED 时退出码 1
 *   node tools/dsh-verify/src/cli.ts --allow-pending # 预研阶段使用：始终退出 0
 *   node tools/dsh-verify/src/cli.ts --markdown      # 生成 Markdown 核验表（写 docs/dsh-verification.md）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, toMarkdown, validateSeams } from './check.ts';
import type { SeamFile } from './check.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const seamsPath = join(here, 'seams.json');
const file = JSON.parse(readFileSync(seamsPath, 'utf8')) as SeamFile;

const args = process.argv.slice(2);
const report = summarize(file);

if (args.includes('--markdown')) {
  const out = join(repoRoot, 'docs/dsh-verification.md');
  writeFileSync(out, `${toMarkdown(file)}\n`, 'utf8');
  console.log(`已生成 ${out}`);
  process.exit(0);
}

const lines: string[] = [];
lines.push('DSH 源码核验（G2 门禁）');
lines.push(
  `  已核验 ${report.verified}/${report.total}｜待核验 ${report.pending}｜阻塞 ${report.blocked}｜结论 ${
    report.ready ? 'READY' : 'NOT_READY'
  }`,
);
for (const seam of file.seams) {
  const e = seam.evidence;
  lines.push(`  [${e.status}] ${seam.id} — ${seam.name}`);
  if (e.status !== 'VERIFIED') {
    lines.push(`      阻塞契约：${seam.blocksContracts.join('、')}`);
  }
}
if (report.issues.length > 0) {
  lines.push('  表单问题：');
  for (const issue of report.issues) {
    lines.push(`    - ${issue.seamId}/${issue.field}: ${issue.message}`);
  }
}
if (report.blockedContracts.length > 0) {
  lines.push(`  禁止进入实现的契约：${report.blockedContracts.join('、')}`);
}
console.log(lines.join('\n'));

if (args.includes('--allow-pending')) process.exit(0);
process.exit(report.ready ? 0 : 1);
