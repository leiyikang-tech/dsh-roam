/**
 * dsh-peer 的 MCP 客户端：streamable-HTTP，JSON-RPC 2.0，Bearer 鉴权。
 * 只实现我们需要的三个方法（initialize / tools/list / tools/call），
 * 目的是把"跨设备派活"这一层交给 dsh-peer，而不是自己再造传输。
 *
 * 契约来源（dsh-peer 0.5.5 源码实测）：
 *   POST /mcp    Authorization: Bearer <token>    X-Peer-Identity: <name>?
 *   → initialize 返回 Mcp-Session-Id，后续请求带上；响应是纯 JSON（不是 SSE）
 *   tools: peer_ask / peer_task / peer_sessions / peer_history / peer_status / room_*
 */
import { RoamError } from '../../kernel/src/index.ts';

export interface PeerClientOptions {
  /** 形如 http://192.168.1.10:38404/mcp */
  endpoint: string;
  token: string;
  /** 身份标签，写进对端的 room 记录 */
  identity?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface PeerAskInput {
  prompt: string;
  session?: string;
  mode?: 'sync' | 'async' | 'poll';
  taskId?: string;
  idempotencyKey?: string;
  timeoutMs?: number;
  require?: {
    tools?: string[];
    sandbox?: string;
    workdir?: string;
    artifacts?: boolean;
    async?: boolean;
  };
  artifacts?: Array<{ role?: string; url?: string; path?: string; sha256?: string; size?: number }>;
}

export interface PeerAskResult {
  status: string;
  taskId?: string;
  reply?: string;
  problems?: unknown;
  [key: string]: unknown;
}

export class PeerClient {
  private readonly options: PeerClientOptions;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(options: PeerClientOptions) {
    this.options = options;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${this.options.token}`,
      ...(this.options.identity ? { 'x-peer-identity': this.options.identity } : {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params });
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.endpoint, {
        method: 'POST',
        headers: this.headers(),
        body,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw new RoamError('UPSTREAM_UNAVAILABLE', `无法连接 peer：${String((error as Error).message)}`);
    }

    if (response.status === 401) {
      throw new RoamError('UNAUTHENTICATED', 'peer 拒绝了凭证（Bearer token 不匹配）');
    }
    if (response.status === 202) return null;
    if (!response.ok) {
      throw new RoamError('UPSTREAM_UNAVAILABLE', `peer 返回 HTTP ${response.status}`);
    }

    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;

    const payload = (await response.json()) as JsonRpcResponse | JsonRpcResponse[];
    const message = Array.isArray(payload) ? payload[0] : payload;
    if (!message) return null;
    if (message.error) {
      throw new RoamError('INVALID_ARGUMENT', `peer 错误：${message.error.message}`, {
        code: message.error.code,
        data: message.error.data,
      });
    }
    return message.result ?? null;
  }

  async initialize(): Promise<{ protocolVersion: string; server?: unknown }> {
    const result = (await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dsh-roam', version: '0.1.0' },
    })) as { protocolVersion?: string; serverInfo?: unknown } | null;
    // 按 MCP 规范补一个 initialized 通知，对端返回 202 即可
    await this.rpc('notifications/initialized', {});
    return { protocolVersion: result?.protocolVersion ?? 'unknown', server: result?.serverInfo };
  }

  async listTools(): Promise<Array<{ name: string; description?: string }>> {
    if (!this.sessionId) await this.initialize();
    const result = (await this.rpc('tools/list', {})) as { tools?: Array<{ name: string; description?: string }> } | null;
    return result?.tools ?? [];
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
    if (!this.sessionId) await this.initialize();
    const result = (await this.rpc('tools/call', { name, arguments: args })) as
      | { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean }
      | null;
    if (!result) throw new RoamError('UPSTREAM_UNAVAILABLE', 'peer 未返回结果');
    if (result.structuredContent !== undefined) return result.structuredContent as T;
    const text = result.content?.find((c) => c.type === 'text')?.text;
    if (result.isError) throw new RoamError('UPSTREAM_UNAVAILABLE', text ?? 'peer 工具调用失败');
    if (text === undefined) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  /** 派一个远程回合；异步模式立刻拿到 taskId */
  async ask(input: PeerAskInput): Promise<PeerAskResult> {
    return this.callTool<PeerAskResult>('peer_ask', {
      prompt: input.prompt,
      ...(input.session ? { session: input.session } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.require ? { require: input.require } : {}),
      ...(input.artifacts ? { artifacts: input.artifacts } : {}),
    });
  }

  /** 读取异步任务，waitMs 最多 300000（对端上限） */
  async task(taskId: string, waitMs = 0): Promise<PeerAskResult> {
    return this.callTool<PeerAskResult>('peer_task', { taskId, waitMs: Math.min(Math.max(waitMs, 0), 300_000) });
  }

  async status(): Promise<Record<string, unknown>> {
    return this.callTool<Record<string, unknown>>('peer_status', {});
  }
}

export class PeerDispatcher {
  private readonly client: PeerClient;

  constructor(client: PeerClient) {
    this.client = client;
  }

  /**
   * 把一个 Roam 任务派到对端：幂等键用 taskId，重复调用不会在对端跑第二遍。
   * 返回对端的 taskId，供后续 task() 轮询；不在这里做状态机——状态归调用方。
   */
  async dispatch(task: { taskId: string; title: string; goal?: string; workspaceHint?: string }): Promise<{
    peerTaskId?: string;
    status: string;
  }> {
    const prompt = [
      `任务：${task.title}`,
      task.goal ? `完成标准：${task.goal}` : '',
      task.workspaceHint ? `工作目录：${task.workspaceHint}` : '',
      '请直接开始执行；完成后给出可核验的证据（命令、退出码、关键输出）。',
    ]
      .filter(Boolean)
      .join('\n');

    const result = await this.client.ask({
      prompt,
      session: `roam-${task.taskId}`,
      mode: 'async',
      idempotencyKey: task.taskId,
    });
    return { peerTaskId: result.taskId, status: result.status };
  }
}
