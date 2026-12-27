/**
 * 多端输入仲裁（说明书 5.3）
 *
 * 规则：
 *  - 同一 Session 的输入串行化，按进入顺序分配 arbSeq（单调）。
 *  - 以 inputId 幂等：重复提交返回首次 arbSeq，不重复入队。
 *  - 会话级锁带租约；抢不到锁返回 busy（API 层映射 429/409），不做无锁并发写。
 *  - "受理"不等于"执行"：receipt 状态为 DISPATCHING，结果通过事件/查询确认。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';

export interface InputSubmission {
  sessionId: string;
  inputId: string;
  deviceId: string;
  principalId: string;
  clientSequence: number;
  expectedSessionVersion?: number;
  payloadDigest: string;
  /** 多机仲裁要按租户隔离，内存实现可不看 */
  tenantId?: string;
}

export interface ArbitrationRecord {
  inputId: string;
  sessionId: string;
  deviceId: string;
  principalId: string;
  clientSequence: number;
  arbSeq: number;
  status: 'DISPATCHING' | 'DISPATCHED' | 'REJECTED';
  payloadDigest: string;
  receivedAt: string;
}

export type SubmitResult =
  | { kind: 'accepted'; record: ArbitrationRecord }
  | { kind: 'duplicate'; record: ArbitrationRecord }
  /** 同 inputId 但内容不同：客户端缺陷，必须显式冲突，不能当成重复提交吞掉 */
  | { kind: 'digest_conflict'; record: ArbitrationRecord }
  | { kind: 'busy'; retryAfterMs: number }
  | { kind: 'version_conflict'; expected: number; actual: number };

interface SessionState {
  nextSeq: number;
  lock?: { holder: string; expiresAt: number };
  byInputId: Map<string, ArbitrationRecord>;
  sessionVersion: number;
}

/**
 * 输入仲裁的契约。
 *
 * 异步是刻意的：多机部署时同一 Session 的输入必须由**共享状态**仲裁
 * （PostgreSQL 的 input_arbitration），内存实现只在单节点成立。
 * 见 docs/multi-node.md 缺口 2。
 */
export interface InputArbiterLike {
  submit(input: InputSubmission): Promise<SubmitResult>;
}

export class InputArbiter implements InputArbiterLike {
  private readonly sessions = new Map<string, SessionState>();
  private readonly clock: Clock;
  private readonly lockLeaseMs: number;

  constructor(clock: Clock = systemClock, lockLeaseMs = 3000) {
    this.clock = clock;
    this.lockLeaseMs = lockLeaseMs;
  }

  private state(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { nextSeq: 1, byInputId: new Map(), sessionVersion: 1 };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** Session 版本由 Session 事件推进；测试/适配层可显式更新 */
  setSessionVersion(sessionId: string, version: number): void {
    this.state(sessionId).sessionVersion = version;
  }

  async submit(input: InputSubmission): Promise<SubmitResult> {
    const s = this.state(input.sessionId);

    const existing = s.byInputId.get(input.inputId);
    if (existing) {
      // 同 inputId 不同内容属于客户端缺陷：必须让调用方看到冲突，而不是静默按首次内容处理
      if (existing.payloadDigest !== input.payloadDigest) {
        return { kind: 'digest_conflict', record: existing };
      }
      return { kind: 'duplicate', record: existing };
    }

    if (
      input.expectedSessionVersion !== undefined &&
      input.expectedSessionVersion !== s.sessionVersion
    ) {
      return {
        kind: 'version_conflict',
        expected: input.expectedSessionVersion,
        actual: s.sessionVersion,
      };
    }

    const now = this.clock.nowMs();
    if (s.lock && s.lock.expiresAt > now) {
      return { kind: 'busy', retryAfterMs: s.lock.expiresAt - now };
    }
    s.lock = { holder: input.inputId, expiresAt: now + this.lockLeaseMs };

    try {
      const record: ArbitrationRecord = {
        inputId: input.inputId,
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        principalId: input.principalId,
        clientSequence: input.clientSequence,
        arbSeq: s.nextSeq,
        status: 'DISPATCHING',
        payloadDigest: input.payloadDigest,
        receivedAt: this.clock.now().toISOString(),
      };
      s.nextSeq += 1;
      s.byInputId.set(input.inputId, record);
      return { kind: 'accepted', record };
    } finally {
      s.lock = undefined;
    }
  }

  /** dispatch 结果回写；未知结果不得重复投递，只能查询或标记 rejected */
  settle(sessionId: string, inputId: string, status: 'DISPATCHED' | 'REJECTED'): ArbitrationRecord | undefined {
    const rec = this.state(sessionId).byInputId.get(inputId);
    if (!rec) return undefined;
    rec.status = status;
    return rec;
  }

  get(sessionId: string, inputId: string): ArbitrationRecord | undefined {
    return this.state(sessionId).byInputId.get(inputId);
  }

  records(sessionId: string): ArbitrationRecord[] {
    return [...this.state(sessionId).byInputId.values()].sort((a, b) => a.arbSeq - b.arbSeq);
  }
}
