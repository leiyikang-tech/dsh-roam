/**
 * 运行时装配：把 85 项 REST 路由、7 项内部契约、2 个 SSE 流接到同一个 ApiRuntime。
 */
import {
  FixedClock,
  InMemoryIdempotencyStore,
  InputArbiter,
  Outbox,
  systemClock,
  type Clock,
} from '../../../packages/kernel/src/index.ts';
import { MemoryDocumentStore, type DocumentStore } from '../../../packages/store/src/index.ts';
import { ApiRuntime, type Deps } from '../../../packages/api-runtime/src/index.ts';
import { domainRoutes, toRuntimeRoute } from '../../../packages/domain/src/index.ts';
import { buildNativeSessionPort, type NativeSessionPort } from './native-sessions.ts';

export interface RuntimeOptions {
  store?: DocumentStore;
  clock?: Clock;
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
    idempotency: new InMemoryIdempotencyStore(clock),
    outbox: new Outbox(clock),
    arbiter: new InputArbiter(clock),
  } as Deps;

  const runtime = new ApiRuntime(deps);
  for (const spec of domainRoutes()) runtime.register(toRuntimeRoute(spec));

  return { runtime, deps, store, native: buildNativeSessionPort(deps) };
}

export { FixedClock };
