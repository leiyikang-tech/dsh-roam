/**
 * A2A 互操作层：把 Roam 的任务映射成 A2A 的 Task，并生成 Agent Card。
 *
 * 依据 A2A 规范（v1）：TaskState 取值、agent-card.json 位置、A2A-Version 头。
 * 设计见 docs/a2a-interop.md。
 */

/** A2A TaskState（proto 风格枚举，与规范 4.1.3 一致） */
export type A2ATaskState =
  | 'TASK_STATE_UNSPECIFIED'
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_REJECTED'
  | 'TASK_STATE_AUTH_REQUIRED';

/** Roam 任务状态（packages/state-machines 的 Task 机器） */
export type RoamTaskState = 'QUEUED' | 'RUNNING' | 'WAITING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export const A2A_SPEC_VERSION = '1.0';
export const A2A_AGENT_CARD_PATH = '/.well-known/agent-card.json';
export const A2A_VERSION_HEADER = 'A2A-Version';
export const ROAM_EXTENSION_URI = 'https://dsh-roam.dev/a2a/extensions/governance/v1';

/** Roam → A2A。PAUSED 在 A2A 没有对应值，用 WORKING + 扩展元数据表达，避免丢信息 */
const TO_A2A: Record<RoamTaskState, A2ATaskState> = {
  QUEUED: 'TASK_STATE_SUBMITTED',
  RUNNING: 'TASK_STATE_WORKING',
  WAITING: 'TASK_STATE_INPUT_REQUIRED',
  PAUSED: 'TASK_STATE_WORKING',
  COMPLETED: 'TASK_STATE_COMPLETED',
  FAILED: 'TASK_STATE_FAILED',
  CANCELLED: 'TASK_STATE_CANCELED',
};

/** A2A → Roam。REJECTED / AUTH_REQUIRED 归到 Roam 已有的两个语义位 */
const FROM_A2A: Record<A2ATaskState, RoamTaskState | null> = {
  TASK_STATE_UNSPECIFIED: null,
  TASK_STATE_SUBMITTED: 'QUEUED',
  TASK_STATE_WORKING: 'RUNNING',
  TASK_STATE_COMPLETED: 'COMPLETED',
  TASK_STATE_FAILED: 'FAILED',
  TASK_STATE_CANCELED: 'CANCELLED',
  TASK_STATE_INPUT_REQUIRED: 'WAITING',
  TASK_STATE_REJECTED: 'FAILED',
  TASK_STATE_AUTH_REQUIRED: 'WAITING',
};

export interface RoamTaskLike {
  taskId: string;
  title: string;
  goal?: string;
  state: RoamTaskState;
  priority?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  waitingOn?: string;
  lastNote?: string;
  tenantId?: string;
}

export interface A2ATask {
  id: string;
  contextId?: string;
  status: {
    state: A2ATaskState;
    timestamp: string;
    message?: { role: 'agent'; parts: Array<{ text: string }>; messageId: string };
  };
  metadata: {
    'dsh-roam': {
      taskId: string;
      state: RoamTaskState;
      version: number;
      priority?: string;
      waitingOn?: string;
      paused?: boolean;
      tenantId?: string;
    };
  };
}

export function toA2ATask(task: RoamTaskLike, contextId?: string): A2ATask {
  const state = TO_A2A[task.state];
  const paused = task.state === 'PAUSED';
  // 线程停了但没人给结论：回执里要带上"要判断什么"，否则对端只知道"完成了"
  const settle =
    task.state === 'COMPLETED' || task.state === 'FAILED'
      ? (task.state === 'FAILED'
          ? '这条线程失败了，请给出结论：等你看 / 在等人 / 就这样算了'
          : '这条线程干完了，请给出结论：等你看 / 在等人 / 没事了')
      : '';
  const note = [task.waitingOn ?? task.lastNote, settle].filter(Boolean).join('\n') || undefined;

  return {
    id: task.taskId,
    // contextId 必须来自映射表（见 context-map.ts），不再用 tenant: 前缀直接拼
    ...(contextId ? { contextId } : {}),
    status: {
      state,
      timestamp: task.updatedAt,
      ...(note
        ? {
            message: {
              role: 'agent' as const,
              parts: [{ text: note }],
              messageId: `msg_${task.taskId}_${task.version}`,
            },
          }
        : {}),
    },
    metadata: {
      'dsh-roam': {
        taskId: task.taskId,
        state: task.state,
        version: task.version,
        ...(task.priority ? { priority: task.priority } : {}),
        ...(task.waitingOn ? { waitingOn: task.waitingOn } : {}),
        ...(paused ? { paused: true } : {}),
        ...(task.tenantId ? { tenantId: task.tenantId } : {}),
          // 结构化的一份：对端拿到就能直接选，不用再解析那句话
          ...(settle
            ? {
                settle: {
                  needed: true,
                  ask: task.state === 'FAILED' ? '失败了，接下来怎么办？' : '干完了，下一步是什么？',
                  options: ['ready', 'waiting', 'idle'],
                },
              }
            : {}),
      },
    },
  };
}

export interface A2ATaskLike {
  id?: string;
  status?: { state?: string };
  metadata?: Record<string, unknown>;
}

/** A2A → Roam：优先信扩展元数据里的原始状态（可分辨 PAUSED），否则按枚举映射 */
export function fromA2ATask(input: A2ATaskLike): { taskId: string; state: RoamTaskState | null; originalState?: RoamTaskState } {
  const taskId = input.id ?? '';
  const meta = (input.metadata?.['dsh-roam'] ?? {}) as { state?: RoamTaskState };
  const declared = input.status?.state;

  if (meta.state && TO_A2A[meta.state]) {
    return { taskId, state: meta.state, originalState: meta.state };
  }
  if (!declared) return { taskId, state: null };
  const mapped = FROM_A2A[declared as A2ATaskState];
  return { taskId, state: mapped ?? null };
}

/** A2A 的终态：到达后不再接受新消息（规范 3.1.1 明确列出） */
export const A2A_TERMINAL_STATES: ReadonlySet<A2ATaskState> = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
]);

/** 入站请求的版本头校验：缺头不拒（宽松），版本不匹配则拒（严格） */
export function checkA2AVersion(headerValue: string | undefined): { ok: true } | { ok: false; reason: string } {
  if (!headerValue) return { ok: true };
  const major = headerValue.split('.')[0];
  if (major === A2A_SPEC_VERSION.split('.')[0]) return { ok: true };
  return { ok: false, reason: `unsupported A2A-Version ${headerValue}（支持 ${A2A_SPEC_VERSION}.x）` };
}

export interface AgentCardInput {
  name: string;
  description: string;
  url: string;
  version: string;
  skillIds: string[];
  auth: 'oauth2' | 'mtls' | 'bearer';
  authorizationServer?: string;
  provider?: { organization: string; url: string };
}

export interface AgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  version: string;
  capabilities: { streaming: boolean; pushNotifications: boolean; extendedAgentCard: boolean };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: Array<{ id: string; name: string; description: string; tags: string[] }>;
  securitySchemes: Record<string, unknown>;
  security: Array<Record<string, string[]>>;
  extensions: Array<{ uri: string; description: string; required: boolean }>;
  provider?: { organization: string; url: string };
}

export function buildAgentCard(input: AgentCardInput): AgentCard {
  const securitySchemes: Record<string, unknown> =
    input.auth === 'oauth2'
      ? {
          oauth2: {
            type: 'oauth2',
            flows: {
              authorizationCode: {
                authorizationUrl: `${input.authorizationServer ?? input.url}/oauth/authorize`,
                tokenUrl: `${input.authorizationServer ?? input.url}/oauth/token`,
                scopes: { 'task.write': '创建与推进任务', 'task.read': '读取任务' },
              },
            },
          },
        }
      : input.auth === 'mtls'
        ? { mtls: { type: 'mutualTLS' } }
        : { bearer: { type: 'http', scheme: 'bearer' } };

  return {
    protocolVersion: A2A_SPEC_VERSION,
    name: input.name,
    description: input.description,
    url: input.url,
    version: input.version,
    capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: true },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: input.skillIds.map((id) => ({
      id,
      name: id,
      description: `Roam 能力：${id}`,
      tags: ['dsh-roam', id.split('.')[0] ?? 'task'],
    })),
    securitySchemes,
    security: [Object.fromEntries(Object.keys(securitySchemes).map((key) => [key, []]))],
    extensions: [
      {
        uri: ROAM_EXTENSION_URI,
        description: '租户、审批摘要、任务版本与暂停语义（A2A 原生没有这些字段）',
        required: false,
      },
    ],
    ...(input.provider ? { provider: input.provider } : {}),
  };
}
