/**
 * 出站推送：钉钉/企微/自建 webhook 都是 HTTP POST，所以这里用一个真的 HTTP 接收端来验，
 * 而不是 mock fetch——mock 掉 fetch 等于验"我以为的协议"。
 *
 * 重点三条：
 * 1. 签名能被接收方验出来（不然谁都能冒充我们推）；
 * 2. 接收端挂掉时业务不能挂（审批不该因为 webhook 500 而失败）；
 * 3. 失败要留痕（试了几次、最后错什么），否则"没收到"没法查。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS =
  'tok-alice=alice|tenant-prj|task.read,task.write; ' +
  'tok-bob=bob|tenant-prj|task.read,task.write; ' +
  'tok-carol=carol|tenant-prj|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T07:00:00.000Z') });
};

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-prj',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `push-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeProject(server: ReturnType<typeof buildServer>): Promise<string> {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: { name: '推送验证项目' },
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.projectId as string;
}

/** 起一个接收端：能记下收到的请求，也能被要求返回 500 */
async function receiver(): Promise<{
  url: string;
  received: Array<{ headers: Record<string, string>; body: string }>;
  fail: boolean;
  close: () => Promise<void>;
}> {
  const state = { received: [] as Array<{ headers: Record<string, string>; body: string }>, fail: false };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      if (state.fail) {
        response.statusCode = 500;
        response.end('nope');
        return;
      }
      state.received.push({ headers: request.headers as Record<string, string>, body });
      response.statusCode = 200;
      response.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received: state.received,
    get fail() {
      return state.fail;
    },
    set fail(value: boolean) {
      state.fail = value;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('推送：配了通道后，加人产生的通知会推到 webhook，且签名可验', async () => {
  const hook = await receiver();
  try {
    const server = app();
    const projectId = await makeProject(server);

    const created = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-alice'),
      payload: { url: hook.url, secret: 'topsecret-123' },
    });
    assert.equal(created.statusCode, 201, created.body);

    // 加人 → 通知被加的人 → 顺手推到 webhook
    const added = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/members`,
      headers: headers('tok-alice'),
      payload: { principalId: 'carol', role: 'viewer' },
    });
    assert.equal(added.statusCode, 201, added.body);

    assert.equal(hook.received.length, 1, '应该收到一条推送');
    const got = hook.received[0];
    const payload = JSON.parse(got.body);
    assert.match(payload.title, /加入项目/);

    // 接收方按约定自己算一遍签名，必须一致
    const expected = `sha256=${createHmac('sha256', 'topsecret-123').update(`${got.headers['x-roam-timestamp']}.${got.body}`).digest('hex')}`;
    assert.equal(got.headers['x-roam-signature'], expected);
  } finally {
    await hook.close();
  }
});

test('推送：接收端 500 时业务照常成功，但投递记录里留下失败与重试次数', async () => {
  const hook = await receiver();
  hook.fail = true;
  try {
    const server = app();
    const projectId = await makeProject(server);
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-alice'),
      payload: { url: hook.url, secret: 'topsecret-123' },
    });

    const added = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/members`,
      headers: headers('tok-alice'),
      payload: { principalId: 'carol', role: 'viewer' },
    });
    // 关键：webhook 挂了，加人照样成功
    assert.equal(added.statusCode, 201, added.body);

    const deliveries = await server.inject({
      method: 'GET',
      url: `/api/roam/v1/projects/${projectId}/push-deliveries`,
      headers: headers('tok-alice'),
    });
    assert.equal(deliveries.statusCode, 200, deliveries.body);
    const data = deliveries.json().data;
    assert.equal(data.failed, 1, deliveries.body);
    assert.equal(data.items[0].status, 'failed');
    assert.equal(data.items[0].attempts, 3, '应当重试到上限');
    assert.match(String(data.items[0].lastError), /500/);
  } finally {
    await hook.close();
  }
});

test('推送：只有 admin 能配通道；测试接口把成/败如实返回', async () => {
  const hook = await receiver();
  try {
    const server = app();
    const projectId = await makeProject(server);

    // bob 不是成员 → 不能配
    const denied = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-bob'),
      payload: { url: hook.url, secret: 'topsecret-123' },
    });
    assert.ok(denied.statusCode >= 400, `非成员不该配成功：${denied.statusCode}`);

    const created = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-alice'),
      payload: { url: hook.url, secret: 'topsecret-123' },
    });
    const channelId = created.json().data.channelId;

    const tested = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels/${channelId}/test`,
      headers: headers('tok-alice'),
      payload: {},
    });
    assert.equal(tested.statusCode, 200, tested.body);
    assert.equal(tested.json().data.delivered, true, tested.body);

    hook.fail = true;
    const failedTest = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels/${channelId}/test`,
      headers: headers('tok-alice'),
      payload: {},
    });
    assert.equal(failedTest.json().data.delivered, false, '接收端 500 时应当如实说没送到');
  } finally {
    await hook.close();
  }
});

test('推送：地址非法/密钥太短一律拒绝，不让坏配置进库', async () => {
  const server = app();
  const projectId = await makeProject(server);
  for (const payload of [
    { url: 'ftp://example.com/hook', secret: 'topsecret-123' },
    { url: 'not-a-url', secret: 'topsecret-123' },
    { url: 'http://127.0.0.1:9/hook', secret: 'short' },
  ]) {
    const response = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-alice'),
      payload,
    });
    assert.ok(response.statusCode >= 400, `应当拒绝 ${JSON.stringify(payload)}：${response.statusCode}`);
  }
});

test('推送：通道可以选钉钉/企微格式，报文按各家要求套壳', async () => {
  const hook = await receiver();
  try {
    const server = app();
    const projectId = await makeProject(server);
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-alice'),
      payload: { url: hook.url, secret: 'topsecret-123', format: 'dingtalk' },
    });

    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/members`,
      headers: headers('tok-alice'),
      payload: { principalId: 'carol', role: 'viewer' },
    });

    assert.equal(hook.received.length, 1, '应该收到一条');
    const payload = JSON.parse(hook.received[0].body);
    // 钉钉机器人要 msgtype + text.content，不是我们的内部结构
    assert.equal(payload.msgtype, 'text');
    assert.match(String(payload.text?.content), /加入项目/);
    assert.equal(payload.deliveryId, undefined, '不该把内部字段原样丢给钉钉');
  } finally {
    await hook.close();
  }
});

test('推送：一分钟内同类型只真发一条，其余记 skipped（不刷屏，也不悄悄丢）', async () => {
  const hook = await receiver();
  try {
    const server = app();
    const projectId = await makeProject(server);
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/push-channels`,
      headers: headers('tok-alice'),
      payload: { url: hook.url, secret: 'topsecret-123' },
    });

    // 两次"加人"→ 两条 member.added → 应只真发一条
    for (const principalId of ['carol', 'dave']) {
      const added = await server.inject({
        method: 'POST',
        url: `/api/roam/v1/projects/${projectId}/members`,
        headers: headers('tok-alice'),
        payload: { principalId, role: 'viewer' },
      });
      assert.equal(added.statusCode, 201, added.body);
    }

    assert.equal(hook.received.length, 1, `接收端只该被惊动一次，实际 ${hook.received.length} 次`);
    const deliveries = await server.inject({
      method: 'GET',
      url: `/api/roam/v1/projects/${projectId}/push-deliveries`,
      headers: headers('tok-alice'),
    });
    const data = deliveries.json().data;
    assert.equal(data.items.filter((item: { status: string }) => item.status === 'sent').length, 1);
    assert.equal(data.skipped, 1, '被降噪的那条要留痕，否则"为什么没收到"查不清');
  } finally {
    await hook.close();
  }
});
