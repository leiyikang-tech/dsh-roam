/**
 * A2A 的任务端口：把 A2A 的 SendMessage/GetTask/CancelTask 落到 Roam 的任务状态机上。
 *
 * 这里刻意不直接暴露 DocumentStore：A2A 侧只认 TaskPort，将来换 PostgreSQL 仓储
 * 或换成控制面 HTTP 客户端都不影响上层。
 */
import { apply, MACHINES } from '../../state-machines/src/index.ts';
import type { DocumentStore } from '../../store/src/index.ts';
import type { Clock } from '../../kernel/src/index.ts';
import { newId } from '../../kernel/src/index.ts';

export type TaskState = 'QUEUED' | 'RUNNING' | 'WAITING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export type TaskAction = 'start' | 'wait' | 'resume' | 'pause' | 'complete' | 'fail' | 'cancel' | 'requeue';

export interface TaskRecord {
  taskId: string;
  tenantId: string;
  title: string;
  goal?: string;
  state: TaskState;
  version: number;
  createdAt: string;
  updatedAt: string;
  waitingOn?: string;
  lastNote?: string;
  contextId?: string;
  /** A2A messageId → 已处理，用于消息去重 */
  seenMessageIds?: string[];
}

export interface CreateTaskInput {
  tenantId: string;
  title: string;
  goal?: string;
  contextId?: string;
  /** 预生成 id（服务端要先算 contextId 再落库） */
  taskId?: string;
}

export interface TaskPort {
  create(input: CreateTaskInput): Promise<TaskRecord>;
  get(tenantId: string, taskId: string): Promise<TaskRecord | null>;
  list(tenantId: string, options?: { contextId?: string; limit?: number }): Promise<TaskRecord[]>;
  transition(tenantId: string, taskId: string, action: TaskAction, evidence?: Record<string, unknown>): Promise<TaskRecord>;
  appendMessage(tenantId: string, taskId: string, messageId: string, text: string): Promise<TaskRecord>;
  /**
   * messageId → taskId 的已见记录（可选）。
   *
   * 为什么要它：跨机重试是常态（网络抖动、客户端超时重发）。没有这张表，
   * 同一个 messageId 重发一次就会在对面建出第二条任务，任务板上凭空多一条。
   * A2A 规范没强制要求，但"重试不产生重复任务"是协同的最低要求。
   */
  findByMessage?(tenantId: string, messageId: string): Promise<string | null>;
  recordMessage?(tenantId: string, messageId: string, taskId: string): Promise<void>;
}

/**
 * 任务落库的集合名。
 *
 * 必须与 domain 里 `tasks.collection` 一致（'task'），否则会出现一个真实的断裂：
 * A2A 建出来的任务，REST 的 /tasks/{taskId}/deadline|retry|side-effects 全都查不到，
 * 而契约里**没有** REST 建任务的入口——任务只能由 A2A 或插件创建。
 * 这条是 2026-12-27 用 lifecycle 测试发现的，别再改回去。
 */
export const TASK_COLLECTION = 'task';

/** messageId → taskId 的索引集合（跨机重试去重用） */
export const MESSAGE_COLLECTION = 'a2a_message';

export class DocumentTaskPort implements TaskPort {
  private readonly store: DocumentStore;
  private readonly clock: Clock;

  constructor(store: DocumentStore, clock: Clock) {
    this.store = store;
    this.clock = clock;
  }

  private toRecord(doc: { id: string; tenantId: string; data: Record<string, unknown> }): TaskRecord {
    return { ...(doc.data as unknown as TaskRecord), taskId: doc.id, tenantId: doc.tenantId };
  }

  private async load(tenantId: string, taskId: string) {
    const doc = await this.store.get(tenantId, TASK_COLLECTION, taskId);
    if (!doc) return { doc: null, record: null as TaskRecord | null };
    return { doc, record: this.toRecord(doc) };
  }

  async create(input: CreateTaskInput): Promise<TaskRecord> {
    const now = this.clock.now().toISOString();
    const record: TaskRecord = {
      taskId: input.taskId ?? newId('task'),
      tenantId: input.tenantId,
      title: input.title,
      ...(input.goal ? { goal: input.goal } : {}),
      state: 'QUEUED',
      version: 1,
      createdAt: now,
      updatedAt: now,
      ...(input.contextId ? { contextId: input.contextId } : {}),
      seenMessageIds: [],
    };
    await this.store.put({ id: record.taskId, tenantId: input.tenantId, collection: TASK_COLLECTION, data: { ...record } });
    return record;
  }

  async get(tenantId: string, taskId: string): Promise<TaskRecord | null> {
    const { record } = await this.load(tenantId, taskId);
    return record;
  }

  async list(tenantId: string, options: { contextId?: string; limit?: number } = {}): Promise<TaskRecord[]> {
    const page = await this.store.list(tenantId, TASK_COLLECTION, { limit: options.limit ?? 50 });
    const records = page.items.map((doc) => this.toRecord(doc));
    const filtered = options.contextId ? records.filter((record) => record.contextId === options.contextId) : records;
    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 状态机裁决：非法转换直接抛错，不写入 */
  async transition(tenantId: string, taskId: string, action: TaskAction, evidence: Record<string, unknown> = {}): Promise<TaskRecord> {
    const { doc, record } = await this.load(tenantId, taskId);
    if (!doc || !record) throw new TaskNotFoundError(taskId);

    const transition = MACHINES.RootTask.transitions.find(
      (candidate) => candidate.from === record.state && candidate.on === `task.${action}`,
    );
    if (!transition) {
      throw new InvalidTransitionError(record.state, action);
    }
    if (transition.guard && evidence[transition.guard] === undefined) {
      throw new TaskEvidenceRequiredError(transition.guard);
    }

    const verdict = apply(MACHINES.RootTask, record.state, transition.to);
    if (!verdict.ok) throw new InvalidTransitionError(record.state, action);

    const now = this.clock.now().toISOString();
    const next: TaskRecord = {
      ...record,
      state: transition.to as TaskState,
      version: record.version + 1,
      updatedAt: now,
      ...(action === 'wait' && typeof evidence.waitingOn === 'string' ? { waitingOn: evidence.waitingOn } : {}),
      ...(typeof evidence.note === 'string' ? { lastNote: evidence.note } : {}),
    };
    await this.store.put({ id: taskId, tenantId, collection: TASK_COLLECTION, data: { ...next }, expectedVersion: doc.version });
    return next;
  }

  async appendMessage(tenantId: string, taskId: string, messageId: string, text: string): Promise<TaskRecord> {
    const { doc, record } = await this.load(tenantId, taskId);
    if (!doc || !record) throw new TaskNotFoundError(taskId);
    const seen = record.seenMessageIds ?? [];
    if (seen.includes(messageId)) return record;

    const now = this.clock.now().toISOString();
    const next: TaskRecord = {
      ...record,
      version: record.version + 1,
      updatedAt: now,
      lastNote: text,
      seenMessageIds: [...seen, messageId],
    };
    await this.store.put({ id: taskId, tenantId, collection: TASK_COLLECTION, data: { ...next }, expectedVersion: doc.version });
    return next;
  }

  /** messageId 索引：id 里带租户前缀，避免不同租户的相同 messageId 互相覆盖 */
  private static messageKey(tenantId: string, messageId: string): string {
    return `${tenantId}:${messageId}`;
  }

  async findByMessage(tenantId: string, messageId: string): Promise<string | null> {
    const doc = await this.store.get(tenantId, MESSAGE_COLLECTION, DocumentTaskPort.messageKey(tenantId, messageId));
    const taskId = doc?.data?.taskId;
    return typeof taskId === 'string' && taskId ? taskId : null;
  }

  async recordMessage(tenantId: string, messageId: string, taskId: string): Promise<void> {
    const now = this.clock.now().toISOString();
    await this.store.put({
      id: DocumentTaskPort.messageKey(tenantId, messageId),
      tenantId,
      collection: MESSAGE_COLLECTION,
      data: { messageId, taskId, recordedAt: now },
    });
  }
}

export class TaskNotFoundError extends Error {
  readonly code = 'TASK_NOT_FOUND';

  constructor(taskId: string) {
    super(`任务不存在：${taskId}`);
    this.name = 'TaskNotFoundError';
  }
}

export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION';

  constructor(from: string, action: string) {
    super(`任务在 ${from} 状态下不能执行 ${action}`);
    this.name = 'InvalidTransitionError';
  }
}

export class TaskEvidenceRequiredError extends Error {
  readonly code = 'EVIDENCE_REQUIRED';

  constructor(guard: string) {
    super(`该转换需要证据：${guard}`);
    this.name = 'TaskEvidenceRequiredError';
  }
}
