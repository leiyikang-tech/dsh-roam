/**
 * API 运行时：路由匹配、可信上下文、鉴权、幂等、包络与错误映射。
 * 与框架无关（不依赖 Fastify），便于在 Fastify 适配层、测试与后续 Worker 之间复用。
 */
import {
  RoamError,
  digestOf,
  fail,
  makeMeta,
  normalizeError,
  ok,
  type Clock,
  type EventEnvelope,
  type IdempotencyStore,
  type OutboxStore,
} from '../../kernel/src/index.ts';
import type { DocumentStore } from '../../store/src/index.ts';

export interface RequestContext {
  requestId: string;
  traceId: string;
  tenantId: string;
  principalId: string;
  deviceId: string;
  scopes: string[];
  authenticated: boolean;
  /** 渠道来源：dsh / a2a / api / web，用于审计区分"话是从哪儿来的" */
  channel: string;
}

export interface ApiRequest {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  body: unknown;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

export interface Deps {
  clock: Clock;
  store: DocumentStore;
  idempotency: IdempotencyStore;
  outbox: OutboxStore;
  /** 会话输入仲裁（SS-003 的串行化与幂等）：内存实现单节点成立，多机需 PgInputArbiter */
  arbiter: import('../../kernel/src/index.ts').InputArbiterLike;
  /** 发布事件（写 Session 投影、审计等） */
  publish?: (event: Omit<EventEnvelope, 'eventId' | 'occurredAt'>) => void;
  /**
   * 写操作成功后映射为 Outbox 事件；返回 null 表示该操作不产生事件。
   * 不传则不发事件（单测与本地默认）。
   */
  outboxMapper?: (input: {
    operationId: string;
    path: string;
    tenantId: string;
    principalId: string;
    deviceId: string;
    status: number;
    responseBody: unknown;
  }) => import('../../kernel/src/index.ts').EventEnvelope | null;
  /** Outbox 写入失败时的回调：事件写不进去不该让业务请求失败，但必须有人知道 */
  onOutboxError?: (error: unknown) => void;
  /**
   * 请求级事务：写请求整体放进一个 UnitOfWork。
   * 多机部署必须配（否则幂等记录、业务写入、事件各写各的，崩溃就丢事件）。
   */
  unitOfWork?: import('../../kernel/src/index.ts').UnitOfWork;
}

export interface HandlerInput {
  req: ApiRequest;
  ctx: RequestContext;
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  body: any;
  deps: Deps;
}

export interface HandlerResult {
  status?: number;
  data?: unknown;
  headers?: Record<string, string>;
}

export type Handler = (input: HandlerInput) => Promise<HandlerResult>;

export interface Route {
  operationId: string;
  method: string;
  path: string;
  contract: string;
  /** 允许匿名访问（健康检查等）；其余必须带 Bearer */
  public?: boolean;
  /** 需要的 scope，缺一即 403 */
  scopes?: string[];
  /** 是否需要 Idempotency-Key（写操作默认 true） */
  idempotent?: boolean;
  handler: Handler;
}

const PARAM = /\{([a-zA-Z0-9_]+)\}/g;

export function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const names: string[] = [];
  const regexSource = pattern.replace(PARAM, (_m, name: string) => {
    names.push(name);
    return '([^/]+)';
  });
  const match = new RegExp(`^${regexSource}$`).exec(pathname);
  if (!match) return null;
  const params: Record<string, string> = {};
  names.forEach((name, i) => {
    params[name] = decodeURIComponent(match[i + 1]);
  });
  return params;
}

/**
 * 从"令牌 → 身份"的映射里解析调用者。
 *
 * 为什么必须有这一步：在此之前，`tenantId / principalId / scopes` 全部由请求头自报，
 * 服务端只检查"Bearer 非空"。也就是说，任何人只要带一个非空 token，
 * 就能声称自己是任何 principal、要任何 scope——身份是**声明**的，不是**验证**的。
 * 同一个人用自己的机器时看不出问题，一旦有第二个人或第二台机器接入，这就是提权漏洞。
 *
 * 配置（服务端环境变量）：
 *   ROAM_TOKENS="tok-a=alice|tenant-alpha|task.read,task.write; tok-b=bob|tenant-beta|task.read"
 *   - 未知 token → 认证失败（401）
 *   - 身份与 scope 一律取自映射，请求头里的 x-principal-id / x-tenant-id / x-scopes 被忽略
 *   - 字段分隔符用 `|` 而不是 `:`，因为 principal 本身常带冒号（如 dsh:desktop:JA093188）
 * 未配置 ROAM_TOKENS 时退回旧的"只校验 Bearer 非空"行为（本地开发），并在启动时告警。
 */
function parseTokenMap(raw: string): Map<string, { principalId: string; tenantId: string; scopes: string[] }> {
  const map = new Map<string, { principalId: string; tenantId: string; scopes: string[] }>();
  for (const entry of raw.split(';')) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const token = trimmed.slice(0, eq).trim();
    // 格式：token=principal|tenant[|scope1,scope2]
    const [principalId, tenantId, ...scopeParts] = trimmed.slice(eq + 1).split('|');
    if (!token || !principalId?.trim() || !tenantId?.trim()) continue;
    const scopes = scopeParts
      .join('|')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    map.set(token, {
      principalId: principalId.trim(),
      tenantId: tenantId.trim(),
      scopes: scopes.length > 0 ? scopes : ['task.read', 'task.write'],
    });
  }
  return map;
}

/** 供服务端判断"这个 Bearer 是不是静态令牌表里的服务账号" */
export function tokenBoundIdentity(token: string): { principalId: string; tenantId: string; scopes: string[] } | undefined {
  if (!token) return undefined;
  return parseTokenMap(process.env.ROAM_TOKENS ?? '').get(token);
}

export function contextOf(req: ApiRequest, requestId: string, traceId: string): RequestContext {
  const authorization = req.headers.authorization ?? '';
  const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : '';
  const tokenMap = parseTokenMap(process.env.ROAM_TOKENS ?? '');
  const bound = tokenMap.size > 0 ? tokenMap.get(bearer) : undefined;

  // OIDC：服务端钩子验完签后把身份挂在请求上；验签失败会显式挂 null（而不是不挂），
  // 这样"配了 OIDC 就不许再退回按请求头自报身份"这件事才是真的。
  const verified = (req as unknown as { __identity?: { principalId: string; tenantId: string; scopes: string[]; deviceId?: string } | null }).__identity;
  if (verified !== undefined) {
    if (verified === null) {
      return {
        requestId,
        traceId,
        tenantId: '',
        principalId: '',
        deviceId: '',
        scopes: [],
        authenticated: false,
        channel: req.headers['x-channel'] ?? 'api',
      };
    }
    return {
      requestId,
      traceId,
      tenantId: verified.tenantId,
      principalId: verified.principalId,
      deviceId: verified.deviceId ?? req.headers['x-device-id'] ?? '',
      scopes: verified.scopes,
      authenticated: true,
      channel: req.headers['x-channel'] ?? 'api',
    };
  }

  // 配了令牌表就以表为准：token 不认 → 未认证；身份/scope 不采信请求头
  if (tokenMap.size > 0) {
    return {
      requestId,
      traceId,
      tenantId: bound?.tenantId ?? '',
      principalId: bound?.principalId ?? '',
      deviceId: req.headers['x-device-id'] ?? '',
      scopes: bound?.scopes ?? [],
      authenticated: bound !== undefined,
      channel: req.headers['x-channel'] ?? 'api',
    };
  }

  return {
    requestId,
    traceId,
    tenantId: req.headers['x-tenant-id'] ?? '',
    principalId: req.headers['x-principal-id'] ?? '',
    deviceId: req.headers['x-device-id'] ?? '',
    scopes: (req.headers['x-scopes'] ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    authenticated: bearer.length > 0,
    channel: req.headers['x-channel'] ?? 'api',
  };
}

const SCOPE_ALIASES: Record<string, string> = {
  'workspace:read': 'workspace.read',
  'workspace:write': 'workspace.write',
};

const hasScope = (ctx: RequestContext, scope: string): boolean =>
  ctx.scopes.includes(scope) || ctx.scopes.includes(SCOPE_ALIASES[scope] ?? scope) || ctx.scopes.includes('*');

export function signContext(req: ApiRequest): {
  requestId: string;
  traceId: string;
} {
  return {
    requestId: `req_${digestOf({ p: req.path, t: Date.now() }).slice(7, 23)}`,
    traceId: `trace_${digestOf({ p: req.path, m: req.method, n: Math.random() }).slice(7, 23)}`,
  };
}

export class ApiRuntime {
  private readonly routes: Route[] = [];
  private readonly byPath = new Map<string, Route[]>();

  private readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  register(route: Route): void {
    this.routes.push(route);
    const list = this.byPath.get(route.path) ?? [];
    list.push(route);
    this.byPath.set(route.path, list);
  }

  get routeCount(): number {
    return this.routes.length;
  }

  listRoutes(): Array<Pick<Route, 'operationId' | 'method' | 'path' | 'contract'>> {
    return this.routes.map(({ operationId, method, path, contract }) => ({ operationId, method, path, contract }));
  }

  async handle(req: ApiRequest): Promise<ApiResponse> {
    const { requestId, traceId } = signContext(req);
    const ctx = contextOf(req, requestId, traceId);
    const meta = makeMeta(this.deps.clock, requestId, traceId);

    const candidates = this.byPath.get(req.path) ?? this.matchDynamic(req.path);
    if (candidates.length === 0) {
      return { status: 404, body: fail(new RoamError('RESOURCE_NOT_FOUND', 'Route not found'), meta), headers: {} };
    }
    const route = candidates.find((r) => r.method === req.method.toUpperCase());
    if (!route) {
      return {
        status: 405,
        body: fail(new RoamError('INVALID_ARGUMENT', `Method ${req.method} not allowed`), meta),
        headers: { allow: candidates.map((r) => r.method).join(', ') },
      };
    }

    try {
      if (!route.public && !ctx.authenticated) {
        throw new RoamError('UNAUTHENTICATED', '缺少 Bearer 凭证');
      }
      if (!route.public && ctx.tenantId.length === 0) {
        throw new RoamError('UNAUTHENTICATED', '缺少 x-tenant-id');
      }
      const missing = (route.scopes ?? []).filter((scope) => !hasScope(ctx, scope));
      if (missing.length > 0) {
        throw new RoamError('PERMISSION_DENIED', `缺少 scope: ${missing.join(', ')}`);
      }

      const params = matchPath(route.path, req.path) ?? {};

      // 写请求整体放进一个事务：幂等记录 + 业务写入 + 事件，要么全成、要么全不成
      const runWrite = () => this.executeMatched(route, req, ctx, params, meta);
      const response =
        req.method !== 'GET' && this.deps.unitOfWork
          ? await this.deps.unitOfWork.run(runWrite)
          : await runWrite();
      return response;
    } catch (error) {
      const roamError = normalizeError(error);
      return { status: roamError.status, body: fail(roamError, meta), headers: {} };
    }
  }

  private async executeMatched(
    route: Route,
    req: ApiRequest,
    ctx: RequestContext,
    params: Record<string, string>,
    meta: ReturnType<typeof makeMeta>,
  ): Promise<ApiResponse> {
      // 幂等：写操作要求 Idempotency-Key
      const needsIdempotency = route.idempotent ?? req.method !== 'GET';
      let begin: Awaited<ReturnType<IdempotencyStore['begin']>> | undefined;
      if (needsIdempotency) {
        const key = req.headers['idempotency-key'];
        if (!key || key.length < 8) {
          throw new RoamError('INVALID_ARGUMENT', '写操作必须携带 Idempotency-Key（长度 >= 8）');
        }
        const scopeKey = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&') || '-';
        begin = await this.deps.idempotency.begin(
          {
            tenantId: ctx.tenantId,
            principalId: ctx.principalId,
            operationId: route.operationId,
            scopeKey,
            idempotencyKey: key,
          },
          digestOf({ body: req.body ?? null, query: req.query ?? {} }),
        );
        if (begin.kind === 'replay') {
          return {
            status: begin.response.status,
            body: begin.response.body,
            headers: {},
          };
        }
        if (begin.kind === 'conflict') {
          throw new RoamError('IDEMPOTENCY_CONFLICT', '相同 Idempotency-Key 携带了不同请求内容');
        }
        if (begin.kind === 'in_flight') {
          throw new RoamError('STATE_CONFLICT', '相同请求正在处理中，请稍后重试');
        }
      }

      let result: HandlerResult;
      try {
        result = await route.handler({ req, ctx, params, query: req.query, body: req.body ?? {}, deps: this.deps });
      } catch (error) {
        if (begin?.kind === 'proceed') await begin.abort();
        throw error;
      }

      const response: ApiResponse = {
        status: result.status ?? 200,
        body: ok(result.data ?? null, meta),
        headers: result.headers ?? {},
      };
      if (begin?.kind === 'proceed') await begin.commit({ status: response.status, body: response.body });
      await this.appendOutboxEvent(route, req, ctx, response);
      return response;
  }

  /**
   * 写成功后把业务变更写进 Outbox。
   *
   * 两个刻意的取舍：
   *   1. 只在**没被幂等回放**的请求上调用（回放会走到前面的 return，天然跳过）；
   *   2. 失败不让业务请求失败——事件是次要的，但必须通过 onOutboxError 让人知道，
   *      默认静默会变成"以为发了、其实没发"。
   */
  private async appendOutboxEvent(
    route: Route,
    req: ApiRequest,
    ctx: RequestContext,
    response: ApiResponse,
  ): Promise<void> {
    const mapper = this.deps.outboxMapper;
    if (!mapper) return;
    if (req.method === 'GET' || response.status >= 300) return;

    try {
      const event = mapper({
        operationId: route.operationId,
        path: req.path,
        tenantId: ctx.tenantId,
        principalId: ctx.principalId,
        deviceId: ctx.deviceId,
        status: response.status,
        responseBody: response.body,
      });
      if (!event) return;
      await this.deps.outbox.append(event);
    } catch (error) {
      // 在事务里不能吞：语句失败会让事务进入 aborted 状态，
      // 继续 COMMIT 等于 ROLLBACK——业务写入会静默丢失（2026-12-27 踩过）。
      if (this.deps.unitOfWork) throw error;
      this.deps.onOutboxError?.(error);
    }
  }

  private matchDynamic(pathname: string): Route[] {
    const out: Route[] = [];
    for (const [pattern, routes] of this.byPath) {
      if (!pattern.includes('{')) continue;
      if (matchPath(pattern, pathname)) out.push(...routes);
    }
    return out;
  }
}
