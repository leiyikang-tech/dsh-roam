/**
 * 身份必须是"验证"出来的，不是"声明"出来的。
 *
 * 真实问题（用户提出）：环境里明明有身份（系统用户、DSH profile、设备），
 * 但插件发的却是硬编码的 `x-principal-id: dsh-roam-plugin`；而控制面只检查
 * "Bearer 非空"，tenant/principal/scopes 全部采信请求头——任何人带个非空 token
 * 就能声称自己是任何 principal、要任何 scope。
 *
 * 这一组用例盯住修复后的行为：
 *   1. 配了 ROAM_TOKENS：未知 token → 401，且请求头里的假身份被忽略
 *   2. 配了 ROAM_TOKENS：身份与 scope 一律来自令牌绑定
 *   3. 没配 ROAM_TOKENS：退回"Bearer 非空"，但身份仍来自请求头（本地开发路径）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextOf } from '../src/index.ts';

const reqOf = (headers: Record<string, string>) => ({
  method: 'GET',
  path: '/api/roam/v1/tasks',
  headers,
  query: {},
  body: undefined,
});

const withEnv = <T>(value: string | undefined, fn: () => T): T => {
  const previous = process.env.ROAM_TOKENS;
  if (value === undefined) delete process.env.ROAM_TOKENS;
  else process.env.ROAM_TOKENS = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.ROAM_TOKENS;
    else process.env.ROAM_TOKENS = previous;
  }
};

test('未知 token 一律不认证，冒充的请求头不生效', () => {
  withEnv('tok-alice=alice|tenant-a|task.read,task.write', () => {
    const ctx = contextOf(
      reqOf({
        authorization: 'Bearer not-in-the-map',
        'x-tenant-id': 'tenant-of-victim',
        'x-principal-id': 'root',
        'x-scopes': 'task.write,task.read,security.write',
      }),
      'req_1',
      'trace_1',
    );
    assert.equal(ctx.authenticated, false);
    assert.equal(ctx.principalId, '');
    assert.equal(ctx.tenantId, '');
    assert.deepEqual(ctx.scopes, []);
  });
});

test('身份与 scope 由令牌绑定决定，请求头被忽略', () => {
  withEnv('tok-alice=alice|tenant-a|task.read,task.write; tok-bob=bob|tenant-b|task.read', () => {
    const ctx = contextOf(
      reqOf({
        authorization: 'Bearer tok-alice',
        'x-tenant-id': 'tenant-b',
        'x-principal-id': 'bob',
        'x-scopes': 'security.write',
        'x-device-id': 'dev-1',
      }),
      'req_2',
      'trace_2',
    );
    assert.equal(ctx.authenticated, true);
    assert.equal(ctx.principalId, 'alice');
    assert.equal(ctx.tenantId, 'tenant-a');
    assert.deepEqual(ctx.scopes, ['task.read', 'task.write']);
    assert.equal(ctx.deviceId, 'dev-1', '设备号仍来自请求头，它不决定权限');
  });
});

test('未配令牌表时退回本地开发路径（Bearer 非空即认证）', () => {
  withEnv(undefined, () => {
    const ctx = contextOf(
      reqOf({ authorization: 'Bearer whatever', 'x-tenant-id': 'tenant-default', 'x-principal-id': 'dsh:desktop:JA093188' }),
      'req_3',
      'trace_3',
    );
    assert.equal(ctx.authenticated, true);
    assert.equal(ctx.principalId, 'dsh:desktop:JA093188');
  });
});
