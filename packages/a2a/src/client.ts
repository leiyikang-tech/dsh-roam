/**
 * A2A 客户端：把任务派给外部 Agent，或查询/取消对端任务。
 *
 * 只用 fetch，不引依赖；错误统一成 A2AError（带 JSON-RPC code），
 * 便于调用方区分"任务不存在"（-32001）和"网络不通"。
 */
import { A2A_VERSION_HEADER, A2A_SPEC_VERSION, type A2ATask } from './index.ts';

export interface A2AClientOptions {
  /** 形如 https://peer.example.com/a2a */
  endpoint: string;
  token?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SendMessageInput {
  text: string;
  taskId?: string;
  contextId?: string;
  messageId?: string;
  metadata?: Record<string, unknown>;
}

export class A2AError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'A2AError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const newMessageId = () => `msg_${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;

export class A2AClient {
  private readonly options: A2AClientOptions;
  private nextId = 1;

  constructor(options: A2AClientOptions) {
    this.options = options;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      [A2A_VERSION_HEADER.toLowerCase()]: A2A_SPEC_VERSION,
      ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}),
      ...(this.options.headers ?? {}),
    };
  }

  /** 读取对端 Agent Card（用 endpoint 的 origin + 固定路径） */
  async agentCard(): Promise<unknown> {
    const url = new URL(this.options.endpoint);
    const response = await this.fetchImpl(`${url.origin}/.well-known/agent-card.json`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    if (!response.ok) throw new A2AError(-32000, `读取 Agent Card 失败：HTTP ${response.status}`);
    return response.json();
  }

  private async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.endpoint, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw new A2AError(-32000, `对端不可达：${String((error as Error)?.message ?? error)}`);
    }

    let envelope: JsonRpcEnvelope;
    try {
      envelope = (await response.json()) as JsonRpcEnvelope;
    } catch {
      throw new A2AError(-32000, `对端返回非 JSON：HTTP ${response.status}`);
    }
    if (envelope.error) throw new A2AError(envelope.error.code, envelope.error.message, envelope.error.data);
    if (!response.ok) throw new A2AError(-32000, `HTTP ${response.status}`);
    return envelope.result;
  }

  /** 发消息：不带 taskId 就是新建任务 */
  async sendMessage(input: SendMessageInput): Promise<A2ATask> {
    const message = {
      messageId: input.messageId ?? newMessageId(),
      role: 'user',
      parts: [{ text: input.text }],
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.contextId ? { contextId: input.contextId } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    return (await this.call('SendMessage', { message })) as A2ATask;
  }

  async getTask(id: string): Promise<A2ATask> {
    return (await this.call('GetTask', { id })) as A2ATask;
  }

  async cancelTask(id: string): Promise<A2ATask> {
    return (await this.call('CancelTask', { id })) as A2ATask;
  }

  async listTasks(params: { contextId?: string; pageSize?: number } = {}): Promise<A2ATask[]> {
    const result = (await this.call('ListTasks', params)) as { tasks?: A2ATask[] };
    return result.tasks ?? [];
  }
}

/** A2A 状态 → 是否终态（用于轮询退出） */
export function isTerminal(task: A2ATask): boolean {
  return ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'].includes(
    task.status.state,
  );
}
