/**
 * Fastify 适配层：把 HTTP 请求交给 ApiRuntime，SSE 流单独处理。
 * 业务逻辑一律在 packages/domain；本文件只做协议转换。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { buildRuntime, type RuntimeOptions } from './runtime.ts';
import { attachTerminalStream } from './ws.ts';
import { buildPublishDocument, WELL_KNOWN_PATH } from '../../../packages/discovery/src/index.ts';
import type { ApiRequest } from '../../../packages/api-runtime/src/index.ts';

const PREFIX = '/api/roam/v1';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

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

export function buildServer(options: RuntimeOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  const bundle = buildRuntime(options);
  app.decorate('roam', bundle);

  app.get('/healthz', async () => ({ status: 'ok', routes: bundle.runtime.routeCount }));

  // 服务发布文档：公开、免鉴权、无状态（设计见 docs/service-publish-discovery.md）
  app.get(WELL_KNOWN_PATH, async () =>
    buildPublishDocument({
      displayName: process.env.ROAM_DISPLAY_NAME ?? 'DSH Roam',
      baseUrl: process.env.ROAM_PUBLIC_BASE_URL ?? 'http://127.0.0.1:7788',
      version: process.env.ROAM_VERSION ?? '0.5.1',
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
