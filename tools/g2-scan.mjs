/**
 * G2 核验扫描器：在安装包（app.asar）里找 DSH 的扩展点证据。
 *
 *   node tools/g2-scan.mjs <needle> [needle...] [--context=600] [--max=3]
 *
 * 只读，不修改任何东西。输出：命中偏移 + 去换行后的源码片段。
 * 目的是给核验表提供"文件/符号/结论"这类可复核的证据，而不是靠记忆或猜测。
 */
import { readFileSync } from 'node:fs';

const ASAR = 'D:/Users/Ja093188/AppData/Local/DSH Desktop/resources/app.asar';

const args = process.argv.slice(2);
const flags = new Map();
const needles = [];
for (const arg of args) {
  if (arg.startsWith('--')) {
    const [key, value] = arg.slice(2).split('=');
    flags.set(key, value ?? 'true');
  } else {
    needles.push(arg);
  }
}

const context = Number(flags.get('context') ?? 500);
const max = Number(flags.get('max') ?? 3);

const buffer = readFileSync(ASAR);
const text = buffer.toString('utf8');

console.log(`# app.asar 大小 ${(buffer.length / 1024 / 1024).toFixed(1)}MB，扫描 ${needles.length} 个特征串\n`);

for (const needle of needles) {
  const hits = [];
  let from = 0;
  let index = -1;
  while ((index = text.indexOf(needle, from)) !== -1 && hits.length < max) {
    hits.push(index);
    from = index + needle.length;
  }

  console.log(`\n## ${needle} —— ${hits.length} 处`);
  for (const hit of hits) {
    const slice = text.slice(Math.max(0, hit - context), hit + context);
    const cleaned = slice.replace(/\s+/g, ' ').trim();
    console.log(`--- offset ${hit}`);
    console.log(cleaned.length > context * 1.6 ? `${cleaned.slice(0, context * 1.6)}…` : cleaned);
  }
}
