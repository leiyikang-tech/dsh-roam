/**
 * 按公司 IDaaS（oauth2.jasolar.com）的真实形状验一遍。
 *
 * 为什么单独写：我们之前的 OIDC 客户端是照"标准 OIDC"写的——
 * 传 `openid profile email`、等 `id_token`、校验 `aud`。
 * 公司这套的实际行为是：
 *   · 只支持 scope=openid，传别的会**直接拒**（DSH 的登录插件注释里写了这条，代码里干脆不传）
 *   · token 端点返回 `access_token`，**没有 id_token**
 *   · access_token 是 JWT，`sub` 就是工号，可能不带 `aud`
 *   · 有 userinfo 端点，且 userinfo 才是当前事实（部门、姓名）
 *
 * 结论：如果照标准 OIDC 硬套，对着公司 IdP 会"登录必失败"，而单测全绿。
 * 这组用例就是钉住这个差异。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { createOidcClient, type OidcConfig } from '../src/oidc.ts';

const ISSUER = 'https://oauth2.jasolar.com';
const CLIENT_ID = 'ef6ad559-2675-4036-a5f2-4765dd8d07c2';
const KID = '58322506-1b1f-413c-80c7-2fef84b78844';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: KID, alg: 'RS256', use: 'sig' };
const b64 = (value: Buffer | string) => Buffer.from(value as never).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function signJwt(claims: Record<string, unknown>) {
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const payload = b64(JSON.stringify(claims));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${payload}`);
  return `${head}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
}

/** 工号 token：没有 aud，iss 是公司 issuer */
const jobToken = () =>
  signJwt({
    iss: ISSUER,
    sub: 'JA093188',
    name: '张三',
    preferred_username: 'zhangsan',
    department: '智能应用部',
    exp: now() + 600,
    iat: now(),
  });

type Seen = { authorize?: URL; tokenForm?: URLSearchParams };

function idaasFetch(seen: Seen) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth2/authorize`,
          token_endpoint: `${ISSUER}/oauth2/token`,
          jwks_uri: `${ISSUER}/oauth2/jwks`,
          userinfo_endpoint: `${ISSUER}/userinfo`,
          scopes_supported: ['openid'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/oauth2/jwks')) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/oauth2/token')) {
      seen.tokenForm = new URLSearchParams(String(init?.body ?? ''));
      // 关键差异：只给 access_token，没有 id_token
      return new Response(JSON.stringify({ access_token: jobToken(), token_type: 'Bearer', expires_in: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/userinfo')) {
      // userinfo 是当前事实：部门可能已经变了
      return new Response(JSON.stringify({ sub: 'JA093188', name: '张三', department: '数字化中心' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`不该请求：${url}`);
  }) as unknown as typeof fetch;
}

const config = (overrides: Partial<OidcConfig> = {}): OidcConfig => ({
  issuer: ISSUER,
  clientId: CLIENT_ID,
  redirectUri: 'https://roam.example.com/auth/callback',
  scopes: [], // 公司 IdP：不传 scope
  tenantClaim: 'department',
  defaultTenant: 'tenant-default',
  roleClaim: 'roles',
  roleScopes: {},
  sessionSecret: 'test-session-secret-至少三十二个字符-0123456789',
  clockSkewSeconds: 60,
  jwksTtlMs: 10 * 60_000,
  requireAudience: false, // 工号 token 不带 aud
  requireIssuer: true,
  useUserinfo: true,
  ...overrides,
});

test('不传 scope：授权 URL 里没有 scope 参数', async () => {
  const seen: Seen = {};
  const oidc = createOidcClient(config(), { fetch: idaasFetch(seen) });
  const url = new URL(await oidc.authorizeUrl({ state: 's1', nonce: 'n1', codeChallenge: 'c1' }));
  seen.authorize = url;
  assert.equal(url.searchParams.get('scope'), null, '不能带 scope（公司 IdP 会拒未知 scope）');
  assert.equal(url.searchParams.get('nonce'), null, '纯 OAuth2 不该带 nonce（没有 id_token 可用）');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.origin + url.pathname, `${ISSUER}/oauth2/authorize`);
});

test('换 token：没有 id_token 时用 access_token，并且能验签', async () => {
  const seen: Seen = {};
  const oidc = createOidcClient(config(), { fetch: idaasFetch(seen) });
  const { token, claims } = await oidc.exchangeCode({ code: 'c', codeVerifier: 'v' });
  assert.ok(token.split('.').length === 3, '拿到的应是 JWT');
  assert.equal(claims.sub, 'JA093188');
  assert.equal(seen.tokenForm?.get('grant_type'), 'authorization_code');
  assert.equal(seen.tokenForm?.get('code_verifier'), 'v');
  assert.equal(seen.tokenForm?.get('client_id'), CLIENT_ID);
  assert.equal(seen.tokenForm?.get('client_secret'), null, '公共客户端不该带 secret');
});

test('没有 aud 也能过（但配置成必须校验时就得拒）', async () => {
  const seen: Seen = {};
  const lenient = createOidcClient(config(), { fetch: idaasFetch(seen) });
  const ok = await lenient.verifyJwt(jobToken());
  assert.equal(ok.sub, 'JA093188');

  const strict = createOidcClient(config({ requireAudience: true }), { fetch: idaasFetch({}) });
  await assert.rejects(() => strict.verifyJwt(jobToken()), (error: { code?: string }) => error.code === 'bad_audience');
});

test('身份映射：sub 是工号，租户取 department claim', async () => {
  const oidc = createOidcClient(config(), { fetch: idaasFetch({}) });
  const { claims } = await oidc.exchangeCode({ code: 'c', codeVerifier: 'v' });
  const identity = oidc.identityFromClaims(claims);
  assert.equal(identity.principalId, 'JA093188', '工号就是 principal');
  assert.equal(identity.tenantId, '数字化中心', 'userinfo 的部门覆盖了 token 里的旧值');
  assert.deepEqual(identity.scopes.sort(), ['task.read', 'task.write']);
  assert.equal(identity.displayName, '张三');
});

test('userinfo 挂了也不该把登录卡死（token 已验签）', async () => {
  const fetchWithoutUserinfo = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/userinfo')) return new Response('down', { status: 503 });
    return idaasFetch({})(input as never, init);
  }) as unknown as typeof fetch;
  const oidc = createOidcClient(config(), { fetch: fetchWithoutUserinfo });
  const { claims } = await oidc.exchangeCode({ code: 'c', codeVerifier: 'v' });
  assert.equal(claims.sub, 'JA093188');
});

test('伪造工号 token（换签名）→ 拒', async () => {
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const payload = b64(JSON.stringify({ iss: ISSUER, sub: 'JA000000', exp: now() + 600 }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${payload}`);
  const forged = `${head}.${payload}.${signer.sign(other.privateKey).toString('base64url')}`;

  const oidc = createOidcClient(config(), { fetch: idaasFetch({}) });
  await assert.rejects(() => oidc.verifyJwt(forged), (error: { code?: string }) => error.code === 'bad_signature');
});
