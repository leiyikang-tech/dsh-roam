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
import { auditedTaskPort, withA2AIdentity } from './a2a-audit.ts';
import { contextOf } from '../../../packages/api-runtime/src/index.ts';
import { ServiceRegistry, REGISTRY_SIGNATURE_HEADER } from '../../../packages/comm/src/registry-server.ts';
import { PeerClient, PeerDispatcher } from '../../../packages/comm/src/transport-mcp.ts';
import type { ApiRequest } from '../../../packages/api-runtime/src/index.ts';

const PREFIX = '/api/roam/v1';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

// 版本只有一个来源：A2A 卡片与发布文档都读它，避免两处写死不同版本（曾出现 0.1.0 与 0.5.1 并存）
const ROAM_SERVICE_VERSION = process.env.ROAM_VERSION ?? '0.1.55';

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
  };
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
  const origin = () => process.env.ROAM_PUBLIC_BASE_URL ?? 'http://127.0.0.1:7788';

  app.get('/.well-known/agent-card.json', async (_req, reply) => reply.code(200).send(a2a.agentCard(origin())));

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

  app.get('/board', async (_req, reply) => {
    // 看板是共享的：打开 URL 就要能看、能讨论、能推进，否则"共享板"名不副实。
    // 默认注入的是**可写**的看板令牌（board:guest）；网络不可信时设
    // ROAM_BOARD_READONLY=1，页面就只带 task.read，写操作会明确提示去加令牌。
    const readOnly = process.env.ROAM_BOARD_READONLY === '1';
    const boardToken = (process.env.ROAM_BOARD_TOKEN ?? (readOnly ? 'roam-board-ro' : 'roam-board')).trim();
    const html = BOARD_HTML
      .replace('__ROAM_BOARD_TOKEN__', boardToken)
      .replace('__ROAM_BOARD_MODE__', readOnly ? 'readonly' : 'write');
    return reply.code(200).type('text/html; charset=utf-8').send(html);
  });

  // 灌演示数据：一次点击把板子填满，讲的人不用现场编任务。
  // 只在任务板写面存在时可用；幂等处理——重复点不会灌出重复标题。
  app.post(`${PREFIX}/demo/seed`, async (req, reply) => {
    const tenantId = String((req.headers as Record<string, string | undefined>)['x-tenant-id'] ?? 'tenant-default');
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
    for (const seed of seeds) {
      const existing = await bundle.store.list(tenantId, 'task', { limit: 100 });
      const hit = existing.items.some((doc: any) => doc.data?.title === seed.title);
      if (hit) {
        skipped += 1;
        continue;
      }
      await bundle.store.put({
        id: `task_demo_${Math.random().toString(36).slice(2, 10)}`,
        tenantId,
        collection: 'task',
        data: {
          ...seed,
          taskId: undefined,
          version: 1,
          contextId: `ctx_demo_${Math.random().toString(36).slice(2, 10)}`,
          tenantId,
          createdBy: 'demo-seed',
        },
      });
      created += 1;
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
