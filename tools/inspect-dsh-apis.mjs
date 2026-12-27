/**
 * 在 DSH 安装包里查三件事（只读）：
 *   1. 工具注册是否返回可释放的句柄
 *   2. webServer 路由重复注册会怎样
 *   3. tools/pre-execute 钩子的注册是否可撤销
 */
import { readFileSync } from 'node:fs';

const asar = 'D:/Users/Ja093188/AppData/Local/DSH Desktop/resources/app.asar';
const text = readFileSync(asar, 'utf8');

const report = (label, needle, before = 400, after = 700) => {
  const index = text.indexOf(needle);
  console.log(`\n=== ${label}（${needle}）=> ${index}`);
  if (index < 0) return;
  console.log(text.slice(Math.max(0, index - before), index + after).replace(/\s+/g, ' ').slice(0, 900));
};

report('工具注册实现', 'registerTool(');
report('工具服务注册', 'class ToolRegistry');
report('路由重复注册', 'already registered');
report('webServer register', 'register(route');
report('钩子注册', 'tools/pre-execute');
