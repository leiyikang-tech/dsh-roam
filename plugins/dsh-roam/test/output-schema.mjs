// 渲染器读到什么，schema 就必须声明什么
//
// 这一类的坑很隐蔽：工具跑成功、数据也写进去了，只是渲染前字段被裁掉，
// 界面显示成 "#? ｜ comment ｜ ? ｜ ?"，看起来像"没写进去"。
// 这里用静态检查兜住：render 里读到的顶层字段，schema 必须声明。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const source = readFileSync(join(repo, 'plugins', 'dsh-roam', 'impl', 'v1.js'), 'utf8');

const toolBlock = (name) => {
  const start = source.indexOf(`name: '${name}'`);
  assert.ok(start > 0, `找不到工具定义：${name}`);
  const end = source.indexOf('presentCall:', start);
  return source.slice(start, end);
};

test('discuss / thread 不再用"空 schema"（那样渲染前字段会被裁掉）', () => {
  for (const name of ['roam_task_discuss', 'roam_task_thread']) {
    const block = toolBlock(name);
    assert.ok(
      !block.includes("schema: { type: 'object', additionalProperties: true }"),
      `${name} 又写回了没有 properties 的空 schema`,
    );
    assert.match(block, /schema: (DISCUSS|THREAD)_OUTPUT/, `${name} 应该用显式输出 schema`);
  }
});

test('讨论的输出 schema 声明了渲染器要读的每个字段', () => {
  for (const field of ['entryId', 'taskId', 'seq', 'kind', 'author', 'createdAt']) {
    assert.ok(
      source.includes(`${field}: { type:`) && source.includes('const DISCUSSION_SCHEMA'),
      `DISCUSSION_SCHEMA 缺字段：${field}`,
    );
  }
  const block = source.slice(source.indexOf('const DISCUSSION_SCHEMA'), source.indexOf('const THREAD_ITEM_SCHEMA'));
  for (const field of ['entryId', 'taskId', 'seq', 'kind', 'author', 'createdAt']) {
    assert.match(block, new RegExp(`${field}: \\{ type:`), `讨论 schema 缺 ${field}`);
  }
});

test('时间线的输出 schema 声明了 items 与条目字段', () => {
  const block = source.slice(source.indexOf('const THREAD_ITEM_SCHEMA'), source.indexOf('const DISCUSS_OUTPUT'));
  for (const field of ['entryId', 'seq', 'kind', 'author', 'source', 'deviceId', 'body', 'createdAt']) {
    assert.match(block, new RegExp(`${field}: \\{ type:`), `时间线条目 schema 缺 ${field}`);
  }
  const threadBlock = source.slice(source.indexOf('const THREAD_SCHEMA'), source.indexOf('const DISCUSS_OUTPUT'));
  assert.match(threadBlock, /items: \{ type: 'array'/, '时间线 schema 必须声明 items 数组');
});

test('错误形状声明了 controlPlaneFailure（422 会带它）', () => {
  const block = source.slice(source.indexOf('const errorSchema'), source.indexOf('const TASK_OUTPUT'));
  assert.match(block, /controlPlaneFailure: \{ type: 'object'/, 'errorSchema 缺 controlPlaneFailure');
});

test('没有工具再用"没有 properties 的对象"当输出 schema', () => {
  const offenders = [...source.matchAll(/output: \{ schema: \{ type: 'object', additionalProperties: true \}/g)];
  assert.equal(offenders.length, 0, `还有 ${offenders.length} 个工具用空 schema`);
});
