/**
 * 内存 Store：把 kernel 组件按设计文档的边界串起来，供 Sprint 0 的 API 骨架与端到端用例使用。
 * 生产实现替换点：每个字段组对应一张表（见 db/migrations/0001_core.sql），方法签名保持不变。
 */
import {
  CursorStore,
  InMemoryIdempotencyStore,
  InputArbiter,
  Outbox,
  systemClock,
  type Clock,
  type EventEnvelope,
} from '../../../packages/kernel/src/index.ts';

export interface InteractionRecord {
  requestId: string;
  tenantId: string;
  assigneePrincipalIds: string[];
  targetOperation: string;
  targetOperationDigest: string;
  requestVersion: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
  expiresAt: string;
  delegationActive: boolean;
  usedNonces: Set<string>;
  decisionId?: string;
  decidedBy?: string;
}

export interface TaskRecord {
  taskId: string;
  tenantId: string;
  state: string;
  version: number;
  guards: Set<string>;
}

export interface SessionEventRecord {
  eventId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface SessionRecord {
  sessionId: string;
  tenantId: string;
  version: number;
  events: SessionEventRecord[];
  oldestAvailableSeq: number;
}

export class Store {
  readonly clock: Clock;
  readonly idempotency: InMemoryIdempotencyStore;
  readonly outbox: Outbox;
  readonly cursors: CursorStore;
  readonly arbiter: InputArbiter;
  readonly sessions = new Map<string, SessionRecord>();
  readonly interactions = new Map<string, InteractionRecord>();
  readonly tasks = new Map<string, TaskRecord>();
  readonly published: EventEnvelope[] = [];

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
    this.idempotency = new InMemoryIdempotencyStore(clock);
    this.outbox = new Outbox(clock);
    this.cursors = new CursorStore(clock);
    this.arbiter = new InputArbiter(clock);
  }

  seedSession(sessionId: string, tenantId: string, eventCount = 3): SessionRecord {
    const events: SessionEventRecord[] = [];
    for (let i = 1; i <= eventCount; i += 1) {
      events.push({
        eventId: `evt_seed_${sessionId}_${i}`,
        seq: i,
        type: i === 1 ? 'session/created' : 'assistant/message',
        payload: { index: i },
        createdAt: this.clock.now().toISOString(),
      });
    }
    const rec: SessionRecord = {
      sessionId,
      tenantId,
      version: 1,
      events,
      oldestAvailableSeq: 1,
    };
    this.sessions.set(sessionId, rec);
    return rec;
  }
}
