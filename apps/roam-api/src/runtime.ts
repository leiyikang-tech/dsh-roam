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
} from '../../../packages/kernel/src/index.ts';
import { MemoryDocumentStore, type DocumentStore } from '../../../packages/store/src/index.ts';
import { ApiRuntime, type Deps } from '../../../packages/api-runtime/src/index.ts';
import { domainRoutes, toRuntimeRoute } from '../../../packages/domain/src/index.ts';
import { buildNativeSessionPort, type NativeSessionPort } from './native-sessions.ts';

export interface RuntimeOptions {
  store?: DocumentStore;
  clock?: Clock;
  /** 覆盖幂等实现；多机部署传 PgIdempotencyStore */
  idempotency?: IdempotencyStore;
  /** 覆盖输入仲裁实现；多机部署传 PgInputArbiter */
  arbiter?: InputArbiterLike;
}

export interface RuntimeBundle {
  runtime: ApiRuntime;
  deps: Deps;
  store: DocumentStore;
  native: NativeSessionPort;
}

export function buildRuntime(options: RuntimeOptions = {}): RuntimeBundle {
  const clock = options.clock ?? systemClock;
  const store = options.store ?? new MemoryDocumentStore({ clock });
  const deps: Deps = {
    clock,
    store,
    idempotency: options.idempotency ?? new InMemoryIdempotencyStore(clock),
    outbox: new Outbox(clock),
    arbiter: options.arbiter ?? new InputArbiter(clock),
  } as Deps;

  const runtime = new ApiRuntime(deps);
  for (const spec of domainRoutes()) runtime.register(toRuntimeRoute(spec));

  return { runtime, deps, store, native: buildNativeSessionPort(deps) };
}

export { FixedClock };
