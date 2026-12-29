/**
 * 跨机状态同步：插件写的东西必须出现在共享板上。
 *
 * 真实问题（用户提出）：面板看的是控制面库，工具改的是本机 tasks.json——
 * 同一块板子上两份事实，演示时一对照就露馅。
 *
 * 修复后的契约：
 *   1. 配置了 ROAM_API_URL 时，create 先写控制面，本地只做镜像（taskId 用对端的）
 *   2. update 先写控制面，被拒（409/400）就把服务端的话原样抛回，不偷偷改本地
 *   3. 对端不可达时本地照常可写，并标 pendingSync（离线优先，不假装成功）
 *   4. claim 走服务端认领，别人已认领时返回可诊断错误
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function loadImpl() {
  const home = await mkdtemp(join(tmpdir(), 'roam-sync-'));
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'tasks.json'),
    JSON.stringify({ schemaVersion: 1, tasks: {}, bindings: {}, clientKeys: {} }),
    'utf8',
  );
  process.env.DSH_HOME = home;
  const tools = new Map();
  const ctx = {
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  };
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?sync=${Date.now()}`);
  impl.apply(ctx);
  return { tools, home };
}

/** 假控制面：记录收到的请求，按脚本回答 */
function fakePeer(handlers) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const record = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
      seen.push(record);
      const answer = handlers(record);
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, seen, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

const invoke = (tool, args) => (tool.run ?? tool.execute)(args, {});

test('create：先写控制面，本地镜像用对端返回的 taskId', async () => {
  const peer = await fakePeer((record) => {
    if (record.method === 'POST' && record.url === '/api/roam/v1/tasks') {
      return {
        status: 201,
        body: {
          data: {
            taskId: 'task_remote_1',
            title: record.body.title,
            state: 'QUEUED',
            version: 1,
            createdAt: '2026-12-29T00:00:00.000Z',
            updatedAt: '2026-12-29T00:00:00.000Z',
          },
        },
      };
    }
    return { status: 404, body: {} };
  });

  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    const result = await invoke(tools.get('roam_task_create'), { title: '跨机建任务' });
    assert.equal(result.taskId, 'task_remote_1', '本地必须采用对端 taskId，否则两边对不上');
    assert.equal(peer.seen.length, 1);
    assert.equal(peer.seen[0].headers['x-device-id']?.length > 0, true, '写操作也要带设备号');

    const ledger = JSON.parse(await readFile(join(home, 'roam-ledger', 'tasks.json'), 'utf8'));
    assert.ok(ledger.tasks.task_remote_1, '本地要留镜像，离线时仍能看');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('update：控制面拒绝时原样抛回，不偷偷改本地', async () => {
  const peer = await fakePeer(() => ({
    status: 409,
    body: { error: { code: 'STATE_CONFLICT', message: '状态 RUNNING 不可认领' } },
  }));

  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    // 先造一条本地镜像
    const ledgerPath = join(home, 'roam-ledger', 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks.task_x = {
      taskId: 'task_x',
      title: '已有任务',
      priority: 'normal',
      state: 'QUEUED',
      version: 1,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      history: [],
      remote: true,
    };
    await writeFile(ledgerPath, JSON.stringify(ledger), 'utf8');

    const result = await invoke(tools.get('roam_task_update'), { taskId: 'task_x', action: 'start' });
    assert.equal(result.code, 'invalid_transition', `应报转换被拒，实际 ${JSON.stringify(result)}`);
    assert.match(result.message, /控制面拒绝/);

    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks.task_x.state, 'QUEUED', '被拒的操作不能改本地状态');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('对端不可达：本地建任务成功但标 pendingSync，不假装同步过', async () => {
  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = 'http://127.0.0.1:1';
  try {
    const result = await invoke(tools.get('roam_task_create'), { title: '离线建的任务' });
    assert.ok(result.taskId, '离线也要能建');
    const ledger = JSON.parse(await readFile(join(home, 'roam-ledger', 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[result.taskId].pendingSync, true, '离线建的必须标待同步');
  } finally {
    delete process.env.ROAM_API_URL;
  }
});

test('claim：认领走服务端，成功后在本地镜像记下 assignee', async () => {
  const peer = await fakePeer((record) => {
    if (record.method === 'POST' && record.url === '/api/roam/v1/tasks/claim-next') {
      return {
        status: 200,
        body: {
          data: {
            taskId: 'task_claimed',
            title: '被认领的任务',
            state: 'RUNNING',
            version: 2,
            assignee: 'alice',
            createdAt: '2026-12-29T00:00:00.000Z',
            updatedAt: '2026-12-29T00:00:00.000Z',
          },
        },
      };
    }
    return { status: 404, body: {} };
  });

  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    const result = await invoke(tools.get('roam_task_claim'), {});
    assert.equal(result.taskId, 'task_claimed');
    assert.equal(result.state, 'RUNNING');
    assert.equal(result.assignee, 'alice');
    const ledger = JSON.parse(await readFile(join(home, 'roam-ledger', 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks.task_claimed.assignee, 'alice');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('claim：没有待认领任务时给出可诊断的 not_found', async () => {
  const peer = await fakePeer(() => ({ status: 404, body: { error: { code: 'RESOURCE_NOT_FOUND', message: '当前没有待认领的任务' } } }));
  const { tools } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    const result = await invoke(tools.get('roam_task_claim'), {});
    assert.equal(result.code, 'not_found');
    assert.match(result.message, /没有待认领/);
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('create：控制面 HTTP 报错时明确报 peer_error，不偷偷落本地', async () => {
  const peer = await fakePeer(() => ({ status: 405, body: { error: { code: 'INVALID_ARGUMENT', message: 'Method POST not allowed' } } }));
  const { tools, home } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    const result = await invoke(tools.get('roam_task_create'), { title: '不该悄悄建成本地' });
    assert.equal(result.code, 'peer_error', `应报 peer_error，实际 ${JSON.stringify(result)}`);
    const ledger = JSON.parse(await readFile(join(home, 'roam-ledger', 'tasks.json'), 'utf8'));
    assert.equal(Object.keys(ledger.tasks).length, 0, '对端不认接口时不能偷偷建本地，否则两边分叉');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});

test('claim：本地模式（未配置控制面）也能认领最老的一条', async () => {
  const { tools, home } = await loadImpl();
  const created = await invoke(tools.get('roam_task_create'), { title: '本地待认领' });
  const claimed = await invoke(tools.get('roam_task_claim'), {});
  assert.equal(claimed.taskId, created.taskId);
  assert.equal(claimed.state, 'RUNNING');
  assert.ok(claimed.assignee, '本地认领也要写 assignee');
  const ledger = JSON.parse(await readFile(join(home, 'roam-ledger', 'tasks.json'), 'utf8'));
  assert.equal(ledger.tasks[created.taskId].state, 'RUNNING');
});

test('list：工具也要看到共享板，否则与面板口径不一致', async () => {
  const peer = await fakePeer((record) => {
    if (record.method === 'POST' && record.url === '/api/roam/v1/tasks') {
      return {
        status: 201,
        body: {
          data: {
            taskId: 'task_local_created',
            title: record.body.title,
            state: 'QUEUED',
            version: 1,
            createdAt: '2026-12-29T00:00:00.000Z',
            updatedAt: '2026-12-29T00:00:00.000Z',
          },
        },
      };
    }
    if (record.method === 'GET' && record.url.startsWith('/api/roam/v1/tasks')) {
      return {
        status: 200,
        body: {
          data: {
            items: [
              { taskId: 'task_from_peer', title: '对端任务', state: 'RUNNING', version: 1, createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:05.000Z' },
            ],
          },
        },
      };
    }
    return { status: 404, body: {} };
  });
  const { tools } = await loadImpl();
  process.env.ROAM_API_URL = peer.baseUrl;
  try {
    const local = await invoke(tools.get('roam_task_create'), { title: '本机任务' });
    assert.ok(local.taskId);
    const list = await invoke(tools.get('roam_task_list'), {});
    const ids = (list.items ?? []).map((item) => item.taskId);
    assert.ok(ids.includes('task_from_peer'), `列表里应包含对端任务，实际 ${ids.join(',')}`);
    assert.equal(list.board?.mode, 'shared');
  } finally {
    delete process.env.ROAM_API_URL;
    peer.server.close();
  }
});
