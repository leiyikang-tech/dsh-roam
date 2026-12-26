/**
 * 内部契约端口（7 项 INTERNAL，不对 HTTP 暴露）。
 * 真实实现接 DSH Session Provider；当前是进程内 Fake，用于把上层流程跑通。
 * 一旦 G2 核验给出真实签名（Q-01/Q-02），只需替换本文件，调用方不变。
 */
import { RoamError, newId, type Clock } from '../../../packages/kernel/src/index.ts';
import type { Deps } from '../../../packages/api-runtime/src/index.ts';

export interface NativeSessionHandle {
  sessionId: string;
  version: number;
  state: 'ACTIVE' | 'ARCHIVED';
  createdAt: string;
}

export interface NativeSessionPort {
  create(input: { workspaceId: string; title?: string; agentPreset?: string }): Promise<NativeSessionHandle>;
  archive(sessionId: string): Promise<NativeSessionHandle>;
  restore(sessionId: string): Promise<NativeSessionHandle>;
  version(sessionId: string): Promise<number>;
  submitApproval(input: { taskId: string; reason: string; payload?: Record<string, unknown> }): Promise<{ approvalId: string; state: string }>;
  cancelApproval(approvalId: string): Promise<{ approvalId: string; state: string }>;
  queryApproval(approvalId: string): Promise<{ approvalId: string; state: string; taskId: string }>;
}

export function buildNativeSessionPort(deps: Deps, clock: Clock = deps.clock): NativeSessionPort {
  const load = async (sessionId: string) => {
    const doc = await deps.store.get('__native__', 'native_session', sessionId);
    if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `Session ${sessionId} 不存在`);
    return doc;
  };

  return {
    async create(input) {
      const sessionId = newId('sess');
      await deps.store.put({
        id: sessionId,
        tenantId: '__native__',
        collection: 'native_session',
        data: {
          workspaceId: input.workspaceId,
          title: input.title ?? null,
          agentPreset: input.agentPreset ?? null,
          state: 'ACTIVE',
          createdAt: clock.now().toISOString(),
        },
      });
      return { sessionId, version: 1, state: 'ACTIVE', createdAt: clock.now().toISOString() };
    },

    async archive(sessionId) {
      const doc = await load(sessionId);
      const updated = await deps.store.put({
        id: sessionId,
        tenantId: '__native__',
        collection: 'native_session',
        data: { ...doc.data, state: 'ARCHIVED', archivedAt: clock.now().toISOString() },
      });
      return { sessionId, version: updated.version, state: 'ARCHIVED', createdAt: updated.createdAt };
    },

    async restore(sessionId) {
      const doc = await load(sessionId);
      const updated = await deps.store.put({
        id: sessionId,
        tenantId: '__native__',
        collection: 'native_session',
        data: { ...doc.data, state: 'ACTIVE', restoredAt: clock.now().toISOString() },
      });
      return { sessionId, version: updated.version, state: 'ACTIVE', createdAt: updated.createdAt };
    },

    async version(sessionId) {
      const doc = await load(sessionId);
      return doc.version;
    },

    async submitApproval(input) {
      const approvalId = newId('req');
      await deps.store.put({
        id: approvalId,
        tenantId: '__native__',
        collection: 'native_approval',
        data: { ...input, state: 'SUBMITTED', submittedAt: clock.now().toISOString() },
      });
      return { approvalId, state: 'SUBMITTED' };
    },

    async cancelApproval(approvalId) {
      const doc = await deps.store.get('__native__', 'native_approval', approvalId);
      if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `审批 ${approvalId} 不存在`);
      await deps.store.put({
        id: approvalId,
        tenantId: '__native__',
        collection: 'native_approval',
        data: { ...doc.data, state: 'CANCELLED', cancelledAt: clock.now().toISOString() },
      });
      return { approvalId, state: 'CANCELLED' };
    },

    async queryApproval(approvalId) {
      const doc = await deps.store.get('__native__', 'native_approval', approvalId);
      if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `审批 ${approvalId} 不存在`);
      return { approvalId, state: String(doc.data.state), taskId: String(doc.data.taskId) };
    },
  };
}
