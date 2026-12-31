/**
 * 公司 OIDC 接入：把「身份」从"共享静态令牌"换成"公司统一登录"。
 *
 * 为什么必须做：现在的 `ROAM_TOKENS` 是一串静态令牌，看板页把可写令牌直接嵌在 HTML 里，
 * 谁拿到 URL 谁就能写。要上公网（自建 VPS），这条路走不通。
 *
 * 设计取舍：
 *   - 不引第三方库（jose/openid-client）：只用 node:crypto。少一个依赖，多一层可控。
 *   - **只认非对称签名**（RS256/RS384/RS512/ES256）。`alg: none` 和 HS* 一律拒——
 *     HS* 会让"用公钥当 HMAC 密钥"这类降级攻击成立。
 *   - 校验 iss / aud / exp / nbf，允许 60s 时钟偏移（VPS 与 IdP 时间不可能完全一致）。
 *   - 角色到 scope 的映射写在配置里（`ROAM_OIDC_ROLE_SCOPES`），默认"登录用户在本租户内可读写"。
 *   - fetch 可注入，测试不碰网络。
 *
 * 环境变量：
 *   ROAM_OIDC_ISSUER           https://id.example.com/realms/corp
 *   ROAM_OIDC_CLIENT_ID        roam-board
 *   ROAM_OIDC_CLIENT_SECRET    （保密客户端才需要；公共客户端走 PKCE 不填）
 *   ROAM_OIDC_REDIRECT_URI     https://roam.example.com/auth/callback
 *   ROAM_OIDC_SCOPES           openid profile email（默认）
 *   ROAM_OIDC_TENANT_CLAIM     tenant（默认；取不到就用 ROAM_OIDC_DEFAULT_TENANT）
 *   ROAM_OIDC_DEFAULT_TENANT   tenant-default（默认）
 *   ROAM_OIDC_ROLE_CLAIM       roles（默认；也支持 groups）
 *   ROAM_OIDC_ROLE_SCOPES      roam-admin=*; roam-member=task.read,task.write（默认全员可读写）
 *   ROAM_SESSION_SECRET        会话 cookie 的签名密钥（≥32 字符；不配则随机生成并告警）
 */

import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes: string[];
  tenantClaim: string;
  defaultTenant: string;
  roleClaim: string;
  roleScopes: Record<string, string[]>;
  sessionSecret: string;
  clockSkewSeconds: number;
  jwksTtlMs: number;
  /** 有的 IdP 的 access_token 不带 aud（晶澳 IDaaS 就不带）——放宽但要在日志里说清 */
  requireAudience: boolean;
  requireIssuer: boolean;
  /** 有 userinfo 端点时以它为准：比只看 token claim 可靠 */
  useUserinfo: boolean;
}

export interface Identity {
  principalId: string;
  tenantId: string;
  scopes: string[];
  displayName?: string;
}

interface JsonWebKey {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

interface JwtPayload {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  sub?: string;
  [claim: string]: unknown;
}

export class OidcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OidcError';
    this.code = code;
  }
}

const ALLOWED_ALGS = new Set(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512']);
const ALG_TO_NODE: Record<string, { algorithm: string; dsaEncoding?: 'ieee-p1363' }> = {
  RS256: { algorithm: 'RSA-SHA256' },
  RS384: { algorithm: 'RSA-SHA384' },
  RS512: { algorithm: 'RSA-SHA512' },
  ES256: { algorithm: 'sha256', dsaEncoding: 'ieee-p1363' },
  ES384: { algorithm: 'sha384', dsaEncoding: 'ieee-p1363' },
  ES512: { algorithm: 'sha512', dsaEncoding: 'ieee-p1363' },
};

const base64urlDecode = (value: string): Buffer => Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** 从环境变量读配置；没配 issuer/clientId 就返回 null（走旧的静态令牌路径） */
export function oidcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OidcConfig | null {
  const issuer = (env.ROAM_OIDC_ISSUER ?? '').trim().replace(/\/$/, '');
  const clientId = (env.ROAM_OIDC_CLIENT_ID ?? '').trim();
  if (!issuer || !clientId) return null;

  const roleScopes: Record<string, string[]> = {};
  const rawRoleScopes = (env.ROAM_OIDC_ROLE_SCOPES ?? '').trim();
  for (const entry of rawRoleScopes.split(';')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const role = trimmed.slice(0, eq).trim();
    const scopes = trimmed
      .slice(eq + 1)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (role) roleScopes[role] = scopes;
  }

  return {
    issuer,
    clientId,
    ...(env.ROAM_OIDC_CLIENT_SECRET?.trim() ? { clientSecret: env.ROAM_OIDC_CLIENT_SECRET.trim() } : {}),
    redirectUri: (env.ROAM_OIDC_REDIRECT_URI ?? 'http://127.0.0.1:7788/auth/callback').trim(),
    // 晶澳 IDaaS 只认 openid，传未知 scope 会直接被拒；留空则不传 scope
  scopes: (env.ROAM_OIDC_SCOPES ?? 'openid').split(/\s+/).filter(Boolean),
    tenantClaim: (env.ROAM_OIDC_TENANT_CLAIM ?? 'tenant').trim(),
    defaultTenant: (env.ROAM_OIDC_DEFAULT_TENANT ?? 'tenant-default').trim(),
    roleClaim: (env.ROAM_OIDC_ROLE_CLAIM ?? 'roles').trim(),
    roleScopes,
    sessionSecret: (env.ROAM_SESSION_SECRET ?? '').trim() || randomBytes(32).toString('hex'),
    clockSkewSeconds: Number(env.ROAM_OIDC_CLOCK_SKEW_SECONDS ?? 60),
    requireAudience: (env.ROAM_OIDC_REQUIRE_AUD ?? '1') !== '0',
    requireIssuer: (env.ROAM_OIDC_REQUIRE_ISS ?? '1') !== '0',
    useUserinfo: (env.ROAM_OIDC_USERINFO ?? '1') !== '0',
    jwksTtlMs: Number(env.ROAM_OIDC_JWKS_TTL_MS ?? 10 * 60_000),
  };
}

export interface OidcClient {
  config: OidcConfig;
  discovery: () => Promise<{ authorizationEndpoint: string; tokenEndpoint: string; jwksUri: string; issuer: string; userinfoEndpoint?: string }>;
  verifyJwt: (token: string) => Promise<JwtPayload>;
  identityFromClaims: (claims: JwtPayload) => Identity;
  authorizeUrl: (params: { state: string; nonce: string; codeChallenge: string }) => Promise<string>;
  exchangeCode: (params: { code: string; codeVerifier: string }) => Promise<{ token: string; claims: JwtPayload }>;
  userinfo: (accessToken: string) => Promise<JwtPayload>;
  signSession: (identity: Identity & { exp: number }) => string;
  readSession: (cookie: string | undefined) => (Identity & { exp: number }) | null;
}

export function createOidcClient(
  config: OidcConfig,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): OidcClient {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());

  let discoveryCache: { value: Awaited<ReturnType<OidcClient['discovery']>>; at: number } | null = null;
  let jwksCache: { keys: JsonWebKey[]; at: number } | null = null;

  const discovery = async () => {
    if (discoveryCache && now() - discoveryCache.at < config.jwksTtlMs) return discoveryCache.value;
    const url = `${config.issuer}/.well-known/openid-configuration`;
    const response = await doFetch(url);
    if (!response.ok) throw new OidcError('discovery_failed', `OIDC 发现文档不可用：${response.status} ${url}`);
    const document = (await response.json()) as Record<string, string>;
    const value = {
      issuer: String(document.issuer ?? config.issuer),
      authorizationEndpoint: String(document.authorization_endpoint ?? ''),
      tokenEndpoint: String(document.token_endpoint ?? ''),
      jwksUri: String(document.jwks_uri ?? ''),
      userinfoEndpoint: String(document.userinfo_endpoint ?? ''),
    };
    if (!value.authorizationEndpoint || !value.tokenEndpoint || !value.jwksUri) {
      throw new OidcError('discovery_incomplete', 'OIDC 发现文档缺 authorization_endpoint / token_endpoint / jwks_uri');
    }
    discoveryCache = { value, at: now() };
    return value;
  };

  const fetchJwks = async (force = false) => {
    if (!force && jwksCache && now() - jwksCache.at < config.jwksTtlMs) return jwksCache.keys;
    const { jwksUri } = await discovery();
    const response = await doFetch(jwksUri);
    if (!response.ok) throw new OidcError('jwks_failed', `JWKS 不可用：${response.status} ${jwksUri}`);
    const body = (await response.json()) as { keys?: JsonWebKey[] };
    const keys = Array.isArray(body.keys) ? body.keys : [];
    jwksCache = { keys, at: now() };
    return keys;
  };

  const verifyJwt = async (token: string): Promise<JwtPayload> => {
    const parts = token.split('.');
    if (parts.length !== 3) throw new OidcError('malformed', 'JWT 结构不对（应为三段）');
    const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];

    let header: { alg?: string; kid?: string; typ?: string };
    try {
      header = JSON.parse(base64urlDecode(rawHeader).toString('utf8'));
    } catch {
      throw new OidcError('malformed', 'JWT 头部不是合法 JSON');
    }
    const alg = String(header.alg ?? '');
    if (!ALLOWED_ALGS.has(alg)) {
      throw new OidcError('alg_rejected', `不接受的签名算法：${alg || '(空)'}（只认 ${[...ALLOWED_ALGS].join('/')}）`);
    }

    // kid 命中不了就强制刷一次 JWKS：IdP 换密钥后旧缓存必须失效
    let keys = await fetchJwks();
    let jwk = keys.find((key) => key.kid === header.kid);
    if (!jwk) {
      keys = await fetchJwks(true);
      jwk = keys.find((key) => key.kid === header.kid);
    }
    if (!jwk) throw new OidcError('unknown_kid', `JWKS 里没有 kid=${header.kid ?? '(空)'} 的密钥`);

    let publicKey;
    try {
      publicKey = createPublicKey({ key: jwk as unknown as Record<string, unknown>, format: 'jwk' } as never);
    } catch (error) {
      throw new OidcError('bad_key', `JWKS 公钥无法解析：${(error as Error).message}`);
    }
    const spec = ALG_TO_NODE[alg]!;
    const signed = Buffer.from(`${rawHeader}.${rawPayload}`);
    const ok = cryptoVerify(
      spec.algorithm,
      signed,
      spec.dsaEncoding ? { key: publicKey, dsaEncoding: spec.dsaEncoding } : publicKey,
      base64urlDecode(rawSignature),
    );
    if (!ok) throw new OidcError('bad_signature', '签名校验失败');

    const claims = JSON.parse(base64urlDecode(rawPayload).toString('utf8')) as JwtPayload;
    const skew = config.clockSkewSeconds;
    const nowSeconds = Math.floor(now() / 1000);
    if (typeof claims.exp !== 'number') throw new OidcError('no_exp', 'JWT 没有 exp');
    if (nowSeconds - skew >= claims.exp) throw new OidcError('expired', 'JWT 已过期');
    if (typeof claims.nbf === 'number' && nowSeconds + skew < claims.nbf) throw new OidcError('not_yet', 'JWT 尚未生效');

    const issuer = String(claims.iss ?? '');
    if (config.requireIssuer && issuer.replace(/\/$/, '') !== config.issuer) {
      throw new OidcError('bad_issuer', `iss 不匹配：${issuer || '(空)'} ≠ ${config.issuer}`);
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud ?? '')];
    // requireAudience=false 时只跳过"没带 aud"的情况；带了 aud 却不对，仍旧拒
    const hasAudience = audiences.some((item) => item.length > 0);
    if (config.requireAudience || hasAudience) {
      if (!audiences.includes(config.clientId)) {
        throw new OidcError('bad_audience', `aud 不含 ${config.clientId}：${audiences.join(',')}`);
      }
    }
    return claims;
  };

  const identityFromClaims = (claims: JwtPayload): Identity => {
    const principal =
      String(claims.sub ?? '').trim() ||
      String(claims.preferred_username ?? '').trim() ||
      String(claims.email ?? '').trim();
    if (!principal) throw new OidcError('no_principal', 'JWT 里没有 sub / preferred_username / email');

    const tenant = String((claims[config.tenantClaim] as unknown) ?? '').trim() || config.defaultTenant;

    const rawRoles = claims[config.roleClaim];
    const roles = Array.isArray(rawRoles) ? rawRoles.map(String) : typeof rawRoles === 'string' ? [rawRoles] : [];
    const scopes = new Set<string>();
    for (const role of roles) {
      for (const scope of config.roleScopes[role] ?? []) scopes.add(scope);
    }
    // 没配角色映射时：登录用户在自己的租户内可读写（最小可用默认）
    if (Object.keys(config.roleScopes).length === 0) {
      scopes.add('task.read');
      scopes.add('task.write');
    }

    const displayName = String(claims.name ?? claims.preferred_username ?? principal);
    return { principalId: principal, tenantId: tenant, scopes: [...scopes], displayName };
  };

  const authorizeUrl = async (params: { state: string; nonce: string; codeChallenge: string }) => {
    const { authorizationEndpoint } = await discovery();
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    if (config.scopes.length > 0) url.searchParams.set('scope', config.scopes.join(' '));
    url.searchParams.set('state', params.state);
    // 只有走 OIDC（请求了 openid）时才发 nonce：它是给 id_token 用的。
    // 公司 IDaaS 是纯 OAuth2、只回 access_token，发 nonce 没有意义（也不必赌它忽略未知参数）。
    if (config.scopes.includes('openid')) url.searchParams.set('nonce', params.nonce);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  };

  /**
   * userinfo：拿 access_token 去问 IdP "这人是谁"。
   * 比"只看 token 里的 claim"更可靠——claim 是签发时的快照，userinfo 是当前事实。
   */
  const userinfo = async (accessToken: string): Promise<JwtPayload> => {
    const discoveryDoc = await discovery();
    // 发现文档里没有 userinfo_endpoint 时是空串（不是 undefined），必须用 || 兜底，
    // 否则会去 fetch('') —— 报的是 "Failed to parse URL"，看起来像登录逻辑坏了
    const endpoint = (discoveryDoc.userinfoEndpoint || '').trim() || `${config.issuer}/userinfo`;
    try {
      const response = await doFetch(endpoint, { headers: { authorization: `Bearer ${accessToken}` } });
      if (!response.ok) throw new OidcError('userinfo_failed', `userinfo 不可用：${response.status} ${endpoint}`);
      return (await response.json()) as JwtPayload;
    } catch (error) {
      if (error instanceof OidcError) throw error;
      // 网络/解析错误一律归到 userinfo_failed：调用方据此回落到"只信已验签的 token"
      throw new OidcError('userinfo_failed', `userinfo 请求失败：${(error as Error).message}`);
    }
  };

  const exchangeCode = async (params: { code: string; codeVerifier: string }) => {
    const { tokenEndpoint } = await discovery();
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      code_verifier: params.codeVerifier,
    });
    if (config.clientSecret) form.set('client_secret', config.clientSecret);
    const response = await doFetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const body = (await response.json()) as { id_token?: string; access_token?: string; error?: string; error_description?: string };
    if (!response.ok) {
      throw new OidcError('token_exchange_failed', `换 token 失败：${body.error ?? response.status} ${body.error_description ?? ''}`.trim());
    }
    // 标准 OIDC 给 id_token；晶澳 IDaaS 只给 access_token（本身就是 JWT，sub 是工号）。
    // 两条都认，但验签规则一致——不能因为"叫 access_token"就少验一道。
    const token = body.id_token ?? body.access_token;
    if (!token) throw new OidcError('token_exchange_failed', `token 端点没给 id_token 也没给 access_token（${response.status}）`);

    const claims = await verifyJwt(token);
    // 配了 userinfo 就以它为准补全/覆盖（尤其 department、name 这类展示字段）
    if (config.useUserinfo) {
      try {
        const extra = await userinfo(token);
        return { token, claims: { ...claims, ...extra } };
      } catch (error) {
        // userinfo 失败不该把登录卡死：token 本身已经验过签了
        if (error instanceof OidcError && error.code === 'userinfo_failed') return { token, claims };
        throw error;
      }
    }
    return { token, claims };
  };

  const sign = (value: string) => createHmac('sha256', config.sessionSecret).update(value).digest('base64url');

  const signSession = (session: Identity & { exp: number }) => {
    const payload = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
    return `${payload}.${sign(payload)}`;
  };

  const readSession = (cookie: string | undefined) => {
    if (!cookie) return null;
    const dot = cookie.lastIndexOf('.');
    if (dot <= 0) return null;
    const payload = cookie.slice(0, dot);
    const signature = cookie.slice(dot + 1);
    const expected = sign(payload);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const session = JSON.parse(base64urlDecode(payload).toString('utf8')) as Identity & { exp: number };
      if (typeof session.exp !== 'number' || Math.floor(now() / 1000) >= session.exp) return null;
      return session;
    } catch {
      return null;
    }
  };

  return { config, discovery, verifyJwt, identityFromClaims, authorizeUrl, exchangeCode, userinfo, signSession, readSession };
}
