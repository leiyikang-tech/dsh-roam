#!/usr/bin/env node
/**
 * 契约门禁入口。
 *   node tools/contract-gate/src/cli.ts [--spec <path>] [--snapshot <path>] [--update-snapshot] [--json]
 * 默认路径相对仓库根解析，因此在任意工作目录下都能运行（CI 与本地一致）。
 * 退出码：0 通过；1 存在 error（CI 阻断）。
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatReport, runGate } from './gate.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

const args = process.argv.slice(2);
const getArg = (name: string, fallback: string): string => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const specPath = resolve(repoRoot, getArg('--spec', 'contracts/openapi/dsh-roam.v1.1.yaml'));
const snapshotPath = resolve(repoRoot, getArg('--snapshot', 'contracts/openapi/.contract-snapshot.json'));
const updateSnapshot = args.includes('--update-snapshot');
const asJson = args.includes('--json');

const report = runGate({ specPath, snapshotPath, updateSnapshot });

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${formatReport(report)}\n`);
}

process.exit(report.ok ? 0 : 1);
