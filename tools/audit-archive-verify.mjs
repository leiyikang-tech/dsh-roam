// 离线校验归档文件：不连服务，只看文件本身
//
// 用法：
//   node tools/audit-archive-verify.mjs dist/audit-archive/audit-tenant-default.jsonl
//   node tools/audit-archive-verify.mjs <file> --sha256 <期望的整文件哈希>
//
// 校验两件事：
//   1) 整文件 sha256 是否等于给定值（不给就只打印）
//   2) 逐条重算 hash 字段，并检查 prevHash 是否首尾相接

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith('--'));
const shaIndex = args.indexOf('--sha256');
const expected = shaIndex >= 0 ? args[shaIndex + 1] : undefined;

if (!file) {
  console.error('用法: node tools/audit-archive-verify.mjs <file.jsonl> [--sha256 <hex>]');
  process.exit(2);
}

const canonicalize = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
};

const auditHash = (payload) => createHash('sha256').update(canonicalize(payload)).digest('hex');

const content = readFileSync(file);
const actual = createHash('sha256').update(content).digest('hex');
const lines = content.toString('utf8').split('\n').filter((line) => line.trim().length > 0);

let chainOk = true;
let brokenAt = null;
let prevHash = null;
let firstSeq = null;
let lastSeq = null;

for (const [index, line] of lines.entries()) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch (error) {
    chainOk = false;
    brokenAt = `第 ${index + 1} 行不是合法 JSON：${error.message}`;
    break;
  }
  const { hash, eventId, ...rest } = entry;
  const recomputed = auditHash(rest);
  if (recomputed !== hash) {
    chainOk = false;
    brokenAt = `#${entry.seq} 内容被改过（重算 ${recomputed.slice(0, 12)}… ≠ 记录 ${String(hash).slice(0, 12)}…）`;
    break;
  }
  if (prevHash !== null && entry.prevHash !== prevHash) {
    chainOk = false;
    brokenAt = `#${entry.seq} 的 prevHash 接不上前一条`;
    break;
  }
  prevHash = hash;
  if (firstSeq === null) firstSeq = entry.seq;
  lastSeq = entry.seq;
}

console.log(`文件      ${file}（${(statSync(file).size / 1024).toFixed(1)} KB）`);
console.log(`条目      ${lines.length} 条${firstSeq !== null ? `（#${firstSeq} → #${lastSeq}）` : ''}`);
console.log(`整文件哈希 ${actual}`);
if (expected) {
  console.log(`期望哈希   ${expected}`);
  console.log(`哈希比对   ${actual === expected ? '一致' : '不一致 ← 文件被改动过'}`);
} else {
  console.log('哈希比对   未提供期望值（只打印，不判定）');
}
console.log(`链内校验   ${chainOk ? '通过（每条 hash 与 prevHash 都能对上）' : `失败：${brokenAt}`}`);

const ok = chainOk && (!expected || actual === expected);
process.exit(ok ? 0 : 1);
