/**
 * 11 个工具的输出渲染：每个都要"给人看时说的是人话"。
 *
 * 为什么要有这组用例：
 *   roam_task_discuss / roam_task_thread 曾经把渲染器写成 function renderDiscussion(value)，
 *   而 DSH 的约定是 (args, value)。结果首个参数（工具入参）被当成结果值，
 *   讨论显示成「#? ｜ comment ｜ ? ｜ ?」、时间线显示「0 条」。
 *   当时所有用例都是绿的原因很扎心：**没人真的调过渲染器**，
 *   只断言了源码里有某个字段、schema 里声明了某个字段。
 *
 * 所以这里换个做法：按 DSH 的方式把工具注册起来，拿到每个工具的 output.render，
 * 用"真实形状的结果"调一遍，断言：
 *   1) 不出现占位符（#? / ? ｜ / undefined / NaN / [object Object]）
 *   2) 结果里的关键值真的显示出来了
 *   3) 报错时说的是人话，而不是把错误对象糊在脸上
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const impl = await import(pathToFileURL(join(repo, 'plugins', 'dsh-roam', 'impl', 'v1.js')).href);

/** 造一个假的 ctx，只做一件事：把所有注册的工具收集起来 */
function registerTools() {
  const tools = new Map();
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    events: { on() { return () => {}; } },
    on() { return () => {}; },
    effect() { return () => {}; },
    get() { return undefined; },
  };
  impl.apply(ctx);
  return tools;
}

const tools = registerTools();

/** 渲染器可能返回字符串，也可能返回 [{type:'text',text}]，这里统一成字符串 */
function renderToText(renderer, args, value) {
  const rendered = renderer(args, value);
  if (typeof rendered === 'string') return rendered;
  if (Array.isArray(rendered)) return rendered.map((part) => part?.text ?? '').join('\n');
  return String(rendered ?? '');
}

const PLACEHOLDERS = [
  { pattern: /#\?/, label: '#?' },
  { pattern: /\?\s*｜/, label: '? ｜' },
  { pattern: /\bundefined\b/, label: 'undefined' },
  { pattern: /\bNaN\b/, label: 'NaN' },
  { pattern: /\[object Object\]/, label: '[object Object]' },
  { pattern: /0 条.*还没有人说过话/, label: '把有内容的讨论说成 0 条' },
];

function assertClean(text, label) {
  for (const { pattern, label: name } of PLACEHOLDERS) {
    assert.ok(!pattern.test(text), `${label} 的渲染里出现了占位符 ${name}：\n${text}`);
  }
}

test('注册到了 11 个工具，且每个都声明了 output.render', () => {
  assert.equal(tools.size, 11, `实际注册 ${tools.size} 个：${[...tools.keys()].join(', ')}`);
  for (const [name, definition] of tools) {
    assert.equal(typeof definition.output?.render, 'function', `${name} 没有 output.render`);
    assert.ok(definition.output?.schema, `${name} 没有 output.schema`);
  }
});

/** 每个工具给一份"真实形状"的结果，专门覆盖渲染器读的字段 */
const SAMPLES = {
  roam_task_create: (args) => ({
    taskId: 'task_sample_1',
    title: '样例任务',
    state: 'QUEUED',
    priority: 'high',
    createdAt: '2026-12-31T08:00:00.000Z',
    updatedAt: '2026-12-31T08:00:00.000Z',
    version: 1,
  }),
  roam_task_list: () => ({
    items: [
      { taskId: 'task_a', title: '甲任务', state: 'QUEUED', priority: 'high', updatedAt: '2026-12-31T08:00:00.000Z' },
      { taskId: 'task_b', title: '乙任务', state: 'RUNNING', priority: 'normal', assignee: 'dsh:desktop:tester', updatedAt: '2026-12-31T08:10:00.000Z' },
    ],
    total: 2,
    counts: { QUEUED: 1, RUNNING: 1 },
    board: { mode: 'shared', peer: 'http://172.28.14.18:7788', tenantId: 'tenant-default', remoteCount: 2, localCount: 0, elapsedMs: 12, pages: 1 },
  }),
  roam_task_list_paged: () => ({
    items: [{ taskId: 'task_a', title: '甲任务', state: 'QUEUED', updatedAt: '2026-12-31T08:00:00.000Z' }],
    total: 78,
    counts: { QUEUED: 78 },
    hasMore: true,
    nextCursor: 'cursor_1',
    truncated: true,
  }),
  roam_task_view: () => ({
    taskId: 'task_sample_1',
    title: '样例任务',
    state: 'RUNNING',
    priority: 'normal',
    assignee: 'dsh:desktop:tester',
    goal: '把事做完',
    createdAt: '2026-12-31T08:00:00.000Z',
    updatedAt: '2026-12-31T08:00:00.000Z',
    version: 2,
  }),
  roam_task_claim: () => ({
    taskId: 'task_sample_1',
    title: '样例任务',
    state: 'RUNNING',
    assignee: 'dsh:desktop:tester',
    claimedAt: '2026-12-31T08:00:00.000Z',
    leaseExpiresAt: '2026-12-31T08:05:00.000Z',
  }),
  roam_task_transition: () => ({
    taskId: 'task_sample_1',
    title: '样例任务',
    state: 'COMPLETED',
    from: 'RUNNING',
    updatedAt: '2026-12-31T08:00:00.000Z',
  }),
  roam_task_discuss: () => ({
    taskId: 'task_sample_1',
    entryId: 'tdis_sample_1',
    seq: 7,
    kind: 'comment',
    author: 'dsh:desktop:tester',
    source: 'dsh',
    createdAt: '2026-12-31T08:00:00.000Z',
  }),
  roam_task_thread: () => ({
    taskId: 'task_sample_1',
    count: 2,
    items: [
      { entryId: 'e1', seq: 1, kind: 'comment', author: 'dsh:desktop:tester', source: 'dsh', createdAt: '2026-12-31T08:00:00.000Z', body: '一楼：先做方案' },
      { entryId: 'e2', seq: 2, kind: 'decision', author: 'peer:agent:b', source: 'a2a', createdAt: '2026-12-31T08:10:00.000Z', body: '二楼：就这么定', replyTo: 'e1', replyToSeq: 1 },
    ],
  }),
  roam_task_bind: () => ({
    taskId: 'task_sample_1',
    title: '样例任务',
    state: 'RUNNING',
    assignee: 'dsh:desktop:tester',
  }),
  roam_task_current: () => ({ bound: false }),
  roam_task_current_bound: () => ({
    bound: true,
    binding: { taskId: 'task_sample_1', boundAt: '2026-12-31T08:00:00.000Z' },
    task: { taskId: 'task_sample_1', title: '样例任务', state: 'RUNNING', priority: 'normal', updatedAt: '2026-12-31T08:00:00.000Z' },
  }),
  roam_a2a_delegate: () => ({
    configured: true,
    ok: true,
    peer: 'http://172.28.14.18:7788',
    status: 200,
    items: [{ taskId: 'task_remote_1', title: '对端任务', state: 'QUEUED' }],
  }),
  roam_diagnostics: () => ({
    bundle: { version: '0.1.54', impl: '0.1.54', mode: 'hot' },
    http: { port: 53544, selfCheck: 200 },
    ledger: { tasks: 10, bindings: 1 },
    board: { mode: 'shared', peer: 'http://172.28.14.18:7788', remoteCount: 78, localCount: 0 },
  }),
};

test('每个工具的渲染都不出占位符', () => {
  const checked = [];
  for (const [name, definition] of tools) {
    const sample = SAMPLES[name] ?? SAMPLES.roam_task_view;
    const text = renderToText(definition.output.render, { limit: 20, taskId: 'task_sample_1' }, sample());
    assert.ok(text.trim().length > 0, `${name} 渲染成了空字符串`);
    assertClean(text, name);
    checked.push(name);
  }
  assert.equal(checked.length, 11, `只检查了 ${checked.length} 个工具`);
});

test('讨论：追加成功要说清落在第几楼、谁写的', () => {
  const render = tools.get('roam_task_discuss').output.render;
  const text = renderToText(render, { taskId: 'task_sample_1', body: '写点什么' }, SAMPLES.roam_task_discuss());
  assert.match(text, /task_sample_1/);
  assert.match(text, /#7/);
  assert.match(text, /dsh:desktop:tester/);
});

test('时间线：有条目就说条数、把正文显示出来、标出回复关系', () => {
  const render = tools.get('roam_task_thread').output.render;
  const text = renderToText(render, { taskId: 'task_sample_1' }, SAMPLES.roam_task_thread());
  assert.match(text, /2 条/);
  assert.match(text, /一楼：先做方案/);
  assert.match(text, /二楼：就这么定/);
  assert.match(text, /回应|回复/, `回复关系要显示出来：\n${text}`);
});

test('任务列表：被截断时必须明说还有更多', () => {
  const render = tools.get('roam_task_list').output.render;
  const text = renderToText(render, { limit: 1 }, SAMPLES.roam_task_list_paged());
  assert.match(text, /还有更多/);
  assert.match(text, /78/);
});

test('任务列表：没截断时不要画蛇添足说"还有更多"', () => {
  const render = tools.get('roam_task_list').output.render;
  const text = renderToText(render, { limit: 20 }, SAMPLES.roam_task_list());
  assert.ok(!/还有更多/.test(text), `不该说还有更多：\n${text}`);
});

test('每个工具收到错误时都说人话（不把对象糊脸上）', () => {
  const errors = { code: 'permission_denied', message: '缺少 scope: task.write' };
  for (const [name, definition] of tools) {
    const text = renderToText(definition.output.render, {}, errors);
    assert.ok(text.trim().length > 0, `${name} 的错误渲染是空的`);
    assertClean(text, `${name}（错误分支）`);
    assert.ok(
      /缺少 scope|permission_denied|失败|没法|没写成|没法读取/.test(text),
      `${name} 的错误渲染读起来不像人话：\n${text}`,
    );
  }
});
