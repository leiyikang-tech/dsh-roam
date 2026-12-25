/**
 * 同步游标（说明书 5.2 / 6.3.1）
 *
 * 规则：
 *  - 每 (sessionId, deviceId) 一条游标，只增不减（CAS: UPDATE ... WHERE last_applied_seq < ?）。
 *  - 游标早于事件保留窗口时必须返回 reset_required，不允许客户端猜缺口。
 *  - 游标不是事实源：只表示"该设备已成功应用到哪一条"。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';

export interface Cursor {
  sessionId: string;
  deviceId: string;
  lastAppliedSeq: number;
  lastEventId?: string;
  updatedAt: string;
}

export type AdvanceOutcome =
  | { advanced: true; cursor: Cursor }
  | { advanced: false; reason: 'STALE_SEQ'; cursor: Cursor };

export type CursorView =
  | { state: 'valid'; cursor: Cursor }
  | { state: 'absent' }
  | { state: 'expired'; oldestAvailableSeq: number; cursor: Cursor };

export class CursorStore {
  private readonly cursors = new Map<string, Cursor>();
  private readonly clock: Clock;

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  private key(sessionId: string, deviceId: string): string {
    return `${sessionId}\u0001${deviceId}`;
  }

  advance(sessionId: string, deviceId: string, seq: number, eventId?: string): AdvanceOutcome {
    const key = this.key(sessionId, deviceId);
    const existing = this.cursors.get(key);
    if (existing && seq <= existing.lastAppliedSeq) {
      return { advanced: false, reason: 'STALE_SEQ', cursor: existing };
    }
    const cursor: Cursor = {
      sessionId,
      deviceId,
      lastAppliedSeq: seq,
      ...(eventId ? { lastEventId: eventId } : {}),
      updatedAt: this.clock.now().toISOString(),
    };
    this.cursors.set(key, cursor);
    return { advanced: true, cursor };
  }

  /** 断线续传前判定：游标是否仍在保留窗口内 */
  resolve(sessionId: string, deviceId: string, oldestAvailableSeq: number): CursorView {
    const cursor = this.cursors.get(this.key(sessionId, deviceId));
    if (!cursor) return { state: 'absent' };
    if (cursor.lastAppliedSeq > 0 && cursor.lastAppliedSeq < oldestAvailableSeq - 1) {
      return { state: 'expired', oldestAvailableSeq, cursor };
    }
    return { state: 'valid', cursor };
  }

  get(sessionId: string, deviceId: string): Cursor | undefined {
    return this.cursors.get(this.key(sessionId, deviceId));
  }

  devicesOf(sessionId: string): Cursor[] {
    return [...this.cursors.values()].filter((c) => c.sessionId === sessionId);
  }
}
