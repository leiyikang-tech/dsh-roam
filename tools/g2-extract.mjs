/**
 * 从 app.asar 里按特征串切出一段文本，写到 .g2/ 下（该目录不入库）。
 *
 *   node tools/g2-extract.mjs "<锚点字符串>" [--before=200] [--length=30000] [--out=session]
 *   node tools/g2-extract.mjs "<锚点>" --list        // 只报命中偏移
 *
 * asar 里每个文件的内容是连续的，所以从锚点往后切一大段，通常就是一个完整文档。
 * 这里不解析 asar 头部索引——那份 9MB 的 JSON 在这台机器上解析会卡死。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const ASAR = 'D:/Users/Ja093188/AppData/Local/DSH Desktop/resources/app.asar';

const argv = process.argv.slice(2);
const anchor = argv.find((arg) => !arg.startsWith('--'));
if (!anchor) {
  console.error('用法: node tools/g2-extract.mjs "<锚点>" [--before=200] [--length=30000] [--out=name] [--list]');
  process.exit(2);
}

const flag = (name, fallback) => {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const before = Number(flag('before', '200'));
const length = Number(flag('length', '30000'));
const out = flag('out', 'slice');
const listOnly = argv.includes('--list');

const text = readFileSync(ASAR).toString('utf8');
const offsets = [];
let from = 0;
let index = -1;
while ((index = text.indexOf(anchor, from)) !== -1 && offsets.length < 20) {
  offsets.push(index);
  from = index + anchor.length;
}

console.log(`锚点 "${anchor}" 命中 ${offsets.length} 处: ${offsets.join(', ')}`);
if (listOnly || offsets.length === 0) process.exit(0);

const start = Math.max(0, offsets[0] - before);
const slice = text.slice(start, start + length);
mkdirSync('.g2', { recursive: true });
const path = `.g2/${out}.txt`;
writeFileSync(path, slice, 'utf8');
console.log(`已写出 ${path}（${slice.length} 字符，起点 ${start}）`);
