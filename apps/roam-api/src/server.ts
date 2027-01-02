/**
 * Fastify 适配层：把 HTTP 请求交给 ApiRuntime，SSE 流单独处理。
 * 业务逻辑一律在 packages/domain；本文件只做协议转换。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { buildRuntime, type RuntimeOptions } from './runtime.ts';
import { attachTerminalStream } from './ws.ts';
import { buildPublishDocument, WELL_KNOWN_PATH } from '../../../packages/discovery/src/index.ts';
import { createA2AServer } from '../../../packages/a2a/src/server.ts';
import { DocumentTaskPort } from '../../../packages/a2a/src/task-port.ts';
import { ContextMapper } from '../../../packages/a2a/src/context-map.ts';
import { verifyBpmSignature } from '../../../packages/security/src/index.ts';
import { BOARD_HTML } from './board-page.ts';
import { PROJECTS_HTML } from './projects-page.ts';
import { renderShareError, renderSharedPage } from './share-page.ts';
import { buildSharedView, resolveShareToken } from '../../../packages/domain/src/handoff.ts';
import { addComment, hideComment, linkOfToken, listComments } from '../../../packages/domain/src/share-comments.ts';
import { publishComment, subscribeComments } from './comment-stream.ts';
import { notify } from '../../../packages/domain/src/notifications.ts';
import { auditedTaskPort, withA2AIdentity } from './a2a-audit.ts';
import { contextOf, tokenBoundIdentity } from '../../../packages/api-runtime/src/index.ts';
import { ServiceRegistry, REGISTRY_SIGNATURE_HEADER } from '../../../packages/comm/src/registry-server.ts';
import { PeerClient, PeerDispatcher } from '../../../packages/comm/src/transport-mcp.ts';
import type { ApiRequest } from '../../../packages/api-runtime/src/index.ts';
import { createOidcClient, oidcConfigFromEnv, OidcError, type OidcClient } from '../../../packages/api-runtime/src/oidc.ts';
import { createHash, randomBytes } from 'node:crypto';


/**
 * 页面要嵌哪个令牌？
 *
 * 顺序：显式配置 > 令牌表里第一个有写权限的 > 只读的 > 兜底。
 * 写死 'roam-board' 是以前的做法：服务端令牌表用 ROAM_TOKENS 配的时候，
 * 页面嵌的令牌根本不在表里，每个请求都 401，用户看到的是"点了没反应"。
 */
function pageTokenFor(wantWrite: boolean): string {
  const explicit = (process.env.ROAM_BOARD_TOKEN ?? '').trim();
  if (explicit) return explicit;
  const raw = (process.env.ROAM_TOKENS ?? '').trim();
  if (raw) {
    const entries = raw.split(';').map((part) => part.trim()).filter(Boolean);
    const parsed = entries.map((entry) => {
      const [token, rest = ''] = entry.split('=');
      const [, , scopes = ''] = rest.split('|');
      return { token: (token ?? '').trim(), scopes: scopes.split(',').map((s) => s.trim()) };
    }).filter((item) => item.token.length > 0);
    const writable = parsed.find((item) => item.scopes.includes('task.write'));
    const readable = parsed.find((item) => item.scopes.includes('task.read'));
    const pick = wantWrite ? (writable ?? readable) : (readable ?? writable);
    if (pick) return pick.token;
  }
  return wantWrite ? 'roam-board' : 'roam-board-ro';
}

const PREFIX = '/api/roam/v1';

/** 页面注入用的最小转义：用户名来自 IdP，不能直接拼进 HTML */
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch as '&'] ?? ch);
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

// 版本只有一个来源：A2A 卡片与发布文档都读它，避免两处写死不同版本（曾出现 0.1.0 与 0.5.1 并存）
const ROAM_SERVICE_VERSION = process.env.ROAM_VERSION ?? '0.1.104';

function toApiRequest(req: any): ApiRequest {
  const url = String(req.raw?.url ?? req.url ?? '');
  const [pathname, search = ''] = url.split('?');
  const query: Record<string, string | undefined> = {};
  for (const [k, v] of new URLSearchParams(search)) query[k] = v;
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    headers[k] = Array.isArray(v) ? String(v[0]) : v === undefined ? undefined : String(v);
  }
  const stripped = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) || '/' : pathname;
  return {
    method: String(req.method ?? 'GET').toUpperCase(),
    path: stripped,
    query,
    headers,
    body: req.body ?? {},
    // OIDC 钩子验完签挂在这里；必须带进 ApiRequest，否则 contextOf 看不到（一挂就白挂）
    ...((req as { __identity?: unknown }).__identity !== undefined
      ? { __identity: (req as { __identity?: unknown }).__identity }
      : {}),
  } as ApiRequest;
}


/**
 * A2A 消息也是"渠道"之一：对端发来的正文要留进任务讨论，而不是只改任务状态。
 * 与领域层的讨论文档保持同一形状（task_discussion / seq / author / source / taskVersion）。
 */
async function appendA2ADiscussion(
  bundle: any,
  tenantId: string,
  headers: Record<string, string | undefined>,
  taskId: string,
  text: string,
): Promise<void> {
  const store = bundle.store as { list: Function; get: Function; put: Function };
  const existing = await store.list(tenantId, 'task_discussion', { limit: 500, filter: { taskId } });
  let seq = 0;
  for (const doc of existing.items ?? []) {
    const value = Number((doc as any).data?.seq);
    if (Number.isFinite(value) && value > seq) seq = value;
  }
  const task: any = await store.get(tenantId, 'task', taskId);
  const id = `tdis_${Math.random().toString(36).slice(2, 12)}`;
  await store.put({
    id,
    tenantId,
    collection: 'task_discussion',
    data: {
      entryId: id,
      taskId,
      seq: seq + 1,
      kind: 'comment',
      body: text.slice(0, 4000),
      author: headers['x-principal-id'] ?? 'a2a:unknown',
      tenantId,
      source: 'a2a',
      taskVersion: task?.version ?? 0,
      taskState: String(task?.data?.state ?? ''),
      createdAt: new Date().toISOString(),
      ...(headers['x-device-id'] ? { deviceId: String(headers['x-device-id']) } : {}),
    },
  });
}

function a2aMessageText(message: any): string {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const texts = parts.map((part: any) => (typeof part?.text === 'string' ? part.text : '')).filter((value: string) => value.length > 0);
  return texts.join('\n').trim();
}

export function buildServer(options: RuntimeOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  const bundle = buildRuntime(options);
  app.decorate('roam', bundle);

  /**
   * 就绪探针：必须**碰一次存储**，否则"进程活着"会被当成"服务可用"。
   *
   * 真实故障：PG 挂在 55432 没起来，API 照样启动、`/healthz` 照样 200，
   * 于是启动检查全绿，第一次真请求才 500。检查可用性就得走到依赖上。
   * 存储不通返回 503（不是 200 + degraded），让脚本和负载均衡都能一眼看出不能接流量。
   */
  const startedAt = Date.now();
  app.get('/healthz', async (_req, reply) => {
    const store = (bundle as { store?: { list: (t: string, c: string, o?: unknown) => Promise<unknown> } }).store;
    const begin = Date.now();
    let storeOk = false;
    let storeError: string | undefined;
    try {
      await store?.list('tenant-probe', 'task', { limit: 1 });
      storeOk = true;
    } catch (error) {
      storeError = String((error as Error)?.message ?? error).slice(0, 200);
    }
    const payload = {
      status: storeOk ? 'ok' : 'degraded',
      store: { ok: storeOk, kind: process.env.ROAM_STORE ?? 'memory', latencyMs: Date.now() - begin, ...(storeError ? { error: storeError } : {}) },
      routes: bundle.runtime.routeCount,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    };
    return reply.code(storeOk ? 200 : 503).send(payload);
  });

  /**
   * OIDC：配了 ROAM_OIDC_ISSUER + ROAM_OIDC_CLIENT_ID 就启用。
   *
   * 两条入口共用一套验签：
   *   - API 调用（插件/服务账号）：Authorization: Bearer <公司签发的 access/id token>
   *   - 看板页面（人）：/auth/login → 公司 IdP → /auth/callback → 签名会话 cookie
   *
   * 关键点：一旦启用 OIDC，**不再接受"请求头自报身份"**。验签失败就挂 null，
   * 让下游老老实实 401，而不是悄悄退回旧路径。
   */
  const oidcConfig = oidcConfigFromEnv();
  const oidc: OidcClient | null = oidcConfig ? createOidcClient(oidcConfig, { ...(options.oidcFetch ? { fetch: options.oidcFetch } : {}) }) : null;
  const sessionCookieName = 'roam_session';
  const sessionTtlSeconds = Number(process.env.ROAM_SESSION_TTL_SECONDS ?? 8 * 3600);
  const cookieSecure = /^https:/i.test(process.env.ROAM_PUBLIC_BASE_URL ?? '');

  const readCookie = (req: any, name: string): string | undefined => {
    const raw = String(req.headers.cookie ?? '');
    for (const part of raw.split(';')) {
      const [key, ...rest] = part.trim().split('=');
      if (key === name) return rest.join('=');
    }
    return undefined;
  };

  const sessionOf = (req: any) => (oidc ? oidc.readSession(readCookie(req, sessionCookieName)) : null);

  if (oidc) {
    app.addHook('onRequest', async (req: any) => {
      const authorization = String(req.headers.authorization ?? '');
      const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : '';
      // 只有三段式 JWT 才走 OIDC 验签；静态令牌（服务账号）留给 ROAM_TOKENS 那条路。
      // 注意：不是 JWT 又不在令牌表里 → 明确置 null。留空（undefined）会退回"请求头自报身份"，
      // 那等于配了 OIDC 还留着一个后门。
      if (bearer.split('.').length !== 3) {
        if (!tokenBoundIdentity(bearer)) req.__identity = null;
        return;
      }
      try {
        const claims = await oidc.verifyJwt(bearer);
        req.__identity = oidc.identityFromClaims(claims);
      } catch (error) {
        req.__identity = null;
        console.warn('OIDC 验签失败：', error instanceof OidcError ? `${error.code} ${error.message}` : String(error));
      }
    });
  }

  /** 看板页需要身份：OIDC 模式看会话 cookie，否则用原来的共享看板令牌 */
  const boardIdentity = (req: any) => {
    if (!oidc) return null;
    return sessionOf(req);
  };

  if (oidc) {
    app.get('/auth/login', async (req: any, reply) => {
      const state = randomBytes(16).toString('base64url');
      const nonce = randomBytes(16).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const next = String((req.query as any)?.next ?? '/board');
      const url = await oidc.authorizeUrl({ state, nonce, codeChallenge: challenge });
      // 一次性凭据放进签名 cookie：回调时要能对上，又不能被篡改
      const handshake = oidc.signSession({ principalId: `hc:${state}`, tenantId: JSON.stringify({ state, nonce, verifier, next }), scopes: [], exp: Math.floor(Date.now() / 1000) + 600 } as never);
      return reply
        .header('set-cookie', `roam_handshake=${handshake}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${cookieSecure ? '; Secure' : ''}`)
        .code(302)
        .header('location', url)
        .send();
    });

    app.get('/auth/callback', async (req: any, reply) => {
      const query = (req.query ?? {}) as Record<string, string>;
      const handshakeRaw = readCookie(req, 'roam_handshake');
      const handshake = handshakeRaw ? oidc.readSession(handshakeRaw) : null;
      if (!handshake) return reply.code(400).type('text/html; charset=utf-8').send('<h1>登录已过期</h1><p>请<a href="/auth/login">重新登录</a>。</p>');
      let pending: { state: string; nonce: string; verifier: string; next: string };
      try {
        pending = JSON.parse(handshake.tenantId);
      } catch {
        return reply.code(400).send({ error: { code: 'BAD_HANDSHAKE', message: '登录会话损坏' } });
      }
      if (query.state !== pending.state) return reply.code(400).send({ error: { code: 'STATE_MISMATCH', message: 'state 不匹配（可能的 CSRF）' } });
      if (query.error) return reply.code(401).type('text/html; charset=utf-8').send(`<h1>登录被拒绝</h1><p>${String(query.error_description ?? query.error)}</p>`);

      try {
        const { claims } = await oidc.exchangeCode({ code: String(query.code ?? ''), codeVerifier: pending.verifier });
        const identity = oidc.identityFromClaims(claims);
        const session = oidc.signSession({ ...identity, exp: Math.floor(Date.now() / 1000) + sessionTtlSeconds });
        const clearHandshake = `roam_handshake=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
        const setSession = `${sessionCookieName}=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionTtlSeconds}${cookieSecure ? '; Secure' : ''}`;
        return reply.header('set-cookie', [clearHandshake, setSession]).code(302).header('location', pending.next || '/board').send();
      } catch (error) {
        const message = error instanceof OidcError ? error.message : String(error);
        return reply.code(401).type('text/html; charset=utf-8').send(`<h1>登录失败</h1><p>${message.replace(/[<>&]/g, '')}</p><p><a href="/auth/login">重试</a></p>`);
      }
    });

    app.get('/auth/logout', async (_req, reply) =>
      reply
        .header('set-cookie', `${sessionCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
        .code(302)
        .header('location', '/board')
        .send(),
    );

  }

  // 我是谁：会话优先，其次看静态令牌。两类客户端都要能问，否则页面只能猜。
  app.get('/auth/me', async (req, reply) => {
    const session = sessionOf(req);
    if (session) {
      return reply.code(200).send({ data: { principalId: session.principalId, tenantId: session.tenantId, scopes: session.scopes, displayName: session.displayName ?? null } });
    }
    // 没有会话时退回"令牌里的身份"：静态令牌模式下页面也要能知道自己是谁
    // （项目页据此把"自己那一行"的移除按钮藏掉——服务端本来也会拒，但界面不该让人白点）
    const authorization = String(req.headers.authorization ?? '');
    const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : '';
    const bound = bearer ? tokenBoundIdentity(bearer) : null;
    if (!bound) return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: '未登录' } });
    return reply.code(200).send({
      data: { principalId: bound.principalId, tenantId: bound.tenantId, scopes: bound.scopes, displayName: null, via: 'token' },
    });
  });

  // 保留原始请求体：BPM 签名针对字节计算，不能拿解析后的对象重算
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    (req as any).rawBody = raw;
    try {
      done(null, raw.length > 0 ? JSON.parse(raw) : {});
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  // BPM 回调验签：配了 ROAM_BPM_SECRET 就必须带正确签名与时间戳（Q-06 未定，先用 HMAC 方案兜底）
  app.addHook('preHandler', async (req: any, reply) => {
    const path = String(req.url ?? '').split('?')[0];
    if (path !== `${PREFIX}/integrations/bpm/callback`) return;

    const secret = process.env.ROAM_BPM_SECRET;
    if (!secret) return; // 未配置：保持幂等语义，不假装验过签（见 docs/implementation-status.md）

    const result = verifyBpmSignature({
      body: String(req.rawBody ?? ''),
      signature: String(req.headers['x-bpm-signature'] ?? ''),
      timestamp: String(req.headers['x-bpm-timestamp'] ?? ''),
      secret,
      maxSkewSeconds: Number(process.env.ROAM_BPM_MAX_SKEW_SECONDS ?? 300),
      nowMs: Date.now(),
    });

    if (!result.ok) {
      const status = result.code === 'INVALID_ARGUMENT' ? 400 : 401;
      return reply.code(status).send({ error: { code: result.code, message: result.message, retryable: false } });
    }
  });

  // 服务发布文档：公开、免鉴权、无状态（设计见 docs/service-publish-discovery.md）
  // ---- A2A 协议面（对外联邦）----
  const a2a = createA2AServer({
    port: auditedTaskPort(new DocumentTaskPort(bundle.store, bundle.deps.clock), { store: bundle.store, clock: bundle.deps.clock }),
    mapper: new ContextMapper({ clock: () => bundle.deps.clock.now() }),
    version: ROAM_SERVICE_VERSION,
  });
  // 卡片里的地址要跟着实际部署走：显式配置 > 请求 host > 兜底。
  // 原来写死 7788，换端口部署后卡片里的 url 打不开，而且文档里看起来是对的，很难查。
  const originOf = (req: any): string => {
    if (process.env.ROAM_PUBLIC_BASE_URL) return process.env.ROAM_PUBLIC_BASE_URL;
    const headers = (req?.headers ?? {}) as Record<string, unknown>;
    const host = String(headers['x-forwarded-host'] ?? headers.host ?? '').trim();
    if (!host) return 'http://127.0.0.1:7788';
    const proto = String(headers['x-forwarded-proto'] ?? '').trim() || 'http';
    return `${proto}://${host}`;
  };
  const origin = () => originOf(undefined);

  // ---- 公开分享页（免鉴权）：只读、可撤销、可过期 ----
  // 这是唯一个一个"外部能看"的入口，所以边界写在页面自身：不给事件链、不给产物内容。
  app.get('/share/:token', async (req: any, reply) => {
    const token = String((req.params as Record<string, string>).token ?? '');
    const resolved = await resolveShareToken(bundle.store as any, bundle.deps.clock, token);
    if (!resolved.ok) {
      return reply.code(resolved.status).type('text/html; charset=utf-8').send(renderShareError(resolved.status, resolved.message));
    }
    const view = await buildSharedView(bundle.store as any, resolved.tenantId, resolved.taskId);
    // 评论随页面一起给，省一次往返；没有评论就是空列表
    const comments = await listComments(bundle.store as any, bundle.deps.clock, token);
    return reply
      .code(200)
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .send(renderSharedPage({ ...view, expiresAt: resolved.expiresAt, uses: resolved.uses, comments: comments.items, allowComment: comments.allowComment }, token));
  });

  // 分享页评论：公开读，写要链接显式允许 + 昵称 + 每链接每小时配额
  app.get('/share/:token/comments.json', async (req: any, reply) => {
    const token = String((req.params as Record<string, string>).token ?? '');
    const result = await listComments(bundle.store as any, bundle.deps.clock, token);
    return reply.code(200).header('cache-control', 'no-store').send({ data: result });
  });

  // 留言实时推送：页面开着就能看到别人刚说的话，不用刷新
  app.get('/share/:token/comments.stream', async (req: any, reply) => {
    const token = String((req.params as Record<string, string>).token ?? '');
    const link = await linkOfToken(bundle.store as any, bundle.deps.clock, token);
    if (!link) return reply.code(404).send({ error: { code: 'RESOURCE_NOT_FOUND', message: '链接不存在' } });

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const send = (event: string, data: unknown) => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('ready', { shareId: link.shareId, allowComment: link.allowComment });

    const unsubscribe = subscribeComments(link.shareId, send);
    // 心跳：中间有代理时，长时间没数据会被掐断
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        /* 连接已断，等 close 处理 */
      }
    }, 25_000);

    const close = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.raw.on('close', close);
    req.raw.on('error', close);
    return reply;
  });

  app.post('/share/:token/comments', async (req: any, reply) => {
    const token = String((req.params as Record<string, string>).token ?? '');
    const result = await addComment(bundle.store as any, bundle.deps.clock, token, (req.body ?? {}) as any);
    if (!result.ok) return reply.code(result.status).send({ error: { code: result.code, message: result.message } });
    // 留言要能触达分享者：不然他只有主动打开页面才知道有人说话
    if (result.createdBy) {
      try {
        await notify(
          { deps: bundle.deps, ctx: { tenantId: result.tenantId, principalId: result.createdBy }, query: {}, params: {}, body: {} } as never,
          {
            principalId: result.createdBy,
            kind: 'share.comment',
            title: `分享链接有新留言（${result.author}）：${result.text.slice(0, 60)}`,
            taskId: result.taskId,
          },
        );
      } catch {
        // 通知失败不影响留言本身
      }
    }
    // 先广播给正在看这个页面的人，再返回——订阅者看到的顺序和写的人一致
    publishComment(result.shareId, { commentId: result.commentId, author: result.author, text: result.text, at: new Date().toISOString() });
    return reply.code(201).send({ data: { commentId: result.commentId } });
  });

  app.get('/share/:token/data.json', async (req: any, reply) => {
    const token = String((req.params as Record<string, string>).token ?? '');
    const resolved = await resolveShareToken(bundle.store as any, bundle.deps.clock, token);
    if (!resolved.ok) return reply.code(resolved.status).send({ error: { code: resolved.code, message: resolved.message } });
    const view = await buildSharedView(bundle.store as any, resolved.tenantId, resolved.taskId);
    return reply
      .code(200)
      .header('cache-control', 'no-store')
      .send({ data: { ...view, expiresAt: resolved.expiresAt, uses: resolved.uses } });
  });

  app.get('/.well-known/agent-card.json', async (req, reply) => reply.code(200).send(a2a.agentCard(originOf(req))));

  app.post('/a2a', async (req: any, reply) => {
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      headers[k] = Array.isArray(v) ? String(v[0]) : v === undefined ? undefined : String(v);
    }
    const tenantId = headers['x-tenant-id'] ?? 'tenant-default';
    const body = (req.body ?? {}) as { method?: string };

    // SendStreamingMessage 走 SSE：一条事件一个 JSON-RPC 响应，最后一条 final=true
    if (body.method === 'SendStreamingMessage') {
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      await a2a.handleStreaming(
        body,
        { tenantId, headers },
        (event) => {
          reply.raw.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
        },
        {
          timeoutMs: Number(process.env.ROAM_A2A_STREAM_TIMEOUT_MS ?? 30_000),
          intervalMs: Number(process.env.ROAM_A2A_STREAM_INTERVAL_MS ?? 200),
        },
      );
      reply.raw.end();
      return reply;
    }

    // 身份按令牌表解析（不轻信请求头），放进异步上下文，供 TaskPort 装饰器写审计时取用
    const who = contextOf(
      { method: 'POST', path: '/a2a', query: {}, headers, body: req.body } as any,
      String(headers['x-request-id'] ?? 'a2a'),
      String(headers['x-trace-id'] ?? 'a2a'),
    );
    const result = await withA2AIdentity(
      {
        principalId: who.principalId || headers['x-principal-id'] || 'a2a:anonymous',
        deviceId: headers['x-device-id'] ?? undefined,
        // 来源要如实记：A2A 建的任务与 DSH 会话、网页建的任务不是一回事
        channel: 'a2a',
        authenticated: who.authenticated,
      },
      () => a2a.handleJsonRpc(req.body ?? {}, { tenantId, headers }),
    );
    // 对端发来的正文也进讨论时间线（多渠道反馈的一部分）
    const rpcBody = result.body as any;
    const discussedTaskId = rpcBody?.result?.id;
    const messageText = a2aMessageText((req.body as any)?.params?.message);
    if (typeof discussedTaskId === 'string' && discussedTaskId.length > 0 && messageText.length > 0) {
      try {
        await appendA2ADiscussion(bundle, tenantId, headers, discussedTaskId, messageText);
      } catch (error) {
        console.warn('[roam-api] A2A 消息写入讨论失败：', (error as Error).message);
      }
    }
    return reply.code(result.status).send(result.body);
  });

  // ---- 任务派发（复用 dsh-peer 作运输层，见 ADR-003）----
  const taskPort = new DocumentTaskPort(bundle.store, bundle.deps.clock);

  app.post('/tasks/:taskId/dispatch', async (req: any, reply) => {
    const tenantId = String(req.headers?.['x-tenant-id'] ?? 'tenant-default');
    const body = (req.body ?? {}) as { endpoint?: string; token?: string; goal?: string; workspaceHint?: string };
    if (!body.endpoint || !body.token) {
      return reply.code(422).send({ error: { code: 'INVALID_ARGUMENT', message: 'endpoint 与 token 必填', retryable: false } });
    }

    const task = await taskPort.get(tenantId, String(req.params?.taskId ?? ''));
    if (!task) {
      return reply.code(404).send({ error: { code: 'RESOURCE_NOT_FOUND', message: '任务不存在', retryable: false } });
    }

    try {
      const client = new PeerClient({ endpoint: body.endpoint, token: body.token, identity: `roam:${tenantId}` });
      const dispatcher = new PeerDispatcher(client);
      const result = await dispatcher.dispatch({ taskId: task.taskId, title: task.title, goal: body.goal ?? task.goal, workspaceHint: body.workspaceHint });
      await taskPort.appendMessage(tenantId, task.taskId, `dispatch_${result.peerTaskId ?? 'unknown'}`, `已派发到对端：${result.peerTaskId ?? '未知'}（${result.status}）`);
      return reply.code(200).send({ data: { taskId: task.taskId, peerTaskId: result.peerTaskId ?? null, status: result.status } });
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      return reply.code(502).send({ error: { code: 'UPSTREAM_UNAVAILABLE', message, retryable: true } });
    }
  });

  // ---- 服务注册表（发布/发现的服务端）----
  const registry = new ServiceRegistry({
    secret: process.env.ROAM_REGISTRY_SECRET ?? 'dev-registry-secret',
    clock: () => bundle.deps.clock.now(),
  });

  app.post('/registry/announce', async (req: any, reply) => {
    const signature = req.headers?.[REGISTRY_SIGNATURE_HEADER];
    const result = registry.announce(req.body ?? {}, typeof signature === 'string' ? signature : Array.isArray(signature) ? String(signature[0]) : undefined);
    if (!result.ok) return reply.code(result.status).send({ error: { code: result.code, message: result.message, retryable: false } });
    return reply.code(200).send({ serviceId: result.entry.serviceId, expiresAt: result.entry.expiresAt });
  });

  app.get('/registry/services', async (req: any, reply) => {
    const query = (req.query ?? {}) as { capability?: string; q?: string };
    return reply.code(200).send({ items: registry.list(query) });
  });

  app.delete('/registry/services/:serviceId', async (req: any, reply) => {
    const serviceId = String(req.params?.serviceId ?? '');
    const removed = registry.withdraw(serviceId);
    return reply.code(removed ? 200 : 404).send(removed ? { serviceId, revoked: true } : { error: { code: 'RESOURCE_NOT_FOUND', message: '未知服务', retryable: false } });
  });

  app.get(WELL_KNOWN_PATH, async () =>
    buildPublishDocument({
      displayName: process.env.ROAM_DISPLAY_NAME ?? 'DSH Roam',
      baseUrl: process.env.ROAM_PUBLIC_BASE_URL ?? 'http://127.0.0.1:7788',
      version: ROAM_SERVICE_VERSION,
      specVersion: '1.1.0',
      operations: bundle.runtime.routeCount,
      capabilities: ['sessions.events', 'tasks.dispatch', 'media.upload', 'terminal.ws', 'approvals'],
      auth: {
        type: 'oauth2',
        protectedResourceMetadata: '/.well-known/oauth-protected-resource',
        scopes: ['session.read', 'task.write', 'interaction.write', 'security.write'],
      },
      transport: [
        { kind: 'https' },
        { kind: 'mcp', endpoint: '/mcp' },
      ],
      tenant: { mode: 'multi', hint: 'x-tenant-id' },
    }),
  );

  // WS：远程终端流（契约 API-RM-PTY）
  app.ready().then(() => attachTerminalStream(app.server, { store: bundle.store }));

  // SSE：Session 事件流
  app.get(`${PREFIX}/sessions/:sessionId/stream`, async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const headers = req.headers as Record<string, string | undefined>;
    if (!headers.authorization) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED' } });
    }
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const once = String((req.query as any)?.once ?? '') === '1';
    const session = await bundle.store.get(headers['x-tenant-id'] ?? '', 'session_projection', sessionId);
    const events = Array.isArray(session?.data.events) ? (session!.data.events as any[]) : [];
    for (const event of events.slice(-5)) {
      reply.raw.write(`id: ${String(event.seq)}\nevent: session.event\ndata: ${JSON.stringify(event)}\n\n`);
    }
    if (once) {
      reply.raw.end();
      return reply;
    }
    const timer = setInterval(() => reply.raw.write(': keepalive\n\n'), 15000);
    timer.unref?.();
    req.raw.on('close', () => clearInterval(timer));
    return reply;
  });

  // SSE：运行时遥测
  app.get(`${PREFIX}/runtimes/:runtimeId/telemetry/stream`, async (req, reply) => {
    const { runtimeId } = req.params as { runtimeId: string };
    const headers = req.headers as Record<string, string | undefined>;
    if (!headers.authorization) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED' } });
    }
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    const result = await bundle.store.list(headers['x-tenant-id'] ?? '', 'runtime_telemetry', {
      limit: 20,
      filter: { runtimeId },
    });
    for (const sample of result.items) {
      reply.raw.write(`event: telemetry.sample\ndata: ${JSON.stringify({ id: sample.id, ...sample.data })}\n\n`);
    }
    const once = String((req.query as any)?.once ?? '') === '1';
    if (once) {
      reply.raw.end();
      return reply;
    }
    const timer = setInterval(() => reply.raw.write(': keepalive\n\n'), 15000);
    timer.unref?.();
    req.raw.on('close', () => clearInterval(timer));
    return reply;
  });

  // 任务板页面：给"演示/发给别人玩"用。
  // 放在控制面而不是 DSH 面板，是因为 DSH 面板只监听 127.0.0.1，发不出去；
  // 这里同源，对方打开浏览器就能看、能点、能新建。
  // 队列/甘特的数据模型：页面直接 import 这一份（服务端单测用的是同一个文件）
  app.get('/board/model.js', async (_req, reply) =>
    reply
      .code(200)
      .type('text/javascript; charset=utf-8')
      .send(readFileSync(new URL('./board-model.mjs', import.meta.url), 'utf8')),
  );

  app.get('/board', async (req, reply) => {
    // 看板是共享的：打开 URL 就要能看、能讨论、能推进，否则"共享板"名不副实。
    // 默认注入的是**可写**的看板令牌（board:guest）；网络不可信时设
    // ROAM_BOARD_READONLY=1，页面就只带 task.read，写操作会明确提示去加令牌。
    //
    // 配了 OIDC 之后这条老路就关掉：没有会话先去公司登录，页面里也不再嵌任何令牌。
    const identity = boardIdentity(req);
    if (oidc && !identity) {
      return reply.code(302).header('location', '/auth/login?next=/board').send();
    }

    const readOnly = process.env.ROAM_BOARD_READONLY === '1';
    const boardToken = pageTokenFor(!readOnly);
    const mode = oidc ? 'oidc' : readOnly ? 'readonly' : 'write';
    const user = identity ? String(identity.displayName ?? identity.principalId) : '';
    const html = BOARD_HTML
      .replace('__ROAM_BOARD_TOKEN__', oidc ? '' : boardToken)
      .replace('__ROAM_BOARD_MODE__', mode)
      .replace('__ROAM_USER__', escapeHtml(user));
    return reply.code(200).type('text/html; charset=utf-8').send(html);
  });

  // 项目页：P1 的接口得能点开，否则"能演示"没兑现。
  // 身份口径与 /board 一致：配了 OIDC 用会话身份，没配就嵌看板令牌并明说身份是共享的。
  app.get('/projects-ui', async (req, reply) => {
    const identity = boardIdentity(req);
    if (oidc && !identity) {
      return reply.code(302).header('location', '/auth/login?next=/projects-ui').send();
    }
    const readOnly = process.env.ROAM_BOARD_READONLY === '1';
    const boardToken = pageTokenFor(!readOnly);
    const mode = oidc ? 'oidc' : readOnly ? 'readonly' : 'write';
    const user = identity ? String(identity.displayName ?? identity.principalId) : '';
    const html = PROJECTS_HTML
      .replace('__ROAM_PROJECTS_TOKEN__', oidc ? '' : boardToken)
      .replace('__ROAM_BOARD_MODE__', mode)
      .replace('__ROAM_USER__', escapeHtml(user));
    return reply.code(200).type('text/html; charset=utf-8').send(html);
  });

  // 灌演示数据：一次点击把板子填满，讲的人不用现场编任务。
  // 只在任务板写面存在时可用；幂等处理——重复点不会灌出重复标题。
  app.post(`${PREFIX}/demo/seed`, async (req, reply) => {
    // 租户取令牌绑定的那个，不看请求头——否则演示数据会灌进另一个租户
    const boundIdentity = (req as { __identity?: { tenantId?: string } }).__identity;
    const tenantId = boundIdentity?.tenantId ?? String((req.headers as Record<string, string | undefined>)['tenant-id'] ?? (req.headers as Record<string, string | undefined>)['x-tenant-id'] ?? 'tenant-default');
    const seeds = [
      { title: '给 B 机演示：跨机接续一个任务', goal: '在 A 机建，B 机接到并推进到完成', priority: 'high', state: 'RUNNING' },
      { title: '把审批结论回写到任务', goal: 'WAITING 的任务在拿到审批后 resume', priority: 'normal', state: 'WAITING' },
      { title: '整理本周任务板截图', goal: '导出七列状态各一张', priority: 'low', state: 'QUEUED' },
      { title: '验证非法状态转换被拒', goal: 'QUEUED 直接跳 COMPLETED 必须失败', priority: 'normal', state: 'QUEUED' },
      { title: '接一个新同事的机器', goal: '换令牌、验证身份隔离', priority: 'normal', state: 'PAUSED' },
      { title: '复盘：跨机延时要多久', goal: '记录 P50/P95', priority: 'low', state: 'COMPLETED' },
      { title: '一次失败的重试', goal: '演示 FAILED → QUEUED 需要显式重试', priority: 'normal', state: 'FAILED' },
    ];
    let created = 0;
    let skipped = 0;
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      headers[k] = Array.isArray(v) ? String(v[0]) : v === undefined ? undefined : String(v);
    }
    for (const seed of seeds) {
      const existing = await bundle.store.list(tenantId, 'task', { limit: 100 });
      const hit = existing.items.some((doc: any) => doc.data?.title === seed.title);
      if (hit) {
        skipped += 1;
        continue;
      }
      // 走运行时建任务：保证 doc 形状（taskId/state/version…）和正常创建一致。
      // 之前这里手拼 doc，缺 taskId 等字段，列表映射时被当脏数据丢掉 ——
      // 于是接口回"灌入成功"，板子却是空的。
      const seeded = await bundle.runtime.handle({
        method: 'POST',
        path: '/tasks',
        query: {},
        headers: { ...headers, 'idempotency-key': `seed-${Math.random().toString(36).slice(2, 12)}` },
        body: { title: seed.title, goal: seed.goal, priority: seed.priority },
        rawBody: null,
      } as never);
      if (seeded.status >= 300) {
        skipped += 1;
        continue;
      }
      const seededData = (seeded.body as { data?: { taskId?: string; id?: string } })?.data;
      const taskId = seededData?.taskId ?? seededData?.id;
      created += 1;
      // 演示想要多种状态：直接改库里的 state（不追求走完状态机，但要看得见七列）
      if (taskId && seed.state && seed.state !== 'QUEUED') {
        const doc = await bundle.store.get(tenantId, 'task', taskId);
        if (doc) {
          await bundle.store.put({
            id: taskId,
            tenantId,
            collection: 'task',
            expectedVersion: doc.version,
            data: {
              ...(doc.data as Record<string, unknown>),
              state: seed.state,
              ...(seed.state === 'RUNNING' ? { assignee: 'alice' } : {}),
            },
          });
        }
      }
    }
    return reply.code(200).send({ data: { created, skipped, total: seeds.length } });
  });

  // 其余全部走运行时
  app.route({
    method: [...METHODS],
    url: `${PREFIX}/*`,
    handler: async (req, reply) => {
      const response = await bundle.runtime.handle(toApiRequest(req));
      for (const [k, v] of Object.entries(response.headers)) reply.header(k, v);
      return reply.code(response.status).send(response.body);
    },
  });

  return app;
}

export { buildRuntime };
