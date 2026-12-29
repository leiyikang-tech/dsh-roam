/**
 * 工具输出必须是 lossless JSON。
 *
 * 这条是拿真实故障换来的：远端任务没有 priority 字段，映射成 undefined，
 * 宿主直接拒绝整个调用并报 "returned invalid output: value is not lossless JSON"——
 * 报错与真实原因完全对不上，排查花的时间远超修复。
 * 所以每个工具的出口都清理一遍 undefined，并且这里做递归扫描兜底。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

function findBad(value, path = '', hits = []) {
  if (value === undefined) {
    hits.push(`${path} = undefined`);
    return hits;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    hits.push(`${path} = ${value}`);
    return hits;
  }
  if (value === null || typeof value !== 'object') return hits;
  if (Array.isArray(value)) {
    value.forEach((item, index) => findBad(item, `${path}[${index}]`, hits));
    return hits;
  }
  for (const [key, item] of Object.entries(value)) findBad(item, path ? `${path}.${key}` : key, hits);
  return hits;
}

async function loadTools(remote) {
  const home = await mkdtemp(join(tmpdir(), 'roam-json-'));
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'tasks.json'),
    JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {}, outbox: [], idMap: {} }),
    'utf8',
  );
  if (remote) {
    await writeFile(join(home, 'roam-ledger', 'remote.json'), JSON.stringify(remote), 'utf8');
  }
  process.env.DSH_HOME = home;
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?j=${Date.now()}`);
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

test('本地任务列表的输出里没有 undefined', async () => {
  const tools = await loadTools(null);
  const created = await tools.get('roam_task_create').run({ title: '无优先级字段的本地任务' }, {});
  const listed = await tools.get('roam_task_list').run({ limit: 10 }, {});
  assert.deepEqual(findBad(listed), [], `输出里出现了非法值：${findBad(listed).join('；')}`);
  assert.ok(created.taskId);
});

test('远端任务缺 priority 时也不能污染输出（真实故障场景）', async () => {
  const tools = await loadTools({ url: 'http://127.0.0.1:7788', token: 'roam-local' });
  const listed = await tools.get('roam_task_list').run({ limit: 5 }, {});
  const bad = findBad(listed);
  assert.deepEqual(bad, [], `输出里出现了非法值：${bad.join('；')}`);
  // 连不上也要能返回（降级为仅本机），不能抛
  assert.ok(listed.board);
  for (const item of listed.items ?? []) {
    assert.equal(typeof item.priority, 'string', `priority 必须是字符串，实际 ${JSON.stringify(item.priority)}`);
  }
});
