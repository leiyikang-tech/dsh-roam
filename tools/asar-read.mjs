/**
 * 从 app.asar 里取出指定文件（只读，不落地到磁盘，直接打印）。
 * 用法：node tools/asar-read.mjs node_modules/@deepseek-ai/cordis-plugin-hmr/lib/index.js [字节数]
 */
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';

const asar = 'D:/Users/Ja093188/AppData/Local/DSH Desktop/resources/app.asar';
const target = process.argv[2];
const limit = Number(process.argv[3] ?? 4000);

const fd = openSync(asar, 'r');
const size = fstatSync(fd).size;

// 标准 asar 头：4 x uint32（4, headerSize, jsonSize, jsonLen）+ JSON
const preamble = Buffer.alloc(16);
readSync(fd, preamble, 0, 16, 0);
const jsonSize = preamble.readUInt32LE(8);
const headerBuf = Buffer.alloc(jsonSize);
readSync(fd, headerBuf, 0, jsonSize, 16);
const header = JSON.parse(headerBuf.toString('utf8'));
const dataStart = 16 + jsonSize;

function find(node, path) {
  if (!node?.files) return null;
  const [head, ...rest] = path;
  const child = node.files[head];
  if (!child) return null;
  if (rest.length === 0) return child;
  return find(child, rest);
}

const entry = find(header, target.split('/'));
if (!entry?.offset) {
  console.log('没有找到文件，或不是普通文件：', target);
  closeSync(fd);
  process.exit(1);
}

const length = Math.min(entry.size, limit);
const buf = Buffer.alloc(length);
readSync(fd, buf, 0, length, dataStart + Number(entry.offset));
closeSync(fd);
console.log(`// ${target}  size=${entry.size}  显示前 ${length} 字节`);
console.log(buf.toString('utf8'));
