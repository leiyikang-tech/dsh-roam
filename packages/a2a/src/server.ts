/**
 * A2A 服务端：JSON-RPC 2.0 绑定 + Agent Card。
 *
 * 方法：SendMessage / GetTask / CancelTask / ListTasks；
 * SendStreamingMessage 暂不支持（返回 -32601，而不是假装流式）。
 *
 * 安全：租户由上游（网关/鉴权层）给出；跨租户取任务一律当作不存在，不泄露存在性。
 */
import { ContextMapper, UnknownContextError, ContextTenantMismatchError } from './context-map.ts';
import { buildAgentCard, checkA2AVersion, A2A_TERMINAL_STATES, toA2ATask, type A2ATask } from './index.ts';
import { randomBytes } from 'node:crypto';

const newTaskId = () => `task_${randomBytes(10).toString('hex').toUpperCase()}`;
import {
  InvalidTransitionError,
  TaskEvidenceRequiredError,
  TaskNotFoundError,
  type TaskPort,
  type TaskRecord,
} from './task-port.ts';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: string | number | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export interface A2AServerOptions {
  port: TaskPort;
  mapper: ContextMapper;
  /** 技能列表（可由契约生成） */
  skillIds?: string[];
  version?: string;
}

const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;
const RPC_INTERNAL = -32603;
const A2A_TASK_NOT_FOUND = -32001;
const A2A_TASK_NOT_CANCELABLE = -32002;
const A2A_UNSUPPORTED_OPERATION = -32004;

function textOf(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
    .filter(Boolean)
    .join('\n');
}

export function createA2AServer(options: A2AServerOptions) {
  const { port, mapper } = options;

  const ok = (id: JsonRpcRequest['id'], result: unknown): JsonRpcSuccess => ({ jsonrpc: '2.0', id: id ?? null, result });
  const fail = (id: JsonRpcRequest['id'], code: number, message: string, data?: unknown): JsonRpcFailure => ({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });

  const toWire = async (record: TaskRecord): Promise<A2ATask> => {
    const contextId = record.contextId ?? (await mapper.toContextId({ tenantId: record.tenantId, scope: 'task', scopeId: record.taskId }));
    return toA2ATask(record, contextId);
  };

  async function sendMessage(tenantId: string, params: Record<string, unknown>): Promise<unknown> {
    const message = params.message as
      | { messageId?: string; role?: string; parts?: unknown; taskId?: string; contextId?: string; metadata?: Record<string, unknown> }
      | undefined;
    if (!message || typeof message !== 'object') throw new InvalidParams('message 必填');
    if (!message.messageId) throw new InvalidParams('message.messageId 必填');

    // 带 taskId：追加消息；终态任务拒绝
    if (message.taskId) {
      const existing = await port.get(tenantId, message.taskId);
      if (!existing) throw new TaskNotFoundError(message.taskId);
      if (A2A_TERMINAL_STATES.has(toA2ATask(existing).status.state)) {
        throw new TaskNotCancelable('任务已结束，不能再接收消息');
      }
      const updated = await port.appendMessage(tenantId, existing.taskId, message.messageId, textOf(message.parts));
      return toWire(updated);
    }

    // 不带 taskId：建任务。contextId 先算好再落库，避免"返回时有、库里没有"
    const title = textOf(message.parts).trim().slice(0, 120) || 'A2A 任务';
    if (message.contextId) await mapper.resolveForTenant(message.contextId, tenantId);

    const taskId = newTaskId();
    const contextId =
      message.contextId ??
      (await mapper.toContextId({ tenantId, scope: 'task', scopeId: taskId }));
    const created = await port.create({ tenantId, title, goal: textOf(message.parts), taskId, contextId });
    return toWire(created);
  }

  async function getTask(tenantId: string, params: Record<string, unknown>) {
    const id = String(params.id ?? '');
    if (!id) throw new InvalidParams('id 必填');
    const record = await port.get(tenantId, id);
    if (!record) throw new TaskNotFoundError(id);
    return toWire(record);
  }

  async function cancelTask(tenantId: string, params: Record<string, unknown>) {
    const id = String(params.id ?? '');
    if (!id) throw new InvalidParams('id 必填');
    const record = await port.get(tenantId, id);
    if (!record) throw new TaskNotFoundError(id);
    const state = toA2ATask(record).status.state;
    if (A2A_TERMINAL_STATES.has(state)) throw new TaskNotCancelable(`任务已是终态：${state}`);
    const cancelled = await port.transition(tenantId, id, 'cancel', { note: 'A2A CancelTask' });
    return toWire(cancelled);
  }

  async function listTasks(tenantId: string, params: Record<string, unknown>) {
    const limit = typeof params.pageSize === 'number' ? params.pageSize : undefined;
    const contextId = typeof params.contextId === 'string' ? params.contextId : undefined;
    if (contextId) await mapper.resolveForTenant(contextId, tenantId);
    const records = await port.list(tenantId, { contextId, limit });
    return { tasks: await Promise.all(records.map(toWire)) };
  }

  class InvalidParams extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'InvalidParams';
    }
  }

  class TaskNotCancelable extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'TaskNotCancelable';
    }
  }

  return {
    /** Agent Card：直接放在 /.well-known/agent-card.json */
    agentCard(baseUrl: string) {
      return buildAgentCard({
        name: 'DSH Roam',
        description: '跨设备任务接续与治理：任务可被外部 Agent 接续，审批与隔离仍由 Roam 裁决',
        url: `${baseUrl.replace(/\/+$/, '')}/a2a`,
        version: options.version ?? '0.1.0',
        skillIds: options.skillIds ?? ['task.receive', 'task.query', 'task.cancel'],
        auth: 'oauth2',
      });
    },

    /** 处理一次 JSON-RPC 调用 */
    async handleJsonRpc(
      payload: JsonRpcRequest,
      context: { tenantId: string; headers?: Record<string, string | undefined> },
    ): Promise<{ status: number; body: JsonRpcResponse }> {
      const versionCheck = checkA2AVersion(context.headers?.['a2a-version']);
      if (!versionCheck.ok) {
        return { status: 400, body: fail(payload?.id, RPC_INVALID_REQUEST, versionCheck.reason) };
      }
      if (!payload || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
        return { status: 400, body: fail(payload?.id, RPC_INVALID_REQUEST, '需要 JSON-RPC 2.0 请求') };
      }

      const params = (payload.params ?? {}) as Record<string, unknown>;
      try {
        let result: unknown;
        switch (payload.method) {
          case 'SendMessage':
            result = await sendMessage(context.tenantId, params);
            break;
          case 'GetTask':
            result = await getTask(context.tenantId, params);
            break;
          case 'CancelTask':
            result = await cancelTask(context.tenantId, params);
            break;
          case 'ListTasks':
            result = await listTasks(context.tenantId, params);
            break;
          case 'SendStreamingMessage':
            return { status: 200, body: fail(payload.id, A2A_UNSUPPORTED_OPERATION, '暂不支持流式，请用 SendMessage + GetTask 轮询') };
          default:
            return { status: 200, body: fail(payload.id, RPC_METHOD_NOT_FOUND, `未知方法：${payload.method}`) };
        }
        return { status: 200, body: ok(payload.id, result) };
      } catch (error) {
        if (error instanceof TaskNotFoundError) {
          return { status: 200, body: fail(payload.id, A2A_TASK_NOT_FOUND, error.message) };
        }
        if (error instanceof TaskNotCancelable) {
          return { status: 200, body: fail(payload.id, A2A_TASK_NOT_CANCELABLE, error.message) };
        }
        if (error instanceof InvalidTransitionError || error instanceof TaskEvidenceRequiredError) {
          return { status: 200, body: fail(payload.id, A2A_UNSUPPORTED_OPERATION, error.message) };
        }
        if (error instanceof InvalidParams) {
          return { status: 200, body: fail(payload.id, RPC_INVALID_PARAMS, error.message) };
        }
        if (error instanceof UnknownContextError || error instanceof ContextTenantMismatchError) {
          return { status: 200, body: fail(payload.id, RPC_INVALID_PARAMS, error.message) };
        }
        return { status: 500, body: fail(payload.id, RPC_INTERNAL, String((error as Error)?.message ?? error)) };
      }
    },
  };
}
