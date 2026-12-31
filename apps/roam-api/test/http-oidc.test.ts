/**
 * OIDC 在 HTTP 层的实际效果（不是"配了配置项"，是"请求真被拦/真被认"）。
 *
 * 用假 IdP（注入 fetch + 本地 RSA 私钥）跑真实路由：
 *   1. 不带凭证 → 401
 *   2. 合法公司 token → 200，且 createdBy 是 token 里的 sub（身份来自验签，不是请求头）
 *   3. 过期 token → 401
 *   4. 用请求头自报身份（x-principal-id）但不带 token → 401（OIDC 模式下不许自报）
 *   5. /board 没有会话 → 302 到 /auth/login（页面里不再嵌令牌）
 *   6. /auth/callback state 不匹配 → 400（CSRF 防护）
 *   7. 有会话 cookie 时 /board 200 且带出登录人；/auth/me 返回身份
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { createOidcClient, oidcConfigFromEnv } from '../../../packages/api-runtime/src/oidc.ts';

const ISSUER = 'https://idp.example.com';
const CLIENT_ID = 'roam-board';
const KID = 'k1';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: KID, alg: 'RS256', use: 'sig' };

const base64url = (value: Buffer | string) => Buffer.from(value as never).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function signToken(claims: Record<string, unknown>) {
  const head = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const payload = base64url(JSON.stringify(claims));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${payload}`);
  return `${head}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
}

const fakeFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.endsWith('/.well-known/openid-configuration')) {
    return new Response(
      JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.endsWith('/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
  throw new Error(`测试里不该请求：${url}`);
}) as unknown as typeof fetch;

const previous = { ...process.env };
process.env.ROAM_OIDC_ISSUER = ISSUER;
process.env.ROAM_OIDC_CLIENT_ID = CLIENT_ID;
process.env.ROAM_OIDC_REDIRECT_URI = 'https://roam.example.com/auth/callback';
process.env.ROAM_SESSION_SECRET = 'test-session-secret-至少三十二个字符-0123456789';
process.env.ROAM_OIDC_ROLE_SCOPES = 'roam-admin=*;roam-member=task.read,task.write';
delete process.env.ROAM_TOKENS;

after(() => {
  for (const key of ['ROAM_OIDC_ISSUER', 'ROAM_OIDC_CLIENT_ID', 'ROAM_OIDC_REDIRECT_URI', 'ROAM_SESSION_SECRET', 'ROAM_OIDC_ROLE_SCOPES']) {
    const value = previous[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const app = () => buildServer({ oidcFetch: fakeFetch });
const claimsFor = (overrides: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: CLIENT_ID,
  sub: 'u-1001',
  name: '张三',
  preferred_username: 'zhangsan',
  tenant: 'tenant-oidc',
  roles: ['roam-member'],
  exp: now() + 600,
  iat: now(),
  ...overrides,
});

test('不带凭证 → 401', async () => {
  const server = app();
  const response = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks', headers: { 'x-tenant-id': 'tenant-oidc' } });
  assert.equal(response.statusCode, 401, response.body);
});

test('公司 token → 200，且 createdBy 来自 token 里的 sub', async () => {
  const server = app();
  const token = signToken(claimsFor());
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'oidc-create-1', 'x-channel': 'web' },
    payload: { title: 'OIDC 建的任务' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json().data;
  assert.equal(body.createdBy, 'u-1001', '身份必须来自验签结果');
  assert.equal(body.tenantId, 'tenant-oidc', '租户来自 token claim');
});

test('过期 token → 401', async () => {
  const server = app();
  const response = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/tasks',
    headers: { authorization: `Bearer ${signToken(claimsFor({ exp: now() - 300 }))}` },
  });
  assert.equal(response.statusCode, 401, response.body);
});

test('请求头自报身份没用（OIDC 模式不许自报）', async () => {
  const server = app();
  const response = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/tasks',
    headers: { authorization: 'Bearer not-a-jwt', 'x-principal-id': 'attacker', 'x-tenant-id': 'tenant-oidc', 'x-scopes': 'task.read,task.write' },
  });
  assert.equal(response.statusCode, 401, response.body);
});

test('/board 没有会话 → 302 到 /auth/login，且页面不嵌令牌', async () => {
  const server = app();
  const response = await server.inject({ method: 'GET', url: '/board' });
  assert.equal(response.statusCode, 302, response.body);
  assert.match(String(response.headers.location), /\/auth\/login/);
});

test('/auth/callback state 不匹配 → 400', async () => {
  const server = app();
  const config = oidcConfigFromEnv(process.env)!;
  const oidc = createOidcClient(config);
  const handshake = oidc.signSession({ principalId: 'hc:abc', tenantId: JSON.stringify({ state: 'expected', nonce: 'n', verifier: 'v', next: '/board' }), scopes: [], exp: now() + 60 } as never);
  const response = await server.inject({
    method: 'GET',
    url: '/auth/callback?code=x&state=wrong',
    headers: { cookie: `roam_handshake=${handshake}` },
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.body, /state/);
});

test('有会话 cookie：/board 200 且带出登录人，/auth/me 返回身份', async () => {
  const server = app();
  const config = oidcConfigFromEnv(process.env)!;
  const oidc = createOidcClient(config);
  const session = oidc.signSession({ principalId: 'u-1001', tenantId: 'tenant-oidc', scopes: ['task.read', 'task.write'], displayName: '张三', exp: now() + 600 });

  const board = await server.inject({ method: 'GET', url: '/board', headers: { cookie: `roam_session=${session}` } });
  assert.equal(board.statusCode, 200, board.body);
  assert.match(board.body, /张三/, '页面要显示登录人');
  assert.doesNotMatch(board.body, /Bearer roam-board/, 'OIDC 模式不能在页面里嵌共享令牌');

  const me = await server.inject({ method: 'GET', url: '/auth/me', headers: { cookie: `roam_session=${session}` } });
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json().data.principalId, 'u-1001');
  assert.equal(me.json().data.tenantId, 'tenant-oidc');
});

test('会话 cookie 被改过 → /board 重新登录、/auth/me 401', async () => {
  const server = app();
  const config = oidcConfigFromEnv(process.env)!;
  const oidc = createOidcClient(config);
  const session = oidc.signSession({ principalId: 'u-1001', tenantId: 'tenant-oidc', scopes: ['task.read'], exp: now() + 600 });
  const tampered = session.slice(0, -3) + 'xxx';

  const board = await server.inject({ method: 'GET', url: '/board', headers: { cookie: `roam_session=${tampered}` } });
  assert.equal(board.statusCode, 302, board.body);

  const me = await server.inject({ method: 'GET', url: '/auth/me', headers: { cookie: `roam_session=${tampered}` } });
  assert.equal(me.statusCode, 401, me.body);
});
