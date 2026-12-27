/**
 * A2A contextId 映射表。
 *
 * A2A 的 contextId 是"对话上下文"的不透明标识；Roam 的租户/会话/任务才是真实维度。
 * 直接把 `tenant:<id>` 塞进去有两个问题：租户名外泄、且可以被猜。所以走映射表：
 *
 *   (tenantId, scopeId) ──▶ ctx_<32 hex>（不可猜、不含租户明文）──▶ (tenantId, scopeId)
 *
 * 规则：
 * 1. 同一 (tenant, scope) 反复转换得到同一个 contextId（幂等，便于对端复用）。
 * 2. 未知 contextId 一律视为无效，绝不按前缀猜。
 * 3. 拿别人的 contextId 进来会被租户校验拒掉（防跨租户串话）。
 */
import { randomBytes } from 'node:crypto';

export type ContextScope = 'task' | 'session' | 'workspace';

export interface ContextBinding {
  contextId: string;
  tenantId: string;
  scope: ContextScope;
  scopeId: string;
  createdAt: string;
}

export interface ContextStore {
  get(contextId: string): Promise<ContextBinding | null>;
  getByScope(tenantId: string, scope: ContextScope, scopeId: string): Promise<ContextBinding | null>;
  put(binding: ContextBinding): Promise<void>;
}

export class MemoryContextStore implements ContextStore {
  private readonly byId = new Map<string, ContextBinding>();
  private readonly byScope = new Map<string, string>();

  private static key(tenantId: string, scope: ContextScope, scopeId: string): string {
    return `${tenantId}\u0000${scope}\u0000${scopeId}`;
  }

  async get(contextId: string): Promise<ContextBinding | null> {
    const found = this.byId.get(contextId);
    return found ? { ...found } : null;
  }

  async getByScope(tenantId: string, scope: ContextScope, scopeId: string): Promise<ContextBinding | null> {
    const id = this.byScope.get(MemoryContextStore.key(tenantId, scope, scopeId));
    return id ? this.get(id) : null;
  }

  async put(binding: ContextBinding): Promise<void> {
    this.byId.set(binding.contextId, { ...binding });
    this.byScope.set(MemoryContextStore.key(binding.tenantId, binding.scope, binding.scopeId), binding.contextId);
  }
}

export class UnknownContextError extends Error {
  readonly code = 'CONTEXT_NOT_FOUND';

  constructor(contextId: string) {
    super(`未知的 A2A contextId：${contextId}`);
    this.name = 'UnknownContextError';
  }
}

export class ContextTenantMismatchError extends Error {
  readonly code = 'CONTEXT_TENANT_MISMATCH';

  constructor(contextId: string) {
    super(`contextId ${contextId} 不属于当前租户`);
    this.name = 'ContextTenantMismatchError';
  }
}

export interface ContextMapperOptions {
  store?: ContextStore;
  clock?: () => Date;
  /** 生成 contextId；测试可注入确定性实现 */
  idFactory?: () => string;
}

export class ContextMapper {
  private readonly store: ContextStore;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;

  constructor(options: ContextMapperOptions = {}) {
    this.store = options.store ?? new MemoryContextStore();
    this.clock = options.clock ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => `ctx_${randomBytes(16).toString('hex')}`);
  }

  /** 内部维度 → A2A contextId；已存在则复用，保证幂等 */
  async toContextId(input: { tenantId: string; scope: ContextScope; scopeId: string }): Promise<string> {
    const existing = await this.store.getByScope(input.tenantId, input.scope, input.scopeId);
    if (existing) return existing.contextId;

    const binding: ContextBinding = {
      contextId: this.idFactory(),
      tenantId: input.tenantId,
      scope: input.scope,
      scopeId: input.scopeId,
      createdAt: this.clock().toISOString(),
    };
    await this.store.put(binding);
    return binding.contextId;
  }

  /** A2A contextId → 内部维度；查不到就报错，不做任何前缀推断 */
  async fromContextId(contextId: string): Promise<ContextBinding> {
    const binding = await this.store.get(contextId);
    if (!binding) throw new UnknownContextError(contextId);
    return binding;
  }

  /** 带租户校验的解析：跨租户的 contextId 视同不存在，但错误码区分开 */
  async resolveForTenant(contextId: string, tenantId: string): Promise<ContextBinding> {
    const binding = await this.fromContextId(contextId);
    if (binding.tenantId !== tenantId) throw new ContextTenantMismatchError(contextId);
    return binding;
  }
}
