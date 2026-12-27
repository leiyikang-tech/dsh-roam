/**
 * 事件包络 + Outbox/Inbox（说明书 7.1~7.3）
 *
 * 保证：
 *  - 业务状态与事件在同一事务内提交（DB 实现见 0002 迁移；本类提供同语义内存实现）。
 *  - (aggregateId, aggregateVersion) 唯一：重复版本直接拒绝，这是乱序/重复的最后一道防线。
 *  - 至少一次投递；消费侧按 eventId 去重；聚合版本不连续时暂停并告警，不猜测。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { newId } from './ids.ts';

export const EVENT_SCHEMA_VERSION = '1.0';

export interface EventEnvelope<P = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  schemaVersion: string;
  tenantId: string;
  principalId?: string;
  workspaceId?: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  occurredAt: string;
  correlationId?: string;
  causationId?: string;
  payload: P;
}

export interface CreateEventInput<P = Record<string, unknown>> {
  eventType: string;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  payload: P;
  principalId?: string;
  workspaceId?: string;
  correlationId?: string;
  causationId?: string;
  schemaVersion?: string;
}

/** 事件族白名单（与说明书 7.2 一致）；不在白名单内的事件类型直接拒绝 */
export const EVENT_FAMILIES = [
  'roam.workspace',
  'roam.resource',
  'roam.resource.acl',
  'roam.session',
  'roam.host',
  'roam.runtime',
  'roam.task',
  'roam.interaction',
  'roam.business_approval',
  'roam.media',
  'roam.ui',
  'roam.notification',
  'roam.credential',
  'roam.device',
  'roam.policy',
  'roam.audit',
] as const;

export type EventFamily = (typeof EVENT_FAMILIES)[number];

export function eventFamilyOf(eventType: string): string {
  const parts = eventType.split('.');
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : eventType;
}

export function isKnownEventType(eventType: string): boolean {
  return (EVENT_FAMILIES as readonly string[]).includes(eventFamilyOf(eventType));
}

export class OutboxError extends Error {
  readonly kind: 'DUPLICATE_AGGREGATE_VERSION' | 'UNKNOWN_EVENT_FAMILY' | 'SENSITIVE_PAYLOAD';
  constructor(kind: OutboxError['kind'], message: string) {
    super(message);
    this.name = 'OutboxError';
    this.kind = kind;
  }
}

const SENSITIVE_KEYS = [
  'password',
  'secret',
  'token',
  'accessToken',
  'refreshToken',
  'privateKey',
  'apiKey',
  'credential',
  'authorization',
];

/** 事件 payload 脱敏检查（C-06）：命中敏感键名直接拒绝发布 */
export function assertNoSecrets(value: unknown, path = 'payload'): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoSecrets(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.some((s) => k.toLowerCase() === s.toLowerCase())) {
      throw new OutboxError('SENSITIVE_PAYLOAD', `事件 payload 含敏感字段: ${path}.${k}`);
    }
    assertNoSecrets(v, `${path}.${k}`);
  }
}

export function createEvent<P>(input: CreateEventInput<P>, clock: Clock = systemClock): EventEnvelope<P> {
  if (!isKnownEventType(input.eventType)) {
    throw new OutboxError('UNKNOWN_EVENT_FAMILY', `未登记的事件族: ${input.eventType}`);
  }
  assertNoSecrets(input.payload);
  return {
    eventId: newId('evt', clock.nowMs()),
    eventType: input.eventType,
    schemaVersion: input.schemaVersion ?? EVENT_SCHEMA_VERSION,
    tenantId: input.tenantId,
    ...(input.principalId ? { principalId: input.principalId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    aggregateVersion: input.aggregateVersion,
    occurredAt: clock.now().toISOString(),
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    ...(input.causationId ? { causationId: input.causationId } : {}),
    payload: input.payload,
  };
}

interface OutboxRecord {
  event: EventEnvelope;
  publishedAt?: string;
  attempts: number;
}

/**
 * Outbox 存储的契约。
 *
 * 异步是刻意的：多机部署时事件必须与业务状态同库提交（outbox_event），
 * 内存实现只在一个进程内成立；同步签名会把"每副本各发一遍"锁死在类型里。
 */
export interface OutboxStore {
  append(event: EventEnvelope): Promise<void>;
  pending(limit?: number): Promise<EventEnvelope[]>;
  markPublished(eventId: string): Promise<void>;
  recordAttempt(eventId: string): Promise<number>;
}

export class Outbox implements OutboxStore {
  private readonly records = new Map<string, OutboxRecord>();
  private readonly aggregateVersions = new Map<string, Set<number>>();
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  async append(event: EventEnvelope): Promise<void> {
    const versions = this.aggregateVersions.get(event.aggregateId) ?? new Set<number>();
    if (versions.has(event.aggregateVersion)) {
      throw new OutboxError(
        'DUPLICATE_AGGREGATE_VERSION',
        `聚合 ${event.aggregateId} 已存在版本 ${event.aggregateVersion}`,
      );
    }
    versions.add(event.aggregateVersion);
    this.aggregateVersions.set(event.aggregateId, versions);
    this.records.set(event.eventId, { event, attempts: 0 });
  }

  async pending(limit = Number.POSITIVE_INFINITY): Promise<EventEnvelope[]> {
    return [...this.records.values()]
      .filter((r) => !r.publishedAt)
      .sort((a, b) => a.event.occurredAt.localeCompare(b.event.occurredAt))
      .slice(0, limit)
      .map((r) => r.event);
  }

  async markPublished(eventId: string): Promise<void> {
    const rec = this.records.get(eventId);
    if (!rec) return;
    rec.publishedAt = this.clock.now().toISOString();
  }

  async recordAttempt(eventId: string): Promise<number> {
    const rec = this.records.get(eventId);
    if (!rec) return -1;
    rec.attempts += 1;
    return rec.attempts;
  }

  all(): EventEnvelope[] {
    return [...this.records.values()].map((r) => r.event);
  }
}

export interface DispatchReport {
  delivered: number;
  failed: number;
  deadLettered: EventEnvelope[];
}

export class OutboxDispatcher {
  private readonly outbox: OutboxStore;
  private readonly handler: (event: EventEnvelope) => void | Promise<void>;
  private readonly maxAttempts: number;

  constructor(
    outbox: OutboxStore,
    handler: (event: EventEnvelope) => void | Promise<void>,
    maxAttempts = 3,
  ) {
    this.outbox = outbox;
    this.handler = handler;
    this.maxAttempts = maxAttempts;
  }

  async drain(): Promise<DispatchReport> {
    const report: DispatchReport = { delivered: 0, failed: 0, deadLettered: [] };
    for (const event of await this.outbox.pending(this.batchLimit)) {
      try {
        await this.handler(event);
        await this.outbox.markPublished(event.eventId);
        report.delivered += 1;
      } catch {
        report.failed += 1;
        const attempts = await this.outbox.recordAttempt(event.eventId);
        if (attempts >= this.maxAttempts) {
          report.deadLettered.push(event);
        }
      }
    }
    return report;
  }

  /** 一轮最多取多少条：多副本同时 drain 时避免一个副本把队列全抢走 */
  private readonly batchLimit = 50;
}

/** 消费侧去重：同一 consumer + eventId 只处理一次 */
export class Inbox {
  private readonly seenByConsumer = new Map<string, Set<string>>();

  consume(consumer: string, eventId: string, handle: () => void): 'processed' | 'duplicate' {
    const seen = this.seenByConsumer.get(consumer) ?? new Set<string>();
    if (seen.has(eventId)) return 'duplicate';
    seen.add(eventId);
    this.seenByConsumer.set(consumer, seen);
    handle();
    return 'processed';
  }

  hasSeen(consumer: string, eventId: string): boolean {
    return this.seenByConsumer.get(consumer)?.has(eventId) ?? false;
  }
}

export type GapCheck = { ok: true } | { ok: false; expected: number; received: number };

/** 聚合版本连续性检查：不连续时消费者必须暂停并补拉，不能跳过 */
export class AggregateVersionTracker {
  private readonly lastSeen = new Map<string, number>();

  observe(aggregateId: string, version: number): GapCheck {
    const last = this.lastSeen.get(aggregateId) ?? 0;
    if (version === last + 1 || (last === 0 && version >= 1)) {
      this.lastSeen.set(aggregateId, version);
      return { ok: true };
    }
    if (version <= last) return { ok: true }; // 重复投递，幂等丢弃
    return { ok: false, expected: last + 1, received: version };
  }

  lastVersion(aggregateId: string): number {
    return this.lastSeen.get(aggregateId) ?? 0;
  }
}
