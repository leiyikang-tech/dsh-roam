/**
 * Roam API 骨架（Sprint 0）
 * 只实现"能证明机制成立"的最小闭环：包络、错误、幂等、输入仲裁、事件补拉、SSE、交互响应、任务状态机。
 * 不做：真实 DSH 调用（等 G2 核验）、真实数据库（等 S1）、真实策略引擎（等 Q-09）。
 * 每个 TODO 都标注了对应的设计章节与前置条件，避免"骨架被当成实现"。
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  RoamError,
  digestOf,
  fail,
  makeMeta,
  newId,
  normalizeError,
  ok,
  requestId as newRequestId,
  traceId as newTraceId,
  type BeginOutcome,
} from '../../../packages/kernel/src/index.ts';
import { MACHINES, apply } from '../../../packages/state-machines/src/index.ts';
import { Store, type InteractionRecord } from './store.ts';

const API = '/api/roam/v1';

interface IdempotencyCarrier {
  outcome?: BeginOutcome<unknown>;
}

declare module 'fastify' {
  interface FastifyRequest {
    roamContext: {
      requestId: string;
      traceId: string;
      tenantId: string;
      principalId: string;
      deviceId: string;
    };
    idempotency?: IdempotencyCarrier;
  }
}

function ctxOf(req: FastifyRequest): FastifyRequest['roamContext'] {
  return req.roamContext;
}

function scopeKeyOf(req: FastifyRequest): string {
  const params = (req.params as Record<string, unknown> | undefined) ?? {};
  const keys = Object.keys(params).sort();
  return keys.length === 0 ? '-' : keys.map((k) => `${k}=${String(params[k])}`).join('&');
}

export interface BuildOptions {
  store?: Store;
  logger?: boolean;
}

export function buildServer(options: BuildOptions = {}): FastifyInstance {
  const store = options.store ?? new Store();
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => newRequestId(),
  });

  // ---- 可信上下文注入：生产环境由网关验证令牌后注入（说明书 3.1 / 8.1）
  app.decorateRequest('roamContext');
  app.addHook('onRequest', async (req) => {
    req.roamContext = {
      requestId: String(req.id),
      traceId: newTraceId(),
      // 骨架阶段从请求头取；生产中必须来自认证链，请求体同名字段一律忽略
      tenantId: String(req.headers['x-tenant-id'] ?? 'tenant_demo'),
      principalId: String(req.headers['x-principal-id'] ?? 'principal_demo'),
      deviceId: String(req.headers['x-device-id'] ?? 'dev_demo'),
    };
  });

  // ---- 统一错误处理器
  app.setErrorHandler((err, req, reply) => {
    const roamError = normalizeError(err);
    const meta = makeMeta(store.clock, ctxOf(req).requestId, ctxOf(req).traceId);
    reply.code(roamError.status).send(fail(roamError, meta));
  });

  app.setNotFoundHandler((req, reply) => {
    const meta = makeMeta(store.clock, ctxOf(req).requestId, ctxOf(req).traceId);
    reply.code(404).send(fail(new RoamError('RESOURCE_NOT_FOUND', 'Route not found'), meta));
  });

  // ---- 幂等：写操作必须带 Idempotency-Key（C-04 / DP-04）
  app.addHook('preHandler', async (req, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
    const idempotencyKey = req.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8) {
      throw new RoamError('INVALID_ARGUMENT', '写操作必须携带 Idempotency-Key（长度 >= 8）');
    }
    const operationId = (req.routeOptions.config as { operationId?: string } | undefined)?.operationId ?? req.url;
    const digest = digestOf({ method: req.method, url: req.url, body: req.body ?? null });
    const outcome = store.idempotency.begin(
      {
        tenantId: ctxOf(req).tenantId,
        principalId: ctxOf(req).principalId,
        operationId,
        scopeKey: scopeKeyOf(req),
        idempotencyKey,
      },
      digest,
    );
    req.idempotency = { outcome };

    if (outcome.kind === 'replay') {
      reply.code(outcome.response.status).send(outcome.response.body);
      return reply;
    }
    if (outcome.kind === 'conflict') {
      throw new RoamError('IDEMPOTENCY_CONFLICT', '相同 Idempotency-Key 携带了不同请求内容', {
        firstDigest: outcome.firstDigest,
        thisDigest: outcome.thisDigest,
      });
    }
    if (outcome.kind === 'in_flight') {
      throw new RoamError('STATE_CONFLICT', '相同请求正在处理中，请稍后重试', {
        startedAt: outcome.startedAt,
      });
    }
  });

  app.addHook('onSend', async (req, reply, payload) => {
    const outcome = req.idempotency?.outcome;
    if (!outcome || outcome.kind !== 'proceed') return payload;
    if (reply.statusCode >= 500) {
      outcome.abort();
      return payload;
    }
    let body: unknown = payload;
    try {
      body = typeof payload === 'string' ? JSON.parse(payload) : payload;
    } catch {
      /* 非 JSON 响应不缓存 */
    }
    outcome.commit({ status: reply.statusCode, body });
    return payload;
  });

  const meta = (req: FastifyRequest) =>
    makeMeta(store.clock, ctxOf(req).requestId, ctxOf(req).traceId);

  // ---- 健康检查（不认证、不幂等）
  app.get('/healthz', async () => ({
    status: 'ok',
    component: 'roam-api',
    build: 'sprint0',
    serverTime: store.clock.now().toISOString(),
  }));

  // ---- 事件补拉（API-SS-001）
  app.get(`${API}/sessions/:sessionId/events`, async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const { afterSeq, limit } = req.query as { afterSeq?: string; limit?: string };
    const session = store.sessions.get(sessionId);
    if (!session) throw new RoamError('RESOURCE_NOT_FOUND', 'Session 不存在或不可见');

    const after = Number(afterSeq ?? 0);
    const cap = Math.min(Number(limit ?? 200), 200);
    if (Number.isNaN(after) || after < 0) throw new RoamError('INVALID_ARGUMENT', 'afterSeq 必须是非负整数');
    if (after < session.oldestAvailableSeq - 1) {
      throw new RoamError('CURSOR_EXPIRED', '游标早于事件保留窗口，需要全量重同步', {
        oldestAvailableSeq: session.oldestAvailableSeq,
      });
    }

    const events = session.events.filter((e) => e.seq > after).slice(0, cap);
    const nextAfterSeq = events.length > 0 ? events[events.length - 1].seq : after;
    reply.code(200).send(
      ok(
        {
          sessionId,
          events,
          nextAfterSeq,
          hasMore: session.events.some((e) => e.seq > nextAfterSeq),
        },
        meta(req),
      ),
    );
  });

  // ---- 跨端输入（API-SS-003）：幂等 + 仲裁 + 版本校验
  app.post(
    `${API}/sessions/:sessionId/input`,
    { config: { operationId: 'submitSessionInput' } },
    async (req, reply) => {
      const { sessionId } = req.params as { sessionId: string };
      const body = (req.body ?? {}) as {
        inputId?: string;
        clientSequence?: number;
        expectedSessionVersion?: number;
        content?: { text?: string };
        inputType?: string;
      };
      if (!body.inputId || typeof body.inputId !== 'string') {
        throw new RoamError('INVALID_ARGUMENT', 'inputId 必填');
      }
      if (typeof body.clientSequence !== 'number') {
        throw new RoamError('INVALID_ARGUMENT', 'clientSequence 必须是整数');
      }
      const session = store.sessions.get(sessionId);
      if (!session) throw new RoamError('RESOURCE_NOT_FOUND', 'Session 不存在或不可见');

      store.arbiter.setSessionVersion(sessionId, session.version);
      const result = store.arbiter.submit({
        sessionId,
        inputId: body.inputId,
        deviceId: ctxOf(req).deviceId,
        principalId: ctxOf(req).principalId,
        clientSequence: body.clientSequence,
        ...(typeof body.expectedSessionVersion === 'number'
          ? { expectedSessionVersion: body.expectedSessionVersion }
          : {}),
        payloadDigest: digestOf(body.content ?? {}),
      });

      if (result.kind === 'version_conflict') {
        throw new RoamError('STATE_CONFLICT', 'Session 版本已变化，请重新读取后再提交', {
          expectedVersion: result.expected,
          actualVersion: result.actual,
        });
      }
      if (result.kind === 'busy') {
        throw new RoamError('QUOTA_EXCEEDED', '会话输入正在串行处理，请退避重试', {
          retryAfterMs: result.retryAfterMs,
        });
      }
      const receipt = {
        inputId: result.record.inputId,
        arbSeq: result.record.arbSeq,
        status: result.record.status,
        acceptedAt: result.record.receivedAt,
      };
      reply.code(result.kind === 'accepted' ? 202 : 200).send(ok(receipt, meta(req)));
    },
  );

  // ---- 事件流 SSE（API-SS-STREAM）：心跳 + 序号 + 撤权关流（骨架用固定序列模拟）
  app.get(`${API}/sessions/:sessionId/stream`, async (req, reply) => {
    const { sessionId } = req.params as { sessionId: string };
    const session = store.sessions.get(sessionId);
    if (!session) throw new RoamError('RESOURCE_NOT_FOUND', 'Session 不存在或不可见');

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const lastEventId = req.headers['last-event-id'];
    const after =
      typeof lastEventId === 'string'
        ? Number(lastEventId)
        : Number((req.query as { afterSeq?: string }).afterSeq ?? 0);
    if (after < session.oldestAvailableSeq - 1) {
      reply.raw.write(
        `event: reset_required\ndata: ${JSON.stringify({
          reason: 'CURSOR_EXPIRED',
          oldestAvailableSeq: session.oldestAvailableSeq,
          recommendedAction: 'FULL_RESYNC',
        })}\n\n`,
      );
      reply.raw.end();
      return reply;
    }

    for (const e of session.events.filter((x) => x.seq > after)) {
      reply.raw.write(`event: session_event\nid: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
    }
    reply.raw.write(`event: heartbeat\ndata: ${JSON.stringify({ serverTime: store.clock.now().toISOString() })}\n\n`);

    // 调试/测试用：once=1 时只回放当前积压后即结束；生产长连接保持打开
    const wantOnce = (req.query as { once?: string }).once === '1';
    if (wantOnce) {
      reply.raw.end();
      return reply;
    }

    const timer = setInterval(() => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(
        `event: heartbeat\ndata: ${JSON.stringify({ serverTime: store.clock.now().toISOString() })}\n\n`,
      );
    }, 15000);
    timer.unref();
    req.raw.on('close', () => clearInterval(timer));
    return reply;
  });

  // ---- 交互响应（API-MB-003）：八步校验的骨架实现
  app.post(
    `${API}/interactions/:requestId/respond`,
    { config: { operationId: 'respondToInteraction' } },
    async (req, reply) => {
      const { requestId } = req.params as { requestId: string };
      const body = (req.body ?? {}) as {
        decision?: string;
        requestVersion?: number;
        targetOperationDigest?: string;
        nonce?: string;
        comment?: string;
      };
      const interaction = store.interactions.get(requestId);
      if (!interaction) throw new RoamError('RESOURCE_NOT_FOUND', '交互请求不存在或不可见');

      // 1 身份：调用者必须是被指派 Principal（设备不是主体）
      if (!interaction.assigneePrincipalIds.includes(ctxOf(req).principalId)) {
        throw new RoamError('PERMISSION_DENIED', '当前 Principal 不是该请求的被指派处理人');
      }
      // 2 状态与有效期（服务端时钟）
      if (interaction.status !== 'PENDING') {
        throw new RoamError('STATE_CONFLICT', `请求状态为 ${interaction.status}，不可再次响应`);
      }
      if (Date.parse(interaction.expiresAt) <= store.clock.nowMs()) {
        interaction.status = 'EXPIRED';
        throw new RoamError('REQUEST_EXPIRED', '交互请求已过期');
      }
      // 3 版本
      if (body.requestVersion !== interaction.requestVersion) {
        throw new RoamError('STATE_CONFLICT', '请求版本已变化', {
          expectedVersion: interaction.requestVersion,
        });
      }
      // 4 操作摘要（参数变化即失效）
      if (body.targetOperationDigest !== interaction.targetOperationDigest) {
        throw new RoamError('STATE_CONFLICT', '目标操作摘要与当前待执行操作不一致，授权失效');
      }
      // 5 委托
      if (!interaction.delegationActive) {
        throw new RoamError('POLICY_DENIED', '委托上下文已失效或已撤销');
      }
      // 6 策略（骨架固定放行；生产中调用 Policy Adapter 在线判定）
      // 7 一次性 nonce
      if (!body.nonce || typeof body.nonce !== 'string') {
        throw new RoamError('INVALID_ARGUMENT', 'nonce 必填');
      }
      if (interaction.usedNonces.has(body.nonce)) {
        throw new RoamError('STATE_CONFLICT', 'nonce 已被使用，拒绝重放');
      }
      // 8 决策落库 + 事件（同事务；骨架用内存 + Outbox 模拟）
      interaction.usedNonces.add(body.nonce);
      interaction.decisionId = newId('dec');
      interaction.decidedBy = ctxOf(req).principalId;
      interaction.status = body.decision === 'APPROVE' ? 'APPROVED' : body.decision === 'REJECT' ? 'REJECTED' : 'PENDING';

      reply.code(200).send(
        ok(
          {
            decisionId: interaction.decisionId,
            status: interaction.status,
            effectiveAuthorizationRef:
              interaction.status === 'APPROVED' ? `authz_${interaction.decisionId}` : null,
            expiresAt: interaction.expiresAt,
          },
          meta(req),
        ),
      );
    },
  );

  // ---- 任务状态机（TS-*）
  app.get(`${API}/tasks/:taskId`, async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const task = store.tasks.get(taskId);
    if (!task) throw new RoamError('RESOURCE_NOT_FOUND', '任务不存在或不可见');
    reply.code(200).send(ok({ taskId, state: task.state, version: task.version }, meta(req)));
  });

  app.post(
    `${API}/tasks/:taskId/transitions`,
    { config: { operationId: 'transitionTask' } },
    async (req, reply) => {
      const { taskId } = req.params as { taskId: string };
      const body = (req.body ?? {}) as { to?: string; expectedVersion?: number; satisfiedGuards?: string[] };
      const task = store.tasks.get(taskId);
      if (!task) throw new RoamError('RESOURCE_NOT_FOUND', '任务不存在或不可见');
      if (typeof body.expectedVersion === 'number' && body.expectedVersion !== task.version) {
        throw new RoamError('VERSION_CONFLICT', '任务版本已变化', { currentVersion: task.version });
      }
      if (!body.to) throw new RoamError('INVALID_ARGUMENT', 'to 必填');

      const guards = new Set(body.satisfiedGuards ?? []);
      const result = apply(
        MACHINES.RootTask,
        task.state as (typeof MACHINES.RootTask.states)[number],
        body.to as (typeof MACHINES.RootTask.states)[number],
        { checkGuard: (g) => guards.has(g) || task.guards.has(g) },
      );
      if (!result.ok) {
        const code =
          result.code === 'GUARD_REJECTED'
            ? 'POLICY_DENIED'
            : result.code === 'UNKNOWN_STATE'
              ? 'INVALID_ARGUMENT'
              : 'STATE_CONFLICT';
        throw new RoamError(code, result.reason, { from: result.from, to: result.to, failure: result.code });
      }
      if (!result.idempotent) {
        task.state = result.state;
        task.version += 1;
      }
      reply.code(200).send(ok({ taskId, state: task.state, version: task.version }, meta(req)));
    },
  );

  // ---- 便于测试与本地体验的种子数据（生产不存在该路由）
  app.post(`${API}/_seed/session`, { config: { operationId: 'seedSession' } }, async (req, reply) => {
    const body = (req.body ?? {}) as { sessionId?: string; eventCount?: number };
    const sessionId = body.sessionId ?? 'sess_demo';
    const rec = store.seedSession(sessionId, ctxOf(req).tenantId, body.eventCount ?? 3);
    reply.code(201).send(ok({ sessionId, version: rec.version, events: rec.events.length }, meta(req)));
  });

  app.post(`${API}/_seed/interaction`, { config: { operationId: 'seedInteraction' } }, async (req, reply) => {
    const body = (req.body ?? {}) as {
      requestId?: string;
      assignees?: string[];
      digest?: string;
      expiresInMs?: number;
      delegationActive?: boolean;
    };
    const requestId = body.requestId ?? 'intr_demo';
    const record: InteractionRecord = {
      requestId,
      tenantId: ctxOf(req).tenantId,
      assigneePrincipalIds: body.assignees ?? [ctxOf(req).principalId],
      targetOperation: 'file.send',
      targetOperationDigest: body.digest ?? 'sha256:demo',
      requestVersion: 1,
      status: 'PENDING',
      expiresAt: new Date(store.clock.nowMs() + (body.expiresInMs ?? 600000)).toISOString(),
      delegationActive: body.delegationActive ?? true,
      usedNonces: new Set(),
    };
    store.interactions.set(requestId, record);
    reply.code(201).send(ok({ requestId, status: record.status, requestVersion: 1 }, meta(req)));
  });

  app.post(`${API}/_seed/task`, { config: { operationId: 'seedTask' } }, async (req, reply) => {
    const body = (req.body ?? {}) as { taskId?: string; state?: string; guards?: string[] };
    const taskId = body.taskId ?? 'task_demo';
    store.tasks.set(taskId, {
      taskId,
      tenantId: ctxOf(req).tenantId,
      state: body.state ?? 'QUEUED',
      version: 1,
      guards: new Set(body.guards ?? []),
    });
    reply.code(201).send(ok({ taskId, state: body.state ?? 'QUEUED' }, meta(req)));
  });

  return app;
}
