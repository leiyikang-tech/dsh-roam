/**
 * OIDC 登录全流程自检：用一个"迷你 IdP"把浏览器那条路真跑一遍。
 *
 * 单元测试只能证明"验签函数对"；这条路径真正会坏的地方是流程：
 * 发现文档、302 跳转、state 对齐、code 换 token、cookie 落地、页面认得登录人。
 * 任何一环断，人打开看板就是 500 或白屏，而单测全绿。
 *
 * 用法：
 *   node tools/oidc-login-check.mjs
 *   node tools/oidc-login-check.mjs --keep     # 留着进程，手工用浏览器看
 *
 * 它做的检查（6 项）：
 *   1. 未登录打开 /board → 302 到 /auth/login
 *   2. /auth/login → 302 到 IdP 的 authorize，且带 PKCE / state / nonce
 *   3. IdP 回调 → 302 回 /board，并下发会话 cookie
 *   4. 带 cookie 打开 /board → 200，页面显示登录人，且不含任何共享令牌
 *   5. /auth/me → 身份来自 id_token 的 claims
 *   6. 伪造 cookie → 归 401 / 重新登录（不能混过去）
 */

import { createServer } from 'node:http';
import { createSign, generateKeyPairSync, createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const keep = process.argv.includes('--keep');
const shapeArg = process.argv.find((item) => item.startsWith('--shape='));
const SHAPE = (shapeArg ? shapeArg.split('=')[1] : 'standard') === 'idaas' ? 'idaas' : 'standard';

const IDP_PORT = 7910;
const API_PORT = 7911;
const ISSUER = `http://127.0.0.1:${IDP_PORT}`;
const CLIENT_ID = 'roam-board';
const REDIRECT_URI = `http://127.0.0.1:${API_PORT}/auth/callback`;
const KID = 'mini-1';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' })), kid: KID, alg: 'RS256', use: 'sig' };
const base64url = (value) => Buffer.from(value).toString('base64url');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ' ｜ ' + detail : ''}`);
};

/** 迷你 IdP：发现文档、JWKS、authorize、token 四个端点 */
const idp = createServer(async (req, res) => {
  const url = new URL(req.url, ISSUER);

  if (url.pathname === '/.well-known/openid-configuration') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
        ...(SHAPE === 'idaas' ? { userinfo_endpoint: `${ISSUER}/userinfo`, scopes_supported: ['openid'] } : {}),
      }),
    );
    return;
  }

  if (url.pathname === '/jwks') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
    return;
  }

  if (url.pathname === '/userinfo') {
    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_token' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sub: 'u-7788', name: '张三（自检）', department: '数字化中心（userinfo）' }));
    return;
  }

  if (url.pathname === '/authorize') {
    if (SHAPE === 'idaas' && url.searchParams.get('scope') !== null && url.searchParams.get('scope') !== 'openid') {
      // 公司 IdP 的行为：未知 scope 直接拒
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('invalid_scope');
      return;
    }
    // 真 IdP 这里会让人登录；自检里直接"已登录"，把 code 发回去
    const state = url.searchParams.get('state') ?? '';
    const challenge = url.searchParams.get('code_challenge') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const redirect = url.searchParams.get('redirect_uri') ?? REDIRECT_URI;
    const code = base64url(JSON.stringify({ state, challenge, nonce, sub: 'u-7788' }));
    const back = new URL(redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', state);
    res.writeHead(302, { location: back.toString() });
    res.end();
    return;
  }

  if (url.pathname === '/token') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    const code = form.get('code') ?? '';
    const verifier = form.get('code_verifier') ?? '';
    let pending;
    try {
      pending = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    // PKCE 必须对得上：这是"授权码被截获也用不了"的唯一保障
    const expected = createHash('sha256').update(verifier).digest('base64url');
    if (expected !== pending.challenge) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE 校验失败' }));
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    const head = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
    const payload = base64url(
      JSON.stringify({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: pending.sub,
        name: '张三（自检）',
        preferred_username: 'zhangsan',
        tenant: 'tenant-oidc-check',
        roles: ['roam-member'],
        email: 'zhangsan@example.com',
        exp: now + 600,
        iat: now,
        nonce: pending.nonce,
      }),
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${head}.${payload}`);
    const idToken = `${head}.${payload}.${signer.sign(privateKey).toString('base64url')}`;

    const accessToken = (() => {
      const head2 = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
      const claims = { iss: ISSUER, sub: pending.sub, name: '张三（自检）', tenant: 'tenant-oidc-check', roles: ['roam-member'], exp: now + 600, iat: now };
      const payload2 = base64url(JSON.stringify(SHAPE === 'idaas' ? claims : { ...claims, aud: CLIENT_ID }));
      const signer2 = createSign('RSA-SHA256');
      signer2.update(`${head2}.${payload2}`);
      return `${head2}.${payload2}.${signer2.sign(privateKey).toString('base64url')}`;
    })();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        SHAPE === 'idaas'
          ? { access_token: accessToken, token_type: 'Bearer', expires_in: 600 }
          : { id_token: idToken, token_type: 'Bearer', expires_in: 600 },
      ),
    );
    return;
  }

  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve) => idp.listen(IDP_PORT, '127.0.0.1', resolve));

const env = {
  ...process.env,
  PORT: String(API_PORT),
  ROAM_BIND_HOST: '127.0.0.1',
  ROAM_STORE: 'memory',
  ROAM_PUBLIC_BASE_URL: `http://127.0.0.1:${API_PORT}`,
  ROAM_OIDC_ISSUER: ISSUER,
  ROAM_OIDC_CLIENT_ID: CLIENT_ID,
  ROAM_OIDC_REDIRECT_URI: REDIRECT_URI,
  ROAM_OIDC_ROLE_SCOPES: 'roam-member=task.read,task.write',
  ...(SHAPE === 'idaas' ? { ROAM_OIDC_SCOPES: '', ROAM_OIDC_REQUIRE_AUD: '0', ROAM_OIDC_USERINFO: '1' } : {}),
  ROAM_SESSION_SECRET: randomBytes(32).toString('hex'),
  ROAM_OIDC_JWKS_TTL_MS: '1000',
};
delete env.ROAM_TOKENS;

const api = spawn(process.execPath, [join(repo, 'apps', 'roam-api', 'src', 'index.ts')], {
  cwd: repo,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
api.stdout.on('data', (chunk) => process.env.DEBUG && process.stdout.write(`[api] ${chunk}`));
api.stderr.on('data', (chunk) => process.stderr.write(`[api:err] ${chunk}`));

const shutdown = async () => {
  api.kill();
  await new Promise((resolve) => idp.close(resolve));
};

try {
  // 等 API 起来
  const base = `http://127.0.0.1:${API_PORT}`;
  let up = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) {
        up = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!up) throw new Error('API 没有在规定时间内起来');
  check('API 启动并连上存储', true, '/healthz 200');

  // 1) 未登录 → 302 /auth/login
  const boardAnon = await fetch(`${base}/board`, { redirect: 'manual' });
  const loginLocation = boardAnon.headers.get('location') ?? '';
  check('未登录打开看板 → 跳登录', boardAnon.status === 302 && loginLocation.includes('/auth/login'), `${boardAnon.status} → ${loginLocation}`);

  // 2) /auth/login → 302 到 IdP authorize（带 PKCE/state/nonce）
  const login = await fetch(`${base}/auth/login?next=/board`, { redirect: 'manual' });
  const authorize = new URL(login.headers.get('location') ?? 'http://invalid');
  const handshakeCookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  const hasPkce = Boolean(authorize.searchParams.get('code_challenge')) && authorize.searchParams.get('code_challenge_method') === 'S256';
  // IDaaS 形状是纯 OAuth2：没有 id_token，所以不发 nonce（发了没意义）
  const hasNonce = Boolean(authorize.searchParams.get('nonce'));
  const nonceOk = SHAPE === 'idaas' ? !hasNonce : hasNonce;
  const hasScope = authorize.searchParams.get('scope');
  const scopeOk = SHAPE === 'idaas' ? hasScope === null : true;
  check(
    SHAPE === 'idaas' ? '登录跳转带 PKCE / state，且不带 scope 与 nonce' : '登录跳转带 PKCE / state / nonce',
    login.status === 302 && authorize.origin === ISSUER && hasPkce && Boolean(authorize.searchParams.get('state')) && nonceOk && scopeOk,
    `${login.status} → ${authorize.origin}${authorize.pathname} ｜ scope=${hasScope ?? '(无)'} nonce=${hasNonce ? '有' : '无'}`,
  );
  check('下发一次性握手 cookie', handshakeCookie.startsWith('roam_handshake='), handshakeCookie.split('=')[0]);

  // 3) IdP 回调 → 302 /board 并下发会话 cookie
  const idpResponse = await fetch(authorize.toString(), { redirect: 'manual' });
  const callbackUrl = idpResponse.headers.get('location') ?? '';
  const callback = await fetch(callbackUrl, { headers: { cookie: handshakeCookie }, redirect: 'manual' });
  const setCookies = callback.headers.getSetCookie?.() ?? [callback.headers.get('set-cookie') ?? ''];
  const sessionCookie = (setCookies.find((item) => item.startsWith('roam_session=')) ?? '').split(';')[0];
  check(
    '回调成功并下发会话 cookie',
    callback.status === 302 && sessionCookie.startsWith('roam_session='),
    `${callback.status} → ${callback.headers.get('location') ?? ''}`,
  );

  // 4) 带 cookie 看板 → 200，显示登录人，不含共享令牌
  const board = await fetch(`${base}/board`, { headers: { cookie: sessionCookie } });
  const html = await board.text();
  check(
    '带会话打开看板 → 200 且显示登录人',
    board.status === 200 && html.includes('张三（自检）'),
    `${board.status}，页面含登录人=${html.includes('张三（自检）')}`,
  );
  check('页面里没有共享令牌', !html.includes('roam-board'), html.includes('roam-board') ? '发现了 roam-board' : '干净');

  // 5) /auth/me 的身份来自 id_token
  const me = await fetch(`${base}/auth/me`, { headers: { cookie: sessionCookie } });
  const meBody = await me.json().catch(() => ({}));
  check(
    '/auth/me 身份来自 token claims',
    me.status === 200 && meBody?.data?.principalId === 'u-7788' && meBody?.data?.tenantId === 'tenant-oidc-check',
    JSON.stringify(meBody?.data ?? {}),
  );

  // 6) 伪造 cookie 混不过去
  const forged = sessionCookie.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A'));
  const forgedBoard = await fetch(`${base}/board`, { headers: { cookie: forged }, redirect: 'manual' });
  check('伪造会话 cookie 无效', forgedBoard.status === 302 || forgedBoard.status === 401, `HTTP ${forgedBoard.status}`);
} catch (error) {
  check('自检脚本执行', false, String(error?.message ?? error));
} finally {
  if (keep) {
    console.log(`\n--keep：IdP ${ISSUER} ｜ API http://127.0.0.1:${API_PORT}/board（Ctrl+C 结束）`);
  } else {
    await shutdown();
  }
}

const failed = results.filter((item) => !item.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) process.exit(1);
if (!keep) process.exit(0);
