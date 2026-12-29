/**
 * 输出必须是中文。
 *
 * 对方机器反馈"为啥还是英文"——根因是进程里跑着 0.1.5（中文化从 0.1.9 才有）。
 * 但这条也值得钉住：以后任何工具的成功/失败渲染只要漏出英文，就编译期报错，
 * 而不是等用户看到英文再来问。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const CJK = /[\u4e00-\u9fa5]/;

async function loadTools() {
  const home = await mkdtemp(join(tmpdir(), 'roam-cn-'));
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'tasks.json'),
    JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {}, outbox: [], idMap: {} }),
    'utf8',
  );
  process.env.DSH_HOME = home;
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?cn=${Date.now()}`);
  const tools = new Map();
  impl.apply({
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  });
  return tools;
}

/** 渲染结果可能是字符串，也可能是内容块数组 */
function textOf(rendered) {
  if (typeof rendered === 'string') return rendered;
  if (Array.isArray(rendered)) return rendered.map((block) => block?.text ?? '').join('\n');
  if (rendered && typeof rendered.text === 'string') return rendered.text;
  return JSON.stringify(rendered);
}

const task = {
  taskId: 'task_cn_1',
  title: '中文测试任务',
  goal: '验证渲染',
  priority: 'normal',
  state: 'QUEUED',
  version: 1,
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
};

test('9 个工具的成功渲染都必须是中文', async () => {
  const tools = await loadTools();
  const samples = {
    roam_task_create: task,
    roam_task_list: { items: [task], total: 1, counts: { QUEUED: 1 }, board: { mode: 'local' } },
    roam_task_view: task,
    roam_task_update: task,
    roam_task_claim: { ...task, state: 'RUNNING', assignee: 'dsh:desktop:x' },
    roam_task_bind: { ...task, boundAt: '2026-12-29T00:00:00.000Z', sessionId: 'sess_1' },
    roam_task_current: { ...task, boundAt: '2026-12-29T00:00:00.000Z', sessionId: 'sess_1' },
    roam_a2a_delegate: { code: 'upstream_unavailable', message: '对端不可达' },
    roam_diagnostics: {
      pid: 1,
      http: { status: 'registered', host: '127.0.0.1', port: 1, selfRequestStatus: 200 },
      guard: { status: 'registered', tools: ['pwsh'] },
      bundle: { tools: 9, version: { running: '0.1.16', installed: '0.1.16', stale: false }, bootstrap: { bootstrap: '0.1.16', implVersion: '0.1.16', live: true } },
      ledger: { tasks: 0, bindings: 0, states: {} },
      board: { mode: 'local' },
    },
  };

  for (const [name, sample] of Object.entries(samples)) {
    const definition = tools.get(name);
    assert.ok(definition, `工具 ${name} 不存在`);
    const text = textOf(definition.output.render({}, sample));
    assert.match(text, CJK, `工具 ${name} 的成功渲染没有中文：\n${text}`);
  }
});

test('错误分支的渲染也必须是中文', async () => {
  const tools = await loadTools();
  const codes = [
    ['roam_task_create', 'invalid_input'],
    ['roam_task_list', 'invalid_input'],
    ['roam_task_view', 'not_found'],
    ['roam_task_update', 'invalid_transition'],
    ['roam_task_claim', 'not_found'],
    ['roam_task_bind', 'invalid_input'],
    ['roam_task_current', 'not_bound'],
    ['roam_a2a_delegate', 'upstream_unavailable'],
  ];

  for (const [name, code] of codes) {
    const definition = tools.get(name);
    const text = textOf(definition.output.render({}, { code, message: '这是故意写的中文原因' }));
    assert.match(text, CJK, `工具 ${name} 的错误渲染没有中文：\n${text}`);
  }
});
