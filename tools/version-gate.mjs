/**
 * 版本门禁：成熟之前不许出现 1.x，也不许各包版本打架。
 *
 *   node tools/version-gate.mjs
 *   node tools/version-gate.mjs --set 0.1.1     # 升补丁号（唯一允许的升法）
 *
 * 规则见 docs/versioning.md：
 *   - 阶段是 0.x，用户没点头不升 minor，绝不出现 0.1.0；
 *   - 所有 package.json 必须同一个版本号；
 *   - 代码里的内部版本常量（stub / kernel / boot / impl）必须与之一致。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONSTANTS = [
  ['plugins/dsh-roam/index.js', /export const KERNEL_ENTRY = '([^']*)';/],
  ['plugins/dsh-roam/kernel/k1.js', /export const KERNEL_VERSION = '([^']*)';/],
  ['plugins/dsh-roam/boot/v1.js', /export const BOOTSTRAP_VERSION = '([^']*)';/],
  ['plugins/dsh-roam/impl/v1.js', /export const IMPL_VERSION = '([^']*)';/],
  // 服务端版本常量也要跟版本走，否则 /health 与插件版本对不上
  ['apps/roam-api/src/server.ts', /const ROAM_SERVICE_VERSION = process\.env\.ROAM_VERSION \?\? '([^']*)'/],
];

const setIndex = process.argv.indexOf('--set');
const target = setIndex >= 0 ? process.argv[setIndex + 1] : null;

const packageFiles = [];
const walk = (dir, depth) => {
  if (depth > 2) return;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, depth + 1);
    else if (entry === 'package.json') packageFiles.push(path);
  }
};
walk(root, 0);

const problems = [];

if (target) {
  if (!/^0\.\d+\.\d+$/.test(target)) {
    console.log(`✖ 只接受 0.x.y 形式的版本号（成熟前不许出现 1.x）：${target}`);
    process.exit(1);
  }
  const current = JSON.parse(readFileSync(packageFiles[0], 'utf8')).version;
  const [curMinor, curPatch] = current.split('.').slice(1).map(Number);
  const [newMinor, newPatch] = target.split('.').slice(1).map(Number);
  if (newMinor !== curMinor) {
    console.log(`✖ 升 minor 需要用户明确指示（${current} → ${target}）；没有指示只能升补丁号`);
    process.exit(1);
  }
  if (newPatch !== curPatch + 1) {
    console.log(`✖ 一次只能升一个补丁号（${current} → ${target}）`);
    process.exit(1);
  }
  for (const file of packageFiles) {
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    pkg.version = target;
    writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }
  for (const [file, pattern] of CONSTANTS) {
    const path = join(root, file);
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.replace(pattern, (match, value) => match.replace(value, target)), 'utf8');
  }
  console.log(`版本已升到 ${target}（${packageFiles.length} 个 package.json + ${CONSTANTS.length} 处内部常量）`);
}

const versions = new Map();
for (const file of packageFiles) {
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  versions.set(file.replace(root + '/', ''), pkg.version);
}

const distinct = new Set(versions.values());
if (distinct.size !== 1) problems.push(`各包版本不一致：${[...versions].map(([f, v]) => `${f}@${v}`).join(', ')}`);

const version = [...distinct][0] ?? '0.0.0';
if (!version.startsWith('0.')) problems.push(`版本号必须以 0. 开头（成熟前禁止 1.x），当前 ${version}`);

for (const [file, pattern] of CONSTANTS) {
  const text = readFileSync(join(root, file), 'utf8');
  const match = text.match(pattern);
  if (!match) problems.push(`${file} 里找不到内部版本常量`);
  else if (match[1] !== version) problems.push(`${file} 内部常量 ${match[1]} 与 package.json ${version} 不一致`);
}

if (problems.length > 0) {
  console.log('✖ 版本门禁未通过：');
  for (const problem of problems) console.log('   -', problem);
  process.exit(1);
}

console.log(`✔ 版本门禁通过：${version}（${packageFiles.length} 个包 + ${CONSTANTS.length} 处内部常量一致，0.x 阶段）`);
