/**
 * 面板渲染与交互测试（不需要浏览器、不需要宿主 token）。
 *
 * 给 client.js 一个极简 React 桩（useState / useEffect / createElement），
 * 用真实组件逻辑渲染成 JSON 树，再触发 onClick 验证展开/收起。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 账本路径按 DSH_HOME 解析：不给临时目录的话，测试会写进真实的 ~/.dsh/roam-ledger，
// 并行跑时还会互相覆盖（2026-12-28 的偶发失败就是这么来的）。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-panel-'));

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'client.js');

function createReactStub() {
  let hooks = [];
  let cursor = 0;
  let rerender = () => {};
  const ranEffects = new Set();

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
      const set = (next) => {
        const value = typeof next === 'function' ? next(hooks[index]) : next;
        if (Object.is(value, hooks[index])) return;
        hooks[index] = value;
        rerender();
      };
      return [hooks[index], set];
    },
    useEffect(fn) {
      const index = cursor++;
      if (ranEffects.has(index)) return;
      ranEffects.add(index);
      fn();
    },
    beginRender() {
      // 只重置游标：hooks 数组要跨渲染保留，否则 setState 永远读不到上次的值
      cursor = 0;
    },
    onRerender(fn) {
      rerender = fn;
    },
    resetEffects() {
      ranEffects.clear();
    },
  };
  return React;
}

function flat(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (Array.isArray(node)) {
    for (const child of node) flat(child, out);
    return out;
  }
  if (typeof node === 'string' || typeof node === 'number') {
    out.push({ type: '#text', text: String(node), props: {} });
    return out;
  }
  out.push({ type: node.type, props: node.props, text: null });
  for (const child of node.children ?? []) flat(child, out);
  return out;
}

/** 直接返回原始节点（保留 children），用于取文本与触发 onClick */
function nodes(node, testId, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (Array.isArray(node)) {
    for (const child of node) nodes(child, testId, out);
    return out;
  }
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (node.props?.['data-testid'] === testId) out.push(node);
  for (const child of node.children ?? []) nodes(child, testId, out);
  return out;
}
/** 直接从原始渲染树收集文本（flat() 只保留 type/props，丢了 children） */
function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join(' ');
}

const tasksPayload = (items) => ({
  ok: true,
  status: 200,
  async json() {
    return { data: { items } };
  },
});

const sampleTasks = [
  { taskId: 'task_1', title: '写竞品分析', state: 'RUNNING', goal: '产出 3 家对比', updatedAt: '2026-12-27T10:00:00.000Z' },
  { taskId: 'task_2', title: '等法务确认', state: 'WAITING', goal: '等张律师回复', updatedAt: '2026-12-27T09:00:00.000Z' },
  { taskId: 'task_3', title: '已完成的事', state: 'COMPLETED', goal: '历史', updatedAt: '2026-12-26T09:00:00.000Z' },
  { taskId: 'task_4', title: '第四条不该出现', state: 'QUEUED', goal: 'x', updatedAt: '2026-12-26T08:00:00.000Z' },
];

/** 载入 client.js，挂载面板，返回可控的渲染器 */
async function mountPanel({ fetchImpl = async () => tasksPayload(sampleTasks), registerThrows = false } = {}) {
  const React = createReactStub();
  let plugin = null;

  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        plugin = def.factory((name) => {
          if (name === 'react') return React;
          throw new Error(`未提供的模块：${name}`);
        });
      },
    },
  };
  globalThis.fetch = fetchImpl;

  // 复制到临时文件再 import：data: URL 在不同 node 版本行为不一致，文件 URL 更稳
  const { mkdtempSync, writeFileSync: writeTemp } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'roam-panel-'));
  const copy = join(dir, 'client.mjs');
  writeTemp(copy, readFileSync(clientPath, 'utf8'), 'utf8');
  await import(pathToFileURL(copy).href + '?' + Date.now());
  assert.ok(plugin, 'client.js 应通过 __ModuleLoader__.load 注册自己');

  let Component = null;
  const slots = {
    inject(_name, factory) {
      factory();
    },
    register(_meta, Registered) {
      if (registerThrows) throw new Error('槽位不可用');
      Component = Registered;
      return {};
    },
  };
  plugin.apply({ slots });

  if (!Component) {
    // 注册失败的分支：没有组件可渲染，只验证不抛错、有告警
    return { React, render: () => null, tree: () => null, click: () => null };
  }

  const render = () => {
    React.beginRender();
    return Component({});
  };

  React.onRerender(() => {
    render();
  });

  let tree = render();
  // 等 effect 里的 fetch 落地并触发一次重渲染
  await new Promise((resolve) => setTimeout(resolve, 30));
  tree = render();

  return {
    React,
    render,
    tree: () => (render(), (tree = render())),
    click(testId, index = 0) {
      const target = nodes(render(), testId)[index];
      assert.ok(target?.props?.onClick, `${testId} 应可点击`);
      target.props.onClick();
      return render();
    },
  };
}

test('面板：渲染三行，按"进行中优先"排序', async () => {
  const panel = await mountPanel();
  const tree = panel.render();

  const dock = nodes(tree, 'roam-dock');
  assert.equal(dock.length, 1, '应渲染一个面板容器');

  const text = textOf(dock[0]);
  assert.match(text, /Roam 任务/);
  assert.match(text, /2 进行中 \/ 4 总/);
  assert.match(text, /写竞品分析/);
  assert.match(text, /等法务确认/);
  assert.doesNotMatch(text, /第四条不该出现/, '进行中优先时不应显示第 4 条');
  assert.equal(nodes(tree, 'roam-task-row').length, 2, '有进行中任务时只展示进行中（2 条）');
});

test('面板：点击任务行展开详情，再点收起', async () => {
  const panel = await mountPanel();

  let tree = panel.render();
  assert.equal(nodes(tree, 'roam-task-detail').length, 0, '默认不展开');

  tree = panel.click('roam-task-row', 0);
  const details = nodes(tree, 'roam-task-detail');
  assert.equal(details.length, 1, '展开后应出现详情块');
  assert.match(textOf(details[0]), /产出 3 家对比/, '详情里应有目标');

  tree = panel.click('roam-task-row', 0);
  assert.equal(nodes(tree, 'roam-task-detail').length, 0, '再点应收起');
});

test('面板：同一时刻只展开一个', async () => {
  const panel = await mountPanel();

  let tree = panel.click('roam-task-row', 0);
  assert.equal(nodes(tree, 'roam-task-detail').length, 1);

  tree = panel.click('roam-task-row', 1);
  const details = nodes(tree, 'roam-task-detail');
  assert.equal(details.length, 1, '仍然只有一个详情块');
  assert.match(textOf(details[0]), /等张律师回复/, '应切到第二行');
});

test('面板：读取失败显示离线，而不是空白', async () => {
  const panel = await mountPanel({
    fetchImpl: async () => {
      throw new Error('boom');
    },
  });
  const text = textOf(nodes(panel.render(), 'roam-dock')[0]);
  assert.match(text, /离线/);
  assert.match(text, /读取失败/);
});

test('面板：注册失败不抛错（槽位不可用时只告警）', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await mountPanel({ registerThrows: true });
  } finally {
    console.warn = original;
  }
  assert.ok(warnings.some((line) => line.includes('任务面板注册失败')), '应有告警而不是静默');
});

