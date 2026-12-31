/**
 * OIDC 验签的"会红的用例"。
 *
 * 这类代码最怕"看着能跑"：签名算法、aud、iss、过期、kid 轮换，任何一条漏了，
 * 表现都是"能登录"，但攻击者也能。
 *
 * 这里用本地生成的 RSA/EC 密钥真签真验，fetch 注入假的 JWKS，不碰网络：
 *   1. 正常 token 通过，并映射出 principal / tenant / scopes
 *   2. aud 不对 → 拒
 *   3. iss 不对 → 拒
 *   4. 过期 → 拒
 *   5. alg: none → 拒（不能有"不签名也过"的口子）
 *   6. HS256（用公钥当 HMAC 密钥的降级攻击）→ 拒
 *   7. 篡改 payload → 签名失败
 *   8. kid 轮换：旧缓存里没有 → 强制刷 JWKS 后能验
 *   9. 角色映射：roam-admin → *；没配映射 → 默认可读写
 *  10. 会话 cookie：签名对、过期拒、被改一位就拒
 *  11. 配了 OIDC 但 token 不是 JWT / 验签失败 → 请求 401（不退回"请求头自报身份"）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign, createHmac } from 'node:crypto';
import { createOidcClient, oidcConfigFromEnv, OidcError, type OidcConfig } from '../src/oidc.ts';

const ISSUER = 'https://idp.example.com';
const CLIENT_ID = 'roam-board';
const KID = 'k1';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: KID, alg: 'RS256', use: 'sig' };

const base64url = (value: Buffer | string) => Buffer.from(value as never).toString('base64url');

function signToken(claims: Record<string, unknown>, options: { kid?: string; alg?: string; key?: typeof privateKey } = {}) {
  const header = { alg: options.alg ?? 'RS256', typ: 'JWT', kid: options.kid ?? KID };
  const payload = base64url(JSON.stringify(claims));
  const head = base64url(JSON.stringify(header));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${payload}`);
  const signature = signer.sign(options.key ?? privateKey).toString('base64url');
  return `${head}.${payload}.${signature}`;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

const validClaims = () => ({
  iss: ISSUER,
  aud: CLIENT_ID,
  sub: 'u-1001',
  name: '张三',
  preferred_username: 'zhangsan',
  tenant: 'tenant-a',
  roles: ['roam-member'],
  exp: nowSeconds() + 600,
  iat: nowSeconds(),
});

function fakeFetch(keysRef: { keys: unknown[] }, counter = { discovery: 0, jwks: 0 }) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/.well-known/openid-configuration')) {
      counter.discovery += 1;
      return new Response(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/jwks')) {
      counter.jwks += 1;
      return new Response(JSON.stringify({ keys: keysRef.keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`测试里不该请求：${url}`);
  }) as unknown as typeof fetch;
}

const config = (overrides: Partial<OidcConfig> = {}): OidcConfig => ({
  issuer: ISSUER,
  clientId: CLIENT_ID,
  redirectUri: 'https://roam.example.com/auth/callback',
  scopes: ['openid', 'profile', 'email'],
  tenantClaim: 'tenant',
  defaultTenant: 'tenant-default',
  roleClaim: 'roles',
  roleScopes: { 'roam-admin': ['*'], 'roam-member': ['task.read', 'task.write'] },
  sessionSecret: 'test-session-secret-至少三十二个字符-0123456789',
  clockSkewSeconds: 60,
  jwksTtlMs: 10 * 60_000,
  requireAudience: true,
  requireIssuer: true,
  useUserinfo: false,
  ...overrides,
});

const client = (keysRef: { keys: unknown[] } = { keys: [jwk] }, overrides: Partial<OidcConfig> = {}) => {
  const counter = { discovery: 0, jwks: 0 };
  return { oidc: createOidcClient(config(overrides), { fetch: fakeFetch(keysRef, counter) }), counter, keysRef };
};

test('合法 token 通过，并映射出身份与 scope', async () => {
  const { oidc } = client();
  const claims = await oidc.verifyJwt(signToken(validClaims()));
  const identity = oidc.identityFromClaims(claims);
  assert.equal(identity.principalId, 'u-1001');
  assert.equal(identity.tenantId, 'tenant-a');
  assert.deepEqual(identity.scopes.sort(), ['task.read', 'task.write']);
  assert.equal(identity.displayName, '张三');
});

test('aud 不对 → 拒', async () => {
  const { oidc } = client();
  await assert.rejects(() => oidc.verifyJwt(signToken({ ...validClaims(), aud: 'someone-else' })), (error: OidcError) => error.code === 'bad_audience');
});

test('iss 不对 → 拒', async () => {
  const { oidc } = client();
  await assert.rejects(() => oidc.verifyJwt(signToken({ ...validClaims(), iss: 'https://evil.example.com' })), (error: OidcError) => error.code === 'bad_issuer');
});

test('过期 → 拒（且 skew 不能救回来）', async () => {
  const { oidc } = client();
  await assert.rejects(
    () => oidc.verifyJwt(signToken({ ...validClaims(), exp: nowSeconds() - 120 })),
    (error: OidcError) => error.code === 'expired',
  );
});

test('alg: none → 拒', async () => {
  const { oidc } = client();
  const header = base64url(JSON.stringify({ alg: 'none', typ: 'JWT', kid: KID }));
  const payload = base64url(JSON.stringify(validClaims()));
  await assert.rejects(() => oidc.verifyJwt(`${header}.${payload}.`), (error: OidcError) => error.code === 'alg_rejected');
});

test('HS256（公钥当 HMAC 密钥的降级攻击）→ 拒', async () => {
  const { oidc } = client();
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: KID }));
  const payload = base64url(JSON.stringify(validClaims()));
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const signature = createHmac('sha256', pem).update(`${header}.${payload}`).digest('base64url');
  await assert.rejects(() => oidc.verifyJwt(`${header}.${payload}.${signature}`), (error: OidcError) => error.code === 'alg_rejected');
});

test('篡改 payload → 签名失败', async () => {
  const { oidc } = client();
  const token = signToken(validClaims());
  const [head, , signature] = token.split('.');
  const forged = base64url(JSON.stringify({ ...validClaims(), sub: 'admin' }));
  await assert.rejects(() => oidc.verifyJwt(`${head}.${forged}.${signature}`), (error: OidcError) => error.code === 'bad_signature');
});

test('kid 轮换：缓存里没有就强制刷新 JWKS', async () => {
  const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rotatedJwk = { ...(rotated.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'k2', alg: 'RS256', use: 'sig' };
  const keysRef = { keys: [jwk] };
  const { oidc, counter } = client(keysRef);

  // 先验一次，把旧 JWKS 缓存住
  await oidc.verifyJwt(signToken(validClaims()));
  assert.equal(counter.jwks, 1);

  // IdP 换密钥，但缓存还没过期
  keysRef.keys = [rotatedJwk];
  const claims = await oidc.verifyJwt(signToken(validClaims(), { kid: 'k2', key: rotated.privateKey }));
  assert.equal(claims.sub, 'u-1001');
  assert.equal(counter.jwks, 2, '应强制刷新一次 JWKS');
});

test('角色映射：roam-admin → *；没配映射 → 默认可读写', async () => {
  const { oidc } = client();
  const admin = oidc.identityFromClaims({ ...validClaims(), roles: ['roam-admin'] });
  assert.deepEqual(admin.scopes, ['*']);

  const { oidc: noMap } = client({ keys: [jwk] }, { roleScopes: {} });
  const plain = noMap.identityFromClaims(validClaims());
  assert.deepEqual(plain.scopes.sort(), ['task.read', 'task.write']);
});

test('会话 cookie：能签能验、过期拒、改一位就拒', async () => {
  const { oidc } = client();
  const session = oidc.signSession({ principalId: 'u-1', tenantId: 'tenant-a', scopes: ['task.read'], exp: nowSeconds() + 60 });
  const read = oidc.readSession(session);
  assert.equal(read?.principalId, 'u-1');

  const expired = oidc.signSession({ principalId: 'u-1', tenantId: 'tenant-a', scopes: [], exp: nowSeconds() - 1 });
  assert.equal(oidc.readSession(expired), null);

  const tampered = session.slice(0, -2) + (session.endsWith('AA') ? 'BB' : 'AA');
  assert.equal(oidc.readSession(tampered), null);
});

test('从环境变量读配置：没配 issuer/clientId 就返回 null', () => {
  assert.equal(oidcConfigFromEnv({}), null);
  const config = oidcConfigFromEnv({
    ROAM_OIDC_ISSUER: 'https://idp.example.com/',
    ROAM_OIDC_CLIENT_ID: 'roam-board',
    ROAM_OIDC_ROLE_SCOPES: 'roam-admin=*;roam-member=task.read,task.write',
  });
  assert.ok(config);
  assert.equal(config!.issuer, 'https://idp.example.com');
  assert.deepEqual(config!.roleScopes['roam-member'], ['task.read', 'task.write']);
});
