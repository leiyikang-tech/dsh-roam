/**
 * 离线补推：断网期间建/改的任务，联网后要自己上板，且不能建重。
 *
 * 这是"演示中最容易翻车"的场景：断网时建了任务，网络恢复后板上还是没有。
 * 现在每次工具调用都会先补推队列；创建用 localId 当幂等键，
 * 所以"上次其实成功了但响应丢了"也只会有一条。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function loadImpl() {
  const home = await mkdtemp(join(tmpdir(), 'roam-outbox-'));
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'tasks.json'),
    JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {}, outbox: [], idMap: {} }),
    'utf8',
  );
  process.env.DSH_HOME = home;
  const tools = new Map();
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?ob=${Date.now()}`);
  impl.apply({
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  });
  return { tools, home };
}

const invoke = (tool, args = {}) => tool.run(args, {});

const readLedger = async (home) => JSON.parse(await readFile(join(home, 'roam-ledger', 'tasks.json'), 'utf8'));

/** 假控制面：可开关"断网"，记录收到的写请求 */
function fakePeer() {
  const state = { online: true, requests: [], seq: 0 };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (!state.online) {
        req.socket.destroy();
        return;
      }
      const payload = body ? JSON.parse(body) : null;
      state.requests.push({ method: req.method, url: req.url, body: payload, key: req.headers['idempotency-key'] });
      const answer = (() => {
        if (req.method === 'POST' && req.url === '/api/roam/v1/tasks') {
          // 幂等：同一个 Idempotency-Key 返回同一条
          const key = req.headers['idempotency-key'];
          state.byKey ??= new Map();
          if (!state.byKey.has(key)) {
            state.seq += 1;
            state.byKey.set(key, `task_srv_${state.seq}`);
          }
          const taskId = state.byKey.get(key);
          return {
            status: 201,
            body: { data: { taskId, title: payload.title, state: 'QUEUED', version: 1, createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' } },
          };
        }
        const transition = req.url.match(/^\/api\/roam\/v1\/tasks\/([^/]+)\/transition$/);
        if (req.method === 'POST' && transition) {
          return {
            status: 200,
            body: { data: { taskId: transition[1], title: 'x', state: payload.to, version: 2, createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:01.000Z' } },
          };
        }
        return { status: 404, body: {} };
      })();
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, state, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

test('断网建任务 → 恢复后自动补推上板，本地 id 换成对端 id', async () => {
  const peer = await fakePeer();
  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    peer.state.online = false;
    const offline = await invoke(tools.get('roam_task_create'), { title: '断网时建的任务' });
    let ledger = await readLedger(home);
    assert.equal(ledger.outbox.length, 1, '离线建任务必须进补推队列');
    assert.equal(ledger.tasks[offline.taskId].pendingSync, true);

    // 恢复网络：随便一次读操作就该把队列推掉
    peer.state.online = true;
    await invoke(tools.get('roam_task_list'), {});
    ledger = await readLedger(home);
    assert.equal(ledger.outbox.length, 0, '恢复后队列应清空');
    assert.equal(ledger.idMap[offline.taskId], 'task_srv_1', '本地 id 应映射到对端 id');
    assert.ok(ledger.tasks.task_srv_1, '本地镜像要换成对端 id');
    assert.equal(ledger.tasks.task_srv_1.pendingSync, undefined, '补推成功后不能再标待同步');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('补推用 localId 幂等：重复补推不会在对端建出两条', async () => {
  const peer = await fakePeer();
  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    peer.state.online = false;
    const offline = await invoke(tools.get('roam_task_create'), { title: '只该有一条' });
    peer.state.online = true;

    await invoke(tools.get('roam_task_list'), {});
    // 人为再塞一遍同一条（模拟"响应丢了、又重试一次"）
    const ledger = await readLedger(home);
    ledger.outbox.push({ at: new Date().toISOString(), attempts: 0, op: 'create', taskId: offline.taskId, payload: { title: '只该有一条' } });
    await writeFile(join(home, 'roam-ledger', 'tasks.json'), JSON.stringify(ledger), 'utf8');

    await invoke(tools.get('roam_task_list'), {});
    const creates = peer.state.requests.filter((r) => r.method === 'POST' && r.url === '/api/roam/v1/tasks');
    const keys = new Set(creates.map((r) => r.key));
    assert.equal(keys.size, 1, `同一 localId 只能有一个幂等键，实际 ${[...keys].join(',')}`);
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('断网推进 + 恢复：转换补推到对端，本地状态一致', async () => {
  const peer = await fakePeer();
  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    // 先在线建一条（走对端），拿到 task_srv_*
    const created = await invoke(tools.get('roam_task_create'), { title: '在线建' });
    assert.equal(created.taskId, 'task_srv_1');

    peer.state.online = false;
    const moved = await invoke(tools.get('roam_task_update'), { taskId: created.taskId, action: 'start' });
    assert.equal(moved.state, 'RUNNING', '离线也要能推进本地');
    let ledger = await readLedger(home);
    assert.equal(ledger.outbox.length, 1, '离线推进要进队列');

    peer.state.online = true;
    await invoke(tools.get('roam_task_list'), {});
    ledger = await readLedger(home);
    assert.equal(ledger.outbox.length, 0, '恢复后队列应清空');
    const transitions = peer.state.requests.filter((r) => /\/transition$/.test(r.url));
    assert.ok(transitions.length >= 1, '补推要真的打到对端');
    assert.equal(transitions.at(-1).body.to, 'RUNNING');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('未配置控制面时，队列不增长也不报错', async () => {
  const { tools, home } = await loadImpl();
  const created = await invoke(tools.get('roam_task_create'), { title: '纯本机' });
  const ledger = await readLedger(home);
  assert.equal(ledger.outbox.length, 0);
  assert.equal(ledger.tasks[created.taskId].pendingSync, undefined);
});
