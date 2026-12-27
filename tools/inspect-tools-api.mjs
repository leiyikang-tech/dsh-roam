import { readFileSync } from 'node:fs';

const asar = 'D:/Users/Ja093188/AppData/Local/DSH Desktop/resources/app.asar';
const text = readFileSync(asar, 'utf8');

const show = (label, needle, before = 200, after = 900) => {
  let index = -1;
  let from = 0;
  let count = 0;
  const hits = [];
  while ((index = text.indexOf(needle, from)) !== -1 && count < 3) {
    hits.push(index);
    from = index + needle.length;
    count += 1;
  }
  console.log(`\n=== ${label}（${needle}）命中 ${hits.length} 处`);
  for (const hit of hits) {
    console.log('--- offset', hit);
    console.log(text.slice(Math.max(0, hit - before), hit + after).replace(/\s+/g, ' ').slice(0, 800));
  }
};

show('工具服务文档', 'The service `Tools`', 100, 700);
show('tools.register 返回值', 'ctx.tools.register(', 60, 200);
show('工具注册去重/可撤销', 'tool name', 100, 400);
