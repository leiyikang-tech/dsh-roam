/**
 * 运行时装配：把 85 项 REST 路由、7 项内部契约、2 个 SSE 流接到同一个 ApiRuntime。
 *
 * 幂等与输入仲裁支持两种实现：
 *   - 默认内存版：单节点、单进程，测试与本地开发用；
 *   - PostgreSQL 版：多机部署必须用，否则两台机器会各记一份（见 docs/multi-node.md）。
 *     由调用方传入 `idempotency` / `arbiter`，或直接用 `createPgRuntimeOptions()`。
 */
import {
  FixedClock,
  InMemoryIdempotencyStore,
  InputArbiter,
  Outbox,
  systemClock,
  type Clock,
  type IdempotencyStore,
  type InputArbiterLike,
  type OutboxStore,
  type UnitOfWork,
} from '../../../packages/kernel/src/index.ts';
import { MemoryDocumentStore, type DocumentStore } from '../../../packages/store/src/index.ts';
import { ApiRuntime, type Deps } from '../../../packages/api-runtime/src/index.ts';
import { domainRoutes, toRuntimeRoute } from '../../../packages/domain/src/index.ts';
import { buildNativeSessionPort, type NativeSessionPort } from './native-sessions.ts';
import { toOutboxEvent } from './outbox-mapping.ts';

export interface RuntimeOptions {
  store?: DocumentStore;
  clock?: Clock;
  /** 覆盖幂等实现；多机部署传 PgIdempotencyStore */
  idempotency?: IdempotencyStore;
  /** 覆盖输入仲裁实现；多机部署传 PgInputArbiter */
  arbiter?: InputArbiterLike;
  /** 覆盖 Outbox 实现；多机部署传 PgOutbox */
  outbox?: OutboxStore;
  /** 请求级事务；多机部署传 PgUnitOfWork（否则幂等/业务/事件各写各的） */
  unitOfWork?: UnitOfWork;
  /** Outbox 写入失败的回调（默认收集在 bundle.outboxErrors 里便于排查） */
  onOutboxError?: (error: unknown) => void;
  /** 测试用：注入 OIDC 的 fetch（不打真实 IdP） */
  oidcFetch?: typeof fetch;
}

export interface RuntimeBundle {
  runtime: ApiRuntime;
  deps: Deps;
  store: DocumentStore;
  native: NativeSessionPort;
  /** Outbox 写失败的错误（不阻塞请求，但要能查到） */
  outboxErrors: unknown[];
}

export function buildRuntime(options: RuntimeOptions = {}): RuntimeBundle {
  const clock = options.clock ?? systemClock;
  const store = options.store ?? new MemoryDocumentStore({ clock });
  const outboxErrors: unknown[] = [];

  const deps: Deps = {
    clock,
    store,
    idempotency: options.idempotency ?? new InMemoryIdempotencyStore(clock),
    outbox: options.outbox ?? new Outbox(clock),
    arbiter: options.arbiter ?? new InputArbiter(clock),
    outboxMapper: (input) => toOutboxEvent(input, clock),
    unitOfWork: options.unitOfWork,
    onOutboxError: (error) => {
      outboxErrors.push(error);
      options.onOutboxError?.(error);
    },
  } as Deps;

  const runtime = new ApiRuntime(deps);
  for (const spec of domainRoutes()) runtime.register(toRuntimeRoute(spec));

  return { runtime, deps, store, native: buildNativeSessionPort(deps), outboxErrors };
}

export { FixedClock };
