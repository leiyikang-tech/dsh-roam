/**
 * 渲染器签名：DSH 的 output.render 约定是 (args, value)。
 *
 * 踩过的坑：renderDiscussion / renderThread 只声明了一个参数，
 * 结果第一个入参（工具入参）被当成结果值 → 讨论显示成 "#? ｜ comment ｜ ? ｜ ?"，
 * 时间线显示"0 条"。写进去是成功的，只是显示全是问号，最难查。
 *
 * 两条防线：
 *   1) 静态：所有被 output.render 引用的渲染器，声明必须有两个参数
 *   2) 行为：真的用 (args, value) 调一遍，断言显示里带上了真实值、不含占位问号
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const implPath = join(repo, 'plugins', 'dsh-roam', 'impl', 'v1.js');
const source = readFileSync(implPath, 'utf8');

test('被 output.render 引用的渲染器都声明了两个参数 (args, value)', () => {
  const referenced = [...source.matchAll(/render:\s*([A-Za-z_$][\w$]*)/g)].map((match) => match[1]);
  const named = [...new Set(referenced)];
  assert.ok(named.length > 0, '应当至少有一个具名渲染器');

  const offenders = [];
  for (const name of named) {
    const declaration = new RegExp(`function\\s+${name}\\s*\\(([^)]*)\\)`).exec(source);
    if (!declaration) {
      // 可能是 const 箭头函数，也检查一遍
      const arrow = new RegExp(`const\\s+${name}\\s*=\\s*\\(([^)]*)\\)\\s*=>`).exec(source);
      if (!arrow) {
        offenders.push(`${name}（找不到定义）`);
        continue;
      }
      const params = arrow[1].split(',').map((item) => item.trim()).filter(Boolean);
      if (params.length !== 2) offenders.push(`${name}（箭头函数 ${params.length} 个参数）`);
      continue;
    }
    const params = declaration[1].split(',').map((item) => item.trim()).filter(Boolean);
    if (params.length !== 2) offenders.push(`${name}（${params.length} 个参数）`);
  }
  assert.deepEqual(offenders, [], `这些渲染器签名不对：${offenders.join('、')}`);
});

test('讨论与时间线的渲染器：按 (args, value) 调用能显示真实值', async () => {
  const impl = await import(pathToFileURL(implPath).href);
  const renderers = impl.__renderers;
  assert.ok(renderers, 'impl 需要导出 __renderers 供测试调用');

  const args = { taskId: 'task_demo', body: '写进去的内容' };
  const discussion = renderers.renderDiscussion(args, {
    taskId: 'task_demo',
    seq: 7,
    kind: 'comment',
    author: 'dsh:desktop:tester',
    createdAt: '2026-12-31T08:00:00.000Z',
  });
  const discussText = discussion.map((part) => part.text).join('\n');
  assert.match(discussText, /task_demo/);
  assert.match(discussText, /#7/);
  assert.ok(!discussText.includes('#?'), `不该出现占位问号：${discussText}`);

  const thread = renderers.renderThread(args, {
    taskId: 'task_demo',
    items: [
      {
        seq: 1,
        kind: 'comment',
        author: 'dsh:desktop:tester',
        source: 'dsh',
        createdAt: '2026-12-31T08:00:00.000Z',
        body: '一楼',
      },
    ],
  });
  const threadText = thread.map((part) => part.text).join('\n');
  assert.match(threadText, /（1 条）/);
  assert.match(threadText, /一楼/);
  assert.ok(!threadText.includes('0 条'), `条目不该被吞：${threadText}`);
});

test('渲染器仍能显示错误：收到 { code, message } 时说人话', async () => {
  const impl = await import(pathToFileURL(implPath).href);
  const renderers = impl.__renderers;
  const failure = { code: 'PERMISSION_DENIED', message: '缺少 scope: task.write' };
  const discussion = renderers.renderDiscussion({}, failure);
  assert.match(discussion[0].text, /PERMISSION_DENIED|缺少 scope/);
  const thread = renderers.renderThread({}, failure);
  assert.match(thread[0].text, /PERMISSION_DENIED|缺少 scope/);
});
