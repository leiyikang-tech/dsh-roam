/**
 * A2A 服务端：JSON-RPC 2.0 绑定 + Agent Card。
 *
 * 方法：SendMessage / GetTask / CancelTask / ListTasks / SendStreamingMessage。
 *
 * SendStreamingMessage 走 SSE：先回一条任务快照，之后每次状态变化推一条，
 * 到终态（或用完超时预算）再推最后一条并结束。超时不会被当成失败——
 * 事件里会明确写 `final: false, reason: 'timeout'`，订阅方可以继续 GetTask 轮询。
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

/** 流式事件：event 名 + JSON-RPC 响应体（或终态标记） */
export interface A2AStreamEvent {
  event: 'task' | 'error';
  data: JsonRpcResponse;
}

export interface A2AStreamOptions {
  /** 最长推流时间，超时推最后一条并结束（默认 30 秒） */
  timeoutMs?: number;
  /** 轮询任务状态的间隔（默认 200ms） */
  intervalMs?: number;
}

export interface A2AServerOptions {
  port: TaskPort;
  mapper: ContextMapper;
  /** 技能列表（可由契约生成） */
  skillIds?: string[];
  version?: string;
  /** 卡片里声明的认证方式；默认 bearer（对应 ROAM_TOKENS）。没实现授权服务器就别写 oauth2 */
  auth?: 'bearer' | 'oauth2' | 'mtls';
  authorizationServer?: string;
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

    // 跨机重试去重：同一 messageId 已经建过任务就回放那一条，而不是再建一条
    if (port.findByMessage) {
      const seenTaskId = await port.findByMessage(tenantId, message.messageId);
      if (seenTaskId) {
        const replay = await port.get(tenantId, seenTaskId);
        if (replay) return toWire(replay);
      }
    }

    const taskId = newTaskId();
    const contextId =
      message.contextId ??
      (await mapper.toContextId({ tenantId, scope: 'task', scopeId: taskId }));
    const created = await port.create({ tenantId, title, goal: textOf(message.parts), taskId, contextId });
    await port.recordMessage?.(tenantId, message.messageId, created.taskId);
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

  /**
   * SendStreamingMessage：按任务状态变化推 SSE。
   *
   * 语义（不假装有后台执行器）：
   *   - 立即推一条当前任务快照（event: task，final=false）
   *   - 每次状态变化再推一条
   *   - 到了终态推最后一条 final=true 并结束
   *   - 超时未到终态：推一条 final=false + reason=timeout 并结束，由订阅方继续轮询
   */
  async function streamTask(
    tenantId: string,
    taskId: string,
    emit: (event: A2AStreamEvent) => void,
    options: A2AStreamOptions = {},
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const intervalMs = options.intervalMs ?? 200;
    const deadline = Date.now() + timeoutMs;

    let lastState: string | null = null;
    let emitted = 0;

    for (;;) {
      const record = await port.get(tenantId, taskId);
      if (!record) {
        emit({ event: 'error', data: fail(null, A2A_TASK_NOT_FOUND, '任务不存在') });
        return;
      }
      const task = await toWire(record);
      const state = task.status.state;
      const terminal = A2A_TERMINAL_STATES.has(state);

      if (state !== lastState) {
        lastState = state;
        emitted += 1;
        emit({ event: 'task', data: ok(null, { task, final: terminal }) });
      }

      if (terminal) return;

      if (Date.now() >= deadline) {
        emit({ event: 'task', data: ok(null, { task, final: false, reason: 'timeout' }) });
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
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
        // 只有真的实现了授权服务器才敢在卡片里写 oauth2；否则写 bearer（用 ROAM_TOKENS 的静态令牌）
        auth: options.auth ?? 'bearer',
        ...(options.authorizationServer ? { authorizationServer: options.authorizationServer } : {}),
      });
    },

    /**
     * 处理 SendStreamingMessage：先 SendMessage 建/追加任务，再按状态变化推事件。
     * 非流式方法一律拒绝（返回 -32004），避免"以为在流式其实一次性"。
     */
    async handleStreaming(
      payload: JsonRpcRequest,
      context: { tenantId: string; headers?: Record<string, string | undefined> },
      emit: (event: A2AStreamEvent) => void,
      options: A2AStreamOptions = {},
    ): Promise<void> {
      const versionCheck = checkA2AVersion(context.headers?.['a2a-version']);
      if (!versionCheck.ok) {
        emit({ event: 'error', data: fail(payload?.id, RPC_INVALID_REQUEST, versionCheck.reason) });
        return;
      }
      if (payload?.method !== 'SendStreamingMessage') {
        emit({ event: 'error', data: fail(payload?.id, A2A_UNSUPPORTED_OPERATION, '该入口只用于 SendStreamingMessage') });
        return;
      }

      const params = (payload.params ?? {}) as Record<string, unknown>;
      try {
        const task = (await sendMessage(context.tenantId, params)) as A2ATask;
        await streamTask(context.tenantId, task.id, emit, options);
      } catch (error) {
        if (error instanceof TaskNotFoundError) {
          emit({ event: 'error', data: fail(payload.id, A2A_TASK_NOT_FOUND, error.message) });
          return;
        }
        if (error instanceof TaskNotCancelable) {
          emit({ event: 'error', data: fail(payload.id, A2A_TASK_NOT_CANCELABLE, error.message) });
          return;
        }
        if (error instanceof InvalidParams || error instanceof UnknownContextError || error instanceof ContextTenantMismatchError) {
          emit({ event: 'error', data: fail(payload.id, RPC_INVALID_PARAMS, error.message) });
          return;
        }
        emit({ event: 'error', data: fail(payload.id, RPC_INTERNAL, String((error as Error)?.message ?? error)) });
      }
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
            return {
              status: 200,
              body: fail(payload.id, A2A_UNSUPPORTED_OPERATION, '流式请走 POST /a2a 的 SSE 通道（Accept: text/event-stream）'),
            };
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
