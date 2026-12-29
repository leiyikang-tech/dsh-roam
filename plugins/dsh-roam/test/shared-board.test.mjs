/**
 * 共享任务板：对端（A 机）任务要能和本地账本合并显示。
 *
 * 真实动机：两台机器共用一块板，B 机面板必须既看得到自己在离线时建的任务，
 * 也看得到 A 机上的任务；对端挂了不能把面板打空，要降级成本地并明说。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function createRes() {
  return {
    statusCode: 0,
    body: '',
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      if (headers) Object.assign(this.headers, headers);
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body ?? '';
    },
  };
}

async function startPeer(payload) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, seen, baseUrl: `http://127.0.0.1:${port}` };
}

test('对端有任务时，面板返回 shared 并合并两侧', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-board-home-'));
  process.env.DSH_HOME = home;
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'tasks.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      tasks: {
        task_local_1: {
          taskId: 'task_local_1',
          title: '本地任务',
          priority: 'normal',
          state: 'RUNNING',
          version: 1,
          createdAt: '2026-12-28T00:00:00.000Z',
          updatedAt: '2026-12-28T00:00:01.000Z',
        },
      },
      clientKeys: {},
      bindings: {},
    })}\n`,
    'utf8',
  );

  const peer = await startPeer({
    data: {
      items: [
        {
          taskId: 'task_remote_1',
          title: 'A 机任务',
          state: 'WAITING',
          version: 3,
          createdAt: '2026-12-28T01:00:00.000Z',
          updatedAt: '2026-12-28T02:00:00.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    },
  });
  process.env.ROAM_API_URL = peer.baseUrl;
  process.env.ROAM_API_TOKEN = 'test-token';
  process.env.ROAM_TENANT = 'tenant-board';

  try {
    const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?board=${Date.now()}`);
    const res = createRes();
    await impl.handleHttpRequest({ method: 'GET', url: '/roam/tasks' }, res);
    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);

    assert.equal(payload.data.board.mode, 'shared');
    assert.equal(payload.data.board.peer, peer.baseUrl);
    assert.equal(payload.data.board.remoteCount, 1);
    const ids = payload.data.items.map((task) => task.taskId);
    assert.ok(ids.includes('task_local_1'), `缺本地任务：${ids.join(',')}`);
    assert.ok(ids.includes('task_remote_1'), `缺对端任务：${ids.join(',')}`);

    // 对端必须收到租户与凭证，否则跨机会串租户
    assert.equal(peer.seen[0].headers['x-tenant-id'], 'tenant-board');
    assert.equal(peer.seen[0].headers.authorization, 'Bearer test-token');
    // 身份不能是硬编码的插件名，必须来自运行环境
    assert.notEqual(peer.seen[0].headers['x-principal-id'], 'dsh-roam-plugin', '身份不该是插件名');
    assert.ok(
      String(peer.seen[0].headers['x-principal-id'] ?? '').startsWith('dsh:'),
      `principal 应来自 DSH 环境，实际 ${peer.seen[0].headers['x-principal-id']}`,
    );
    assert.ok(String(peer.seen[0].headers['x-device-id'] ?? '').length > 0, '应当带上设备标识');
  } finally {
    peer.server.close();
    delete process.env.ROAM_API_URL;
    delete process.env.ROAM_API_TOKEN;
    delete process.env.ROAM_TENANT;
  }
});

test('对端不可达时降级为本地，不把面板打空', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-board-down-'));
  process.env.DSH_HOME = home;
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'tasks.json'),
    `${JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {} })}\n`,
    'utf8',
  );

  const peer = await startPeer({ data: { items: [] } });
  const deadUrl = peer.baseUrl;
  peer.server.close();
  process.env.ROAM_API_URL = deadUrl;

  try {
    const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?down=${Date.now()}`);
    const res = createRes();
    await impl.handleHttpRequest({ method: 'GET', url: '/roam/tasks' }, res);
    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.data.board.mode, 'local');
    assert.equal(payload.data.board.degraded, true);
    assert.ok(payload.data.board.error, '应带上失败原因');
  } finally {
    delete process.env.ROAM_API_URL;
  }
});
