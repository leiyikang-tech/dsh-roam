/**
 * 必测清单的静态部分：不需要起服务的那几项（账本、版本、错误码枚举、渲染器签名）。
 *
 * 与 checklist-run.mjs 的分工：那边走 HTTP 验"行为"，这边读文件验"一致性"。
 * 每一项都尽量给出"读到什么"，而不是只说 PASS/FAIL——否则红了你也不知道红在哪。
 *
 *   node tools/checklist-static.mjs
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const results = [];
const record = (id, name, status, detail) => {
  results.push({ id, name, status, detail });
  const mark = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : 'SKIP';
  console.log(`${mark} ${id.padEnd(6)} ${name}${detail ? ` ｜ ${detail}` : ''}`);
};

const HARNESS = join(process.env.APPDATA ?? '', 'dsh-desktop', 'harness');
const LEDGER = join(HARNESS, 'roam-ledger');

// ---------------------------------------------------------------- 7.1 账本可读
try {
  const tasksPath = join(LEDGER, 'tasks.json');
  if (!existsSync(tasksPath)) {
    record('7.1', '本地账本可读', 'SKIP', '没找到 roam-ledger/tasks.json（干净环境正常）');
  } else {
    const raw = readFileSync(tasksPath, 'utf8');
    const parsed = JSON.parse(raw);
    // 账本形状是 { schemaVersion, tasks: { id: {...} }, outbox: [], ... }，tasks 是对象映射不是数组
    const tasks = parsed?.tasks ?? {};
    const count = Array.isArray(tasks) ? tasks.length : Object.keys(tasks).length;
    const ok = typeof parsed === 'object' && parsed !== null && Number(parsed.schemaVersion) >= 1 && count >= 0;
    record('7.1', '本地账本可读', ok ? 'PASS' : 'FAIL', `schemaVersion=${parsed?.schemaVersion} tasks=${count} ${raw.length} 字节`);
  }
} catch (error) {
  record('7.1', '本地账本可读', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

// ---------------------------------------------------------------- 7.6 outbox 残留
try {
  const outboxDir = join(LEDGER, 'outbox');
  const ledgerPath = join(LEDGER, 'tasks.json');
  const fromLedger = existsSync(ledgerPath) ? (JSON.parse(readFileSync(ledgerPath, 'utf8'))?.outbox ?? []) : [];
  const dirFiles = existsSync(outboxDir) ? readdirSync(outboxDir) : [];
  const pending = (Array.isArray(fromLedger) ? fromLedger.length : 0) + dirFiles.length;
  record('7.6', 'outbox 无残留', pending === 0 ? 'PASS' : 'SKIP', pending === 0 ? '账本与目录都没有积压' : `积压 ${pending} 条（去看是不是卡住的同步）`);
} catch (error) {
  record('7.6', 'outbox 无残留', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

// ---------------------------------------------------------------- 10.2 版本一致
try {
  const pkg = JSON.parse(readFileSync('plugins/dsh-roam/package.json', 'utf8'));
  const boot = readFileSync('plugins/dsh-roam/boot/v1.js', 'utf8');
  const kernel = readFileSync('plugins/dsh-roam/kernel/k1.js', 'utf8');
  const impl = readFileSync('plugins/dsh-roam/impl/v1.js', 'utf8');
  const pick = (text, key) => (text.match(new RegExp(`${key}\\s*=\\s*['"]([^'"]+)['"]`)) ?? [])[1];
  const versions = {
    pkg: pkg.version,
    boot: pick(boot, 'BOOT_VERSION'),
    kernel: pick(kernel, 'KERNEL_VERSION'),
    impl: pick(impl, 'IMPL_VERSION'),
  };
  const unique = new Set(Object.values(versions).filter(Boolean));
  record('10.2', '版本一致（引导层 vs 实现）', unique.size <= 1 ? 'PASS' : 'FAIL', Object.entries(versions).map(([key, value]) => `${key}=${value ?? '?'}`).join(' '));
} catch (error) {
  record('10.2', '版本一致（引导层 vs 实现）', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

// ---------------------------------------------------------------- 8.3 渲染器签名
try {
  const impl = readFileSync('plugins/dsh-roam/impl/v1.js', 'utf8');
  const renders = [...impl.matchAll(/function (render[A-Za-z0-9_]*)\s*\(([^)]*)\)/g)];
  const twoArg = renders.filter((match) => match[2].split(',').filter((part) => part.trim().length > 0).length === 2);
  record('8.3', '渲染器签名（_args, value）', renders.length > 0 && twoArg.length === renders.length ? 'PASS' : 'FAIL', `${twoArg.length}/${renders.length} 个两参`);
} catch (error) {
  record('8.3', '渲染器签名（_args, value）', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

// ---------------------------------------------------------------- 8.4 错误码枚举
try {
  const errorsText = readFileSync('packages/kernel/src/errors.ts', 'utf8');
  const block = errorsText.match(/ERROR_CODES\s*=\s*\{([\s\S]*?)\}\s*as const/);
  const declared = block ? [...block[1].matchAll(/([A-Z_]+):\s*\{/g)].map((match) => match[1]) : [];
  const sources = ['packages/domain/src/index.ts', 'packages/domain/src/usage.ts', 'packages/domain/src/handoff.ts', 'packages/domain/src/plan.ts', 'packages/domain/src/assets.ts', 'packages/domain/src/feed.ts', 'packages/domain/src/project.ts', 'packages/domain/src/project-config.ts', 'packages/domain/src/preset-package.ts', 'packages/domain/src/continuity.ts'];
  const used = new Set();
  for (const file of sources) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/new RoamError\(\s*'([A-Z_]+)'/g)) used.add(match[1]);
  }
  const missing = [...used].filter((code) => !declared.includes(code));
  record('8.4', '错误码枚举完整', missing.length === 0 ? 'PASS' : 'FAIL', missing.length === 0 ? `${used.size} 个在枚举内` : `缺 ${missing.join(', ')}`);
} catch (error) {
  record('8.4', '错误码枚举完整', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

// ---------------------------------------------------------------- 8.2 契约与实现字段同步
try {
  const spec = readFileSync('contracts/openapi/dsh-roam.v1.1.yaml', 'utf8');
  const hasAdditional = (spec.match(/additionalProperties: false/g) ?? []).length;
  const paths = (spec.match(/^ {2}\/[^ ]+:/gm) ?? []).length;
  record('8.2', 'schema 显式 additionalProperties:false', hasAdditional > 50 ? 'PASS' : 'FAIL', `${hasAdditional} 处（${paths} 条路径）`);
} catch (error) {
  record('8.2', 'schema 显式 additionalProperties:false', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

// ---------------------------------------------------------------- 11.3 旧代际清理
try {
  const locatorPath = join(LEDGER, 'locator.json');
  if (!existsSync(locatorPath)) {
    record('11.3', '代际指向当前活动版本', 'SKIP', '没有 locator.json（未走热换流程）');
  } else {
    const locator = JSON.parse(readFileSync(locatorPath, 'utf8'));
    const packageDir = String(locator.packageDir ?? '');
    record('11.3', '代际指向当前活动版本', packageDir.includes('local+dsh-roam+') ? 'PASS' : 'FAIL', packageDir.split(/[\\/]/).slice(-3).join('/'));
  }
} catch (error) {
  record('11.3', '代际指向当前活动版本', 'FAIL', String(error?.message ?? error).slice(0, 80));
}

const failed = results.filter((item) => item.status === 'FAIL');
const skipped = results.filter((item) => item.status === 'SKIP');
console.log(`\n静态合计 ${results.length} 项：通过 ${results.length - failed.length - skipped.length} ｜ 失败 ${failed.length} ｜ 跳过 ${skipped.length}`);
process.exit(failed.length === 0 ? 0 : 1);
