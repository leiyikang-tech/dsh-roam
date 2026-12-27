/**
 * 版本归一：把仓库里所有 package.json 的 version 统一成 0.1.0，
 * 并把代码里的内部版本常量（stub / kernel / boot / impl）对齐。
 *
 * 规则（见 docs/versioning.md）：成熟之前永远是 0.x，只有补丁号在用户指示下递增。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'D:/work/dsh-roam';
const TARGET = '0.1.0';

const packageFiles = [];
const walk = (dir, depth) => {
  if (depth > 2) return;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, depth + 1);
    else if (entry === 'package.json') packageFiles.push(path);
  }
};
walk(ROOT, 0);

for (const file of packageFiles) {
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  const before = pkg.version;
  if (before === TARGET) continue;
  pkg.version = TARGET;
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  console.log(`${file.replace(ROOT + '/', '')}: ${before} → ${TARGET}`);
}

const constants = [
  ['plugins/dsh-roam/index.js', /export const KERNEL_ENTRY = '[^']*';/, `export const KERNEL_ENTRY = '${TARGET}';`],
  ['plugins/dsh-roam/kernel/k1.js', /export const KERNEL_VERSION = '[^']*';/, `export const KERNEL_VERSION = '${TARGET}';`],
  ['plugins/dsh-roam/boot/v1.js', /export const BOOTSTRAP_VERSION = '[^']*';/, `export const BOOTSTRAP_VERSION = '${TARGET}';`],
  ['plugins/dsh-roam/impl/v1.js', /export const IMPL_VERSION = '[^']*';/, `export const IMPL_VERSION = '${TARGET}';`],
];

for (const [file, pattern, replacement] of constants) {
  const path = join(ROOT, file);
  const text = readFileSync(path, 'utf8');
  const next = text.replace(pattern, replacement);
  if (next !== text) {
    writeFileSync(path, next, 'utf8');
    console.log(`${file}: 内部版本常量 → ${TARGET}`);
  }
}

console.log(`\n完成：${packageFiles.length} 个 package.json 已对齐到 ${TARGET}`);
