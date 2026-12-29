/**
 * @local/dsh-roam — DSH Roam 任务板（Host 插件，Sprint 0 可运行切片）
 *
 * 设计依据：DSH Roam 系统设计说明书 5.5（任务状态机）、7.6（幂等）、
 * ADR-01（Session 事件只有一个事实源：本插件不写任何 session 事件）。
 *
 * 职责边界（刻意收窄，避免"骨架冒充实现"）：
 *   - 提供跨 Session、跨设备的任务账本：创建 / 查询 / 推进状态
 *   - 状态转换严格照抄 packages/state-machines 的 RootTask 机器，守卫 fail-closed
 *   - 数据落在 $DSH_HOME/roam-ledger/tasks.json（v1 本地账本；S1 换 PostgreSQL 仓储，
 *     表结构见仓库 db/migrations/0001_core.sql 的 root_task / task_attempt）
 *   - 不做：Session 事件投影、审批、凭证、媒体（等 G2 核验后再接）
 *
 * 零依赖：不 import 任何 @deepseek-ai/* 包，避免 profile 侧解析差异；
 * 工具定义直接使用注册表要求的原始 JSON Schema（与 defineTool 编译产物同形）。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const IMPL_VERSION = '0.1.12';
export const name = 'dsh-roam';
export const inject = ['tools'];

const SCHEMA_VERSION = 1;
const MAX_HISTORY = 50;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;

/** RootTask 机器：与 packages/state-machines/src/machines.ts 保持一致 */
const TASK_STATES = ['QUEUED', 'RUNNING', 'WAITING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'];
const TERMINAL_STATES = new Set(['COMPLETED', 'CANCELLED']);

/** action -> [{from, to, guard?}] */
const TRANSITIONS = {
  start: [{ from: 'QUEUED', to: 'RUNNING' }],
  wait: [{ from: 'RUNNING', to: 'WAITING', guard: 'interactionPendingOrExternalDep' }],
  resume: [
    { from: 'WAITING', to: 'RUNNING', guard: 'decisionApprovedAndDelegationValid' },
    { from: 'PAUSED', to: 'RUNNING' },
  ],
  pause: [
    { from: 'RUNNING', to: 'PAUSED', guard: 'safePointReached' },
    { from: 'WAITING', to: 'PAUSED' },
  ],
  requeue: [{ from: 'PAUSED', to: 'QUEUED' }],
  complete: [{ from: 'RUNNING', to: 'COMPLETED' }],
  fail: [
    { from: 'RUNNING', to: 'FAILED' },
    { from: 'WAITING', to: 'FAILED', guard: 'decisionRejectedOrExpired' },
  ],
  retry: [{ from: 'FAILED', to: 'QUEUED', guard: 'retryAllowlistedAndSideEffectsReconciled' }],
  cancel: [
    { from: 'QUEUED', to: 'CANCELLED' },
    { from: 'RUNNING', to: 'CANCELLED' },
    { from: 'WAITING', to: 'CANCELLED' },
    { from: 'PAUSED', to: 'CANCELLED' },
  ],
};

/** 守卫判定：缺少证据一律拒绝（fail-closed） */
const GUARDS = {
  interactionPendingOrExternalDep: (args) => nonEmpty(args.waitingOn),
  decisionApprovedAndDelegationValid: (args) => nonEmpty(args.resolution),
  safePointReached: (args) => args.safePoint === true,
  decisionRejectedOrExpired: (args) => nonEmpty(args.reason),
  retryAllowlistedAndSideEffectsReconciled: (args) =>
    args.retryAllowlisted === true && args.sideEffectsReconciled === true,
};

const ERROR_CODES = [
  'invalid_input',
  'not_found',
  'not_bound',
  'invalid_transition',
  'guard_rejected',
  'version_conflict',
  'internal_error',
];

const TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string' },
    title: { type: 'string' },
    goal: { type: 'string' },
    priority: { type: 'string', enum: ['low', 'normal', 'high'] },
    state: { type: 'string', enum: TASK_STATES },
    version: { type: 'integer' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
    dueAt: { type: 'string' },
    waitingOn: { type: 'string' },
    lastNote: { type: 'string' },
  },
  required: ['taskId', 'title', 'state', 'version', 'createdAt', 'updatedAt'],
};

const errorSchema = (codes = ERROR_CODES) => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', enum: codes },
    message: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    guard: { type: 'string' },
  },
  required: ['code', 'message'],
});

const TASK_OUTPUT = { oneOf: [TASK_SCHEMA, errorSchema()] };

const CURRENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...TASK_SCHEMA.properties,
    boundAt: { type: 'string' },
    sessionId: { type: 'string' },
  },
  required: [...TASK_SCHEMA.required, 'boundAt', 'sessionId'],
};
const CURRENT_OUTPUT = {
  oneOf: [CURRENT_SCHEMA, errorSchema(['invalid_input', 'not_bound', 'not_found', 'internal_error'])],
};
const LIST_OUTPUT = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        items: { type: 'array', items: TASK_SCHEMA },
        total: { type: 'integer' },
        counts: { type: 'object', additionalProperties: true },
      },
      required: ['items', 'total', 'counts'],
    },
    errorSchema(['invalid_input', 'internal_error']),
  ],
};

// 状态中文名。协议里仍然是 QUEUED / TASK_STATE_SUBMITTED 这类英文码，
// 这里只在"给人看的这一层"翻译——不能把码本身改掉，契约与 A2A 都按英文码解析。
const STATE_CN = {
  QUEUED: '待办',
  RUNNING: '进行中',
  WAITING: '等待',
  PAUSED: '暂停',
  COMPLETED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
};

const cnState = (state) => {
  const code = String(state ?? '').replace(/^TASK_STATE_/, '');
  return STATE_CN[code] ? `${STATE_CN[code]}（${code}）` : String(state ?? '未知');
};

const shortTime = (value) => {
  const raw = String(value ?? '');
  if (raw.length < 16) return raw;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const cnPriority = (priority) => {
  const map = { high: '高（high）', normal: '普通（normal）', low: '低（low）' };
  return map[priority] ?? String(priority ?? '');
};

const renderTask = (task) => {
  const lines = [`任务 ${task.taskId} ｜ 状态 ${cnState(task.state)} ｜ 版本 ${task.version ?? '?'}`];
  if (task.title) lines.push(`标题：${task.title}`);
  if (task.goal) lines.push(`目标：${task.goal}`);
  if (task.priority) lines.push(`优先级：${cnPriority(task.priority)}`);
  if (task.dueAt) lines.push(`截止：${shortTime(task.dueAt)}`);
  if (task.lastNote) lines.push(`最近说明：${task.lastNote}`);
  if (task.updatedAt) lines.push(`更新时间：${shortTime(task.updatedAt)}`);
  return lines.join('\n');
};

const renderList = (value) => {
  const items = Array.isArray(value.items) ? value.items : [];
  const counts = value.counts ?? {};
  const summary = Object.entries(counts)
    .map(([code, count]) => `${STATE_CN[code] ?? code} ${count}`)
    .join('、');
  const lines = [`共 ${value.total ?? items.length} 个任务${summary ? `：${summary}` : ''}`];
  for (const task of items.slice(0, 12)) {
    lines.push(`· ${task.taskId} ｜ ${cnState(task.state)} ｜ ${task.title ?? '(无标题)'}`);
  }
  if (items.length > 12) lines.push(`…另有 ${items.length - 12} 个未列出，可加 limit 或按 state 过滤`);
  const board = value.board;
  if (board) {
    lines.push(
      board.mode === 'shared'
        ? `任务板来源：共享（本机 ${board.localCount ?? 0} 个 + 对端 ${board.remoteCount ?? 0} 个，对端 ${board.peer ?? '未知'}，用时 ${board.elapsedMs ?? '?'} 毫秒）`
        : `任务板来源：仅本机${board.degraded ? `（未连上控制面：${board.degraded}）` : '（未配置 ROAM_API_URL）'}`,
    );
  }
  return lines.join('\n');
};

const renderDiagnostics = (value) => {
  const http = value.http ?? {};
  const bundle = value.bundle ?? {};
  const ledger = value.ledger ?? {};
  const board = value.board ?? {};
  const guard = value.guard ?? {};
  const HTTP_STATUS_CN = {
    registered: '已注册',
    'registered-legacy': '已注册（沿用先前注册）',
    'registration-failed': '注册失败',
    'not-attempted': '未尝试（还没挂到宿主）',
  };
  const statusText = HTTP_STATUS_CN[http.status] ?? http.status ?? '未知';
  const httpLine =
    http.status === 'registered' || http.status === 'registered-legacy'
      ? `HTTP 面：${statusText}（${http.host ?? '?'}:${http.port ?? '?'}，自请求 ${http.selfRequestStatus ?? '未测'}）`
      : `HTTP 面：${statusText}${http.message ? `（${http.message}）` : ''}`;
  const lines = [
    httpLine,
    `工具：${bundle.tools ?? '?'} 个 ｜ 引导层：${bundle.bootstrap?.bootstrap ?? '?'} ｜ 实现：${bundle.bootstrap?.implVersion ?? '?'}${bundle.bootstrap?.live ? '（热更新生效中）' : '（未生效）'}`,
    `守卫：${guard.status === 'registered' ? '已生效' : guard.status ?? '未知'}${Array.isArray(guard.tools) ? `（守着 ${guard.tools.join('、')}）` : ''}`,
    `账本：${ledger.tasks ?? 0} 个任务${
      ledger.states ? `（${Object.entries(ledger.states).map(([code, count]) => `${STATE_CN[code] ?? code} ${count}`).join('、')}）` : ''
    }，绑定 ${ledger.bindings ?? 0} 个`,
    board.mode === 'shared' ? `任务板：共享（对端 ${board.peer ?? '未知'}，远端 ${board.remoteCount ?? 0} 个）` : '任务板：仅本机',
    board.identity
      ? `身份：${board.identity.principalId} ｜ 租户 ${board.identity.tenantId} ｜ 设备 ${board.identity.deviceId}`
      : null,
    `进程：${value.pid ?? '?'}`,
  ].filter((line) => line !== null);
  return lines.join('\n');
};

const render = (_args, value) => {
  const v = value ?? {};
  try {
    if (typeof v.code === 'string' && typeof v.message === 'string') {
      return [{ type: 'text', text: `失败：${v.message}（错误码 ${v.code}）` }];
    }
    if (typeof v.peerTaskId === 'string') {
      return [
        {
          type: 'text',
          text: `已委派给 ${v.endpoint ?? '对端'}：对端任务 ${v.peerTaskId}，状态 ${cnState(v.state)}`,
        },
      ];
    }
    if (v.bundle && (v.http || v.ledger)) return [{ type: 'text', text: renderDiagnostics(v) }];
    if (Array.isArray(v.items) || v.counts) return [{ type: 'text', text: renderList(v) }];
    if (v.task && v.binding) {
      return [
        {
          type: 'text',
          text: `本会话绑定的任务：${v.binding.taskId}\n\n${renderTask(v.task)}`,
        },
      ];
    }
    if (v.taskId && v.state) return [{ type: 'text', text: renderTask(v) }];
  } catch {
    // 渲染失败就退回原始 JSON，别让"好看"影响可用性
  }
  return [{ type: 'text', text: JSON.stringify(value) }];
};
// reload-probe-2026-12-29-1531
const present = (title, kind, rawInput) => ({ card: 'generic', title, kind, rawInput });

const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

// ---------------------------------------------------------------- 账本存储

function ledgerPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(home, 'roam-ledger', 'tasks.json');
}

let writeChain = Promise.resolve();

const emptyLedger = () => ({ schemaVersion: SCHEMA_VERSION, tasks: {}, clientKeys: {}, bindings: {} });

async function loadLedger() {
  const file = ledgerPath();
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.schemaVersion !== SCHEMA_VERSION || typeof parsed.tasks !== 'object' || parsed.tasks === null) {
      return emptyLedger();
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      tasks: parsed.tasks,
      clientKeys: parsed.clientKeys ?? {},
      bindings: parsed.bindings ?? {},
    };
  } catch {
    return emptyLedger();
  }
}

/** 原子写：先写临时文件再 rename，避免半截 JSON */
function saveLedger(ledger) {
  writeChain = writeChain.then(async () => {
    const file = ledgerPath();
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
  }).catch(() => {});
  return writeChain;
}

/** task_x + Crockford 时间戳 + 计数器，保证同毫秒内也不撞 */
let counter = 0;
function newTaskId(now) {
  counter = (counter + 1) % 1296;
  const time = now.toString(32).toUpperCase().padStart(9, '0');
  const suffix = counter.toString(32).toUpperCase().padStart(2, '0');
  return `task_${time}${suffix}`;
}

function modelTask(task) {
  return {
    taskId: task.taskId,
    title: task.title,
    ...(task.goal === undefined ? {} : { goal: task.goal }),
    priority: task.priority,
    state: task.state,
    version: task.version,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.dueAt === undefined ? {} : { dueAt: task.dueAt }),
    ...(task.waitingOn === undefined ? {} : { waitingOn: task.waitingOn }),
    ...(task.lastNote === undefined ? {} : { lastNote: task.lastNote }),
  };
}

// ---------------------------------------------------------------- 操作实现

async function createTask(args, exec) {
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (title.length === 0) return { code: 'invalid_input', message: 'title 不能为空。' };
  if (title.length > 120) return { code: 'invalid_input', message: 'title 最多 120 个字符。' };

  const priority = args.priority ?? 'normal';
  if (!['low', 'normal', 'high'].includes(priority)) {
    return { code: 'invalid_input', message: 'priority 只能是 low / normal / high。' };
  }
  if (args.dueAt !== undefined && Number.isNaN(Date.parse(args.dueAt))) {
    return { code: 'invalid_input', message: 'dueAt 必须是可解析的 ISO 时间。' };
  }

  const ledger = await loadLedger();

  // 幂等：同一 clientKey 重复创建返回既有任务，不产生第二条
  const clientKey = nonEmpty(args.clientKey) ? `${exec?.agent?.session?.id ?? 'host'}:${args.clientKey}` : undefined;
  if (clientKey !== undefined) {
    const existingId = ledger.clientKeys[clientKey];
    if (existingId !== undefined && ledger.tasks[existingId] !== undefined) {
      return modelTask(ledger.tasks[existingId]);
    }
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const task = {
    taskId: newTaskId(nowMs),
    title,
    ...(nonEmpty(args.goal) ? { goal: args.goal.trim() } : {}),
    priority,
    state: 'QUEUED',
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...(args.dueAt === undefined ? {} : { dueAt: args.dueAt }),
    history: [{ at: now, action: 'create', from: null, to: 'QUEUED' }],
  };
  ledger.tasks[task.taskId] = task;
  if (clientKey !== undefined) ledger.clientKeys[clientKey] = task.taskId;
  await saveLedger(ledger);
  return modelTask(task);
}

async function listTasks(args) {
  const limit = args.limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    return { code: 'invalid_input', message: `limit 必须是 1..${MAX_LIST_LIMIT} 的整数。` };
  }
  if (args.state !== undefined && !TASK_STATES.includes(args.state)) {
    return { code: 'invalid_input', message: `state 必须是 ${TASK_STATES.join(' / ')} 之一。` };
  }

  const ledger = await loadLedger();
  const all = Object.values(ledger.tasks);
  const counts = {};
  for (const task of all) counts[task.state] = (counts[task.state] ?? 0) + 1;

  const filtered = all
    .filter((task) => (args.state === undefined ? true : task.state === args.state))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));

  return { items: filtered.slice(0, limit).map(modelTask), total: filtered.length, counts };
}

/**
 * 共享任务板：把对端（A 机）的任务并进来。
 *
 * 为什么是"合并"而不是"替换"：B 机离线时也能建任务（本地账本），联网后要能同时看到
 * 自己的和对端的。两边 taskId 空间不重叠，直接按 id 去重合并即可。
 * 对端不可达不影响本地面板：返回 degraded 标记，让界面能说清"现在看到的是本地"。
 */
/**
 * 本机身份：从运行环境里取，而不是写死。
 *
 * 之前这里硬编码 `x-principal-id: 'dsh-roam-plugin'`——那是"插件名"，不是"人"。
 * 后果：控制面无法区分是谁在操作；一旦有第二个人/第二台机器接入，审计和隔离都失效。
 *
 * 取值顺序（先显式配置，再取环境里已有的真实身份）：
 *   principal: ROAM_PRINCIPAL_ID → `dsh:<profile>:<系统用户>`（同一台机器同一 profile 稳定）
 *   tenant:    ROAM_TENANT → 'tenant-default'
 *   device:    ROAM_DEVICE_ID → 主机名
 * 这些值只是**声明**；服务端配了 ROAM_TOKENS 时以令牌绑定的身份为准，声明会被忽略。
 */
function localIdentity() {
  const env = process.env;
  const profile = (env.DSH_PROFILE ?? 'default').trim() || 'default';
  const account = (env.USERNAME ?? env.USER ?? 'unknown').trim() || 'unknown';
  const principalId = (env.ROAM_PRINCIPAL_ID ?? `dsh:${profile}:${account}`).trim();
  const tenantId = (env.ROAM_TENANT ?? 'tenant-default').trim();
  const deviceId = (env.ROAM_DEVICE_ID ?? env.COMPUTERNAME ?? env.HOSTNAME ?? 'unknown-device').trim();
  return { principalId, tenantId, deviceId };
}

async function fetchRemoteBoard({ limit }) {
  const baseUrl = (process.env.ROAM_API_URL ?? '').trim();
  if (!baseUrl) return { configured: false };
  const token = (process.env.ROAM_API_TOKEN ?? '').trim();
  const identity = localIdentity();
  const tenantId = identity.tenantId;
  const started = Date.now();
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/roam/v1/tasks?limit=${limit}`, {
      headers: {
        authorization: `Bearer ${token || 'roam-local'}`,
        'x-tenant-id': tenantId,
        'x-principal-id': identity.principalId,
        'x-device-id': identity.deviceId,
        // 宿主按 x-scopes 判权：缺了 task.read 会 403（不是 401），套件 BOARD-1 抓过这个坑
        'x-scopes': 'task.read',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      return { configured: true, ok: false, error: `HTTP ${response.status}`, baseUrl, tenantId };
    }
    const payload = await response.json();
    const items = Array.isArray(payload?.data?.items) ? payload.data.items : [];
    return {
      configured: true,
      ok: true,
      baseUrl,
      tenantId,
      elapsedMs: Date.now() - started,
      items: items.map((task) => ({
        taskId: String(task.taskId ?? task.id ?? ''),
        title: String(task.title ?? ''),
        state: String(task.state ?? 'UNKNOWN'),
        version: Number(task.version ?? 1),
        createdAt: String(task.createdAt ?? ''),
        updatedAt: String(task.updatedAt ?? ''),
        source: 'remote',
      })),
    };
  } catch (error) {
    return { configured: true, ok: false, error: String(error?.message ?? error), baseUrl, tenantId };
  }
}

/** 合并本地账本与对端任务（按 taskId 去重，远端优先展示来源标记） */
async function listBoard(args) {
  const local = await listTasks(args);
  const remote = await fetchRemoteBoard({ limit: args.limit ?? DEFAULT_LIST_LIMIT });
  if (!remote.configured) return { ...local, board: { mode: 'local' } };
  if (!remote.ok) {
    return { ...local, board: { mode: 'local', degraded: true, error: remote.error, peer: remote.baseUrl } };
  }

  const seen = new Set(local.items.map((task) => task.taskId));
  const merged = [...local.items.map((task) => ({ ...task, source: 'local' }))];
  for (const task of remote.items) {
    if (!seen.has(task.taskId)) {
      merged.push(task);
      seen.add(task.taskId);
    }
  }
  merged.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));

  return {
    items: merged.slice(0, args.limit ?? DEFAULT_LIST_LIMIT),
    total: merged.length,
    counts: local.counts,
    board: {
      mode: 'shared',
      peer: remote.baseUrl,
      tenantId: remote.tenantId,
      remoteCount: remote.items.length,
      localCount: local.items.length,
      elapsedMs: remote.elapsedMs,
    },
  };
}

async function viewTask(args) {
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  if (taskId.length === 0) return { code: 'invalid_input', message: 'taskId 必填。' };
  const ledger = await loadLedger();
  const task = ledger.tasks[taskId];
  if (task === undefined) return { code: 'not_found', message: `任务 ${taskId} 不存在。` };
  return modelTask(task);
}

/** 会话与任务的绑定：让"这个会话在做哪件事"成为可查询的事实，而不是靠上下文记忆 */
async function bindTask(args, exec) {
  const sessionId = exec?.agent?.session?.id;
  if (!nonEmpty(sessionId)) {
    return { code: 'invalid_input', message: '当前调用没有会话上下文，无法绑定。' };
  }
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  if (taskId.length === 0) return { code: 'invalid_input', message: 'taskId 必填。' };

  const ledger = await loadLedger();
  const task = ledger.tasks[taskId];
  if (task === undefined) return { code: 'not_found', message: `任务 ${taskId} 不存在。` };

  ledger.bindings[sessionId] = { taskId, boundAt: new Date().toISOString() };
  await saveLedger(ledger);
  return modelTask(task);
}

async function currentTask(_args, exec) {
  const sessionId = exec?.agent?.session?.id;
  if (!nonEmpty(sessionId)) {
    return { code: 'invalid_input', message: '当前调用没有会话上下文。' };
  }
  const ledger = await loadLedger();
  const binding = ledger.bindings[sessionId];
  if (binding === undefined) {
    return { code: 'not_bound', message: '当前会话还没有绑定 Roam 任务。' };
  }
  const task = ledger.tasks[binding.taskId];
  if (task === undefined) {
    return { code: 'not_found', message: `绑定的任务 ${binding.taskId} 已不存在。` };
  }
  return { ...modelTask(task), boundAt: binding.boundAt, sessionId };
}

async function updateTask(args) {
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  if (taskId.length === 0) return { code: 'invalid_input', message: 'taskId 必填。' };

  const candidates = TRANSITIONS[args.action];
  if (candidates === undefined) {
    return {
      code: 'invalid_input',
      message: `action 必须是 ${Object.keys(TRANSITIONS).join(' / ')} 之一。`,
    };
  }

  const ledger = await loadLedger();
  const task = ledger.tasks[taskId];
  if (task === undefined) return { code: 'not_found', message: `任务 ${taskId} 不存在。` };

  if (TERMINAL_STATES.has(task.state)) {
    return {
      code: 'invalid_transition',
      message: `${task.state} 是终态，不接受 ${args.action}。`,
      from: task.state,
    };
  }
  if (args.expectedVersion !== undefined && args.expectedVersion !== task.version) {
    return {
      code: 'version_conflict',
      message: `任务版本已变化：期望 ${args.expectedVersion}，实际 ${task.version}。`,
    };
  }

  const transition = candidates.find((t) => t.from === task.state);
  if (transition === undefined) {
    return {
      code: 'invalid_transition',
      message: `${task.state} 状态不允许 ${args.action}；允许的操作见 state 与 transition 表。`,
      from: task.state,
    };
  }
  if (transition.guard !== undefined) {
    const guard = GUARDS[transition.guard];
    if (!guard(args)) {
      return {
        code: 'guard_rejected',
        message: `守卫未满足：${transition.guard}。需要提供对应证据参数。`,
        from: task.state,
        to: transition.to,
        guard: transition.guard,
      };
    }
  }

  const now = new Date().toISOString();
  task.state = transition.to;
  task.version += 1;
  task.updatedAt = now;
  if (args.action === 'wait' && nonEmpty(args.waitingOn)) task.waitingOn = args.waitingOn.trim();
  if (args.action === 'resume') delete task.waitingOn;
  if (nonEmpty(args.note)) task.lastNote = args.note.trim();
  task.history.push({
    at: now,
    action: args.action,
    from: transition.from,
    to: transition.to,
    ...(nonEmpty(args.note) ? { note: args.note.trim() } : {}),
  });
  if (task.history.length > MAX_HISTORY) task.history = task.history.slice(-MAX_HISTORY);
  await saveLedger(ledger);
  return modelTask(task);
}

// ---------------------------------------------------------------- 工具注册

const CREATE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: '任务名（动作 + 对象），最多 120 字。' },
    goal: { type: 'string', description: '完成标准：什么结果算完成。' },
    priority: { type: 'string', enum: ['low', 'normal', 'high'], description: '缺省 normal。' },
    dueAt: { type: 'string', description: '截止时间，ISO 8601；早于当前时间不拒绝，但会在列表中显示。' },
    clientKey: {
      type: 'string',
      description: '调用方生成的幂等键。同一会话内重复提交同一 clientKey 返回既有任务，不会重复创建。',
    },
  },
  required: ['title'],
};

const LIST_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    state: { type: 'string', enum: TASK_STATES, description: '只返回该状态的任务；省略返回全部。' },
    limit: { type: 'integer', description: `返回条数 1..${MAX_LIST_LIMIT}，缺省 ${DEFAULT_LIST_LIMIT}。` },
  },
  required: [],
};

const VIEW_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: '任务 id。' },
  },
  required: ['taskId'],
};

const BIND_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: '要把当前会话绑定到的任务 id。重新绑定会覆盖旧绑定。' },
  },
  required: ['taskId'],
};

const CURRENT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
};

const UPDATE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: '任务 id。' },
    action: {
      type: 'string',
      enum: Object.keys(TRANSITIONS),
      description: '状态动作。start=开始；wait=等待人工或外部依赖；resume=恢复；pause=暂停；requeue=重新排队；complete=完成；fail=失败；retry=重试；cancel=取消。',
    },
    note: { type: 'string', description: '写入任务的进度说明，可选。' },
    expectedVersion: {
      type: 'integer',
      description: '乐观并发版本：与当前版本不一致时返回 version_conflict，不做任何修改。',
    },
    waitingOn: { type: 'string', description: 'wait 必填：在等谁/等什么。' },
    resolution: { type: 'string', description: 'resume（从 WAITING）必填：谁基于什么决定恢复。' },
    safePoint: { type: 'boolean', description: 'pause（从 RUNNING）必填且为 true：已到安全点。' },
    reason: { type: 'string', description: 'fail（从 WAITING）必填：拒绝或过期的原因。' },
    retryAllowlisted: { type: 'boolean', description: 'retry 必填且为 true：该失败在白名单内。' },
    sideEffectsReconciled: { type: 'boolean', description: 'retry 必填且为 true：副作用已对账。' },
  },
  required: ['taskId', 'action'],
};

// ---------------------------------------------------------------- HTTP 面（模式 L）

const HTTP_PREFIX = '/api/roam/v1/';

function httpMeta() {
  return {
    requestId: `req_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
    traceId: `trace_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
    serverTime: new Date().toISOString(),
    schemaVersion: '1.0',
  };
}

function sendJson(res, status, body, method) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(method === 'HEAD' ? undefined : payload);
}

const httpFail = (status, code, message) => ({ error: { code, message, retryable: false }, meta: httpMeta() });

/**
 * 只读 HTTP 面：让"DSH 当服务端"有可验证的事实（模式 L）。
 * 只有 GET/HEAD，没有写操作，因此不存在跨站改数据的风险；不发送 CORS 头，
 * 浏览器跨源读不到响应体。绑定地址由 webServer 的 host 配置决定（本机回环）。
 */
export async function handleHttpRequest(req, res) {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://x');
  // webServer 同时注册了精确路径 /roam/healthz 与前缀 /api/roam/v1/，
  // 两者都要落到同一张路由表上，否则精确路径那条会掉进"未知路由"。
  const path =
    url.pathname === '/roam/healthz'
      ? `${HTTP_PREFIX}healthz`
      : url.pathname === '/roam/tasks'
        ? `${HTTP_PREFIX}tasks`
        : url.pathname;

  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(httpFail(405, 'METHOD_NOT_ALLOWED', 'Roam HTTP 面只提供只读接口。')));
    return;
  }

  if (path === `${HTTP_PREFIX}healthz`) {
    sendJson(res, 200, {
      status: 'ok',
      component: 'dsh-roam',
      transport: 'dsh-webServer',
      schemaVersion: '1.0',
      serverTime: new Date().toISOString(),
    }, method);
    return;
  }

  if (path === `${HTTP_PREFIX}tasks`) {
    const limitRaw = url.searchParams.get('limit');
    const stateRaw = url.searchParams.get('state');
    const args = {};
    if (limitRaw !== null) args.limit = Number(limitRaw);
    if (stateRaw !== null) args.state = stateRaw;
    const result = await listBoard(args);
    if (result.code !== undefined) {
      sendJson(res, 400, { error: { code: result.code, message: result.message, retryable: false }, meta: httpMeta() }, method);
      return;
    }
    sendJson(res, 200, { data: result, meta: httpMeta() }, method);
    return;
  }

  if (path.startsWith(`${HTTP_PREFIX}tasks/`)) {
    const taskId = decodeURIComponent(path.slice(`${HTTP_PREFIX}tasks/`.length));
    if (taskId.includes('/')) {
      sendJson(res, 404, httpFail(404, 'RESOURCE_NOT_FOUND', '未知的 Roam 路由。'), method);
      return;
    }
    const result = await viewTask({ taskId });
    if (result.code === 'not_found') {
      sendJson(res, 404, httpFail(404, 'RESOURCE_NOT_FOUND', result.message), method);
      return;
    }
    if (result.code !== undefined) {
      sendJson(res, 400, { error: { code: result.code, message: result.message, retryable: false }, meta: httpMeta() }, method);
      return;
    }
    sendJson(res, 200, { data: result, meta: httpMeta() }, method);
    return;
  }

  sendJson(res, 404, httpFail(404, 'RESOURCE_NOT_FOUND', '未知的 Roam 路由。'), method);
}

/** 与 defineTool 等价的最小封装：参数已由注册表按 schema 校验，这里只补齐错误兜底 */
function tool(definition) {
  return {
    ...definition,
    async execute(args, exec) {
      try {
        return await definition.run(args ?? {}, exec);
      } catch (error) {
        return { code: 'internal_error', message: `Roam 任务操作失败：${error?.message ?? 'unknown'}` };
      }
    },
  };
}

async function recordDiagnostic(entry) {
  try {
    const file = join(dirname(ledgerPath()), 'diagnostics.json');
    await mkdir(dirname(file), { recursive: true });
    let previous = {};
    try {
      previous = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      previous = {};
    }
    await writeFile(file, `${JSON.stringify({ ...previous, ...entry, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  } catch {
    /* 诊断失败不能影响主功能 */
  }
}

/** 最近一次 HTTP 面自检结果，供 roam_diagnostics 工具读取 */
let lastHttp = { status: 'not-attempted' };

async function selfCheckHttp(webServer) {
  const detail = {
    status: 'registered',
    pid: process.pid,
    host: webServer.host,
    port: webServer.port,
  };
  try {
    // 热升级后注入给实现的是"捕获用"的 webServer 影子对象，可能没有 getOrigin；
    // 这里必须容错，否则诊断会把"面板/路由其实正常"误报成不可达。
    const origin =
      typeof webServer.getOrigin === 'function'
        ? webServer.getOrigin()
        : webServer.port > 0
          ? `http://${webServer.host}:${webServer.port}`
          : null;
    if (!origin) {
      detail.status = 'registered';
      detail.selfRequestError = '拿不到 origin（热升级后用影子 webServer 注入），路由本身仍由首次挂载注册';
      detail.reachable = null;
      return detail;
    }
    detail.origin = origin;
    const response = await fetch(`${origin}/roam/healthz`, { signal: AbortSignal.timeout(2000) });
    detail.selfRequestStatus = response.status;
    // 200 = 路由通且免鉴权；401/403 = 路由通但被上游网关拦住（同样是"可达"）
    detail.reachable = response.status === 200 || response.status === 401 || response.status === 403;
    detail.authGated = response.status === 401 || response.status === 403;
    try {
      const body = await response.json();
      detail.selfRequestBody = body;
    } catch {
      /* 非 JSON 响应不解析 */
    }
  } catch (error) {
    detail.selfRequestError = String(error?.message ?? error);
    detail.reachable = false;
  }
  lastHttp = detail;
  await recordDiagnostic({ http: detail });
}

/** 有副作用、需要"任务处于等人的决定"时拦住的工具 */
const GUARDED_TOOLS = new Set(['pwsh', 'bash', 'write', 'edit', 'run_code']);

/** 本插件注册的工具名（用于诊断：确认这一份 bundle 到底装了几个工具） */
const TOOL_NAMES = [
  'roam_task_create',
  'roam_task_list',
  'roam_task_view',
  'roam_task_update',
  'roam_task_bind',
  'roam_task_current',
  'roam_a2a_delegate',
  'roam_diagnostics',
];

/** 守卫安装结果，供 roam_diagnostics 回答"守卫生效了没有" */
let lastGuard = { status: 'not-attempted' };

/** A2A 委派参数 */
const A2A_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    endpoint: { type: 'string', description: '对端 A2A 端点，形如 https://peer.example.com/a2a' },
    text: { type: 'string', description: '交给对端做的事（自然语言）' },
    token: { type: 'string', description: 'Bearer 凭证（对端要求鉴权时）' },
    taskId: { type: 'string', description: '追加到已存在的对端任务' },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: 120 },
  },
  required: ['endpoint', 'text'],
};

const A2A_OUTPUT = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        peerTaskId: { type: 'string' },
        state: { type: 'string' },
        endpoint: { type: 'string' },
      },
      required: ['peerTaskId', 'state', 'endpoint'],
    },
    errorSchema(['invalid_input', 'upstream_unavailable', 'internal_error']),
  ],
};

/**
 * 把任务委派给外部 A2A Agent：JSON-RPC SendMessage。
 * 只发一次请求，不轮询（轮询由调用方用 A2A GetTask 决定节奏）。
 *
 * 注意错误形状：输出 schema 是扁平 `{ code, message }`（见 A2A_OUTPUT / errorSchema）。
 * 这里**不能**返回 `{ error: { … } }`——那是 HTTP 面的信封，工具面用它会直接
 * 触发 "value must match exactly one oneOf branch (matched 0)"，
 * 把可诊断的 upstream_unavailable 变成一句看不懂的校验错误。
 */
async function delegateToA2A(args) {
  const endpoint = String(args?.endpoint ?? '').trim();
  const text = String(args?.text ?? '').trim();
  if (!endpoint || !text) {
    return { code: 'invalid_input', message: 'endpoint 与 text 必填' };
  }

  const timeoutSeconds = Math.min(Math.max(Number(args?.timeoutSeconds ?? 30), 1), 120);
  const message = {
    messageId: `msg_${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`,
    role: 'user',
    parts: [{ text }],
    ...(args?.taskId ? { taskId: String(args.taskId) } : {}),
  };

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'a2a-version': '1.0',
        ...(args?.token ? { authorization: `Bearer ${args.token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'roam-a2a-1', method: 'SendMessage', params: { message } }),
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });

    let payload;
    try {
      payload = await response.json();
    } catch {
      return { code: 'upstream_unavailable', message: `对端返回非 JSON：HTTP ${response.status}` };
    }
    if (payload?.error) {
      return {
        code: 'upstream_unavailable',
        message: `对端错误 ${payload.error.code}: ${payload.error.message}`,
      };
    }
    const task = payload?.result ?? {};
    return {
      peerTaskId: String(task.id ?? ''),
      state: String(task.status?.state ?? 'unknown'),
      endpoint,
    };
  } catch (error) {
    return { code: 'upstream_unavailable', message: `连不上对端或请求中途失败：${String(error?.message ?? error)}` };
  }
}

/**
 * tools/pre-execute 权限门（契约见 DSH 扩展手册"permission-gate"）：
 * 本会话绑定的任务处于 WAITING（等人回答/等外部依赖）时，拒绝副作用工具，
 * 避免"审批还没下来就先动手"。没有绑定任务、或任务不在 WAITING 时一律放行。
 */
function installGuard(ctx) {
  if (typeof ctx?.on !== 'function') {
    lastGuard = { status: 'unsupported', reason: 'ctx.on 不存在' };
    void recordDiagnostic({ guard: lastGuard });
    return () => {};
  }
  try {
    const dispose = ctx.on('tools/pre-execute', async (exec, next) => {
      const decision = await guardDecision(exec);
      if (decision) return decision;
      return next();
    });
    lastGuard = { status: 'registered', tools: [...GUARDED_TOOLS] };
    void recordDiagnostic({ guard: lastGuard });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch (error) {
    lastGuard = { status: 'failed', error: String(error?.message ?? error) };
    void recordDiagnostic({ guard: lastGuard });
    return () => {};
  }
}

function sessionIdOf(exec) {
  const agent = exec?.agent;
  return (
    agent?.sessionId ??
    agent?.session?.id ??
    agent?.session?.sessionId ??
    exec?.sessionId ??
    null
  );
}

async function guardDecision(exec) {
  const name = String(exec?.name ?? '');
  if (!GUARDED_TOOLS.has(name)) return null;

  const sessionId = sessionIdOf(exec);
  if (!sessionId) return null;

  const ledger = await loadLedger();
  const binding = ledger.bindings[sessionId];
  if (!binding) return null;

  const task = ledger.tasks[binding.taskId];
  if (!task || task.state !== 'WAITING') return null;

  return {
    kind: 'deny',
    reason:
      `任务「${task.title}」处于 WAITING（等待：${task.waitingOn ?? '未注明'}）。` +
      '在人的决定落地前不要执行有副作用的操作：先用 roam_task_update 记录进展，' +
      '或等对方回答后再继续。',
  };
}

export function apply(ctx) {
  const disposers = [];
  disposers.push(installGuard(ctx));
  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_task_create',
      description:
        '在 DSH Roam 任务板上新建一个任务。任务独立于任何单个会话存在，因此能跨上下文压缩、重启和设备切换继续；只要这件工作在本会话结束后还要继续，或需要一个用户之后能查的共享状态，就用它。返回任务 id 与初始状态 QUEUED。',
      parameters: CREATE_PARAMETERS,
      output: { schema: TASK_OUTPUT, render },
      run: createTask,
      presentCall: (args) => present('新建 Roam 任务', 'other', args.title),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_task_list',
      description:
        '列出 DSH Roam 任务，按最近活动排序，并给出各状态的数量。开始新工作之前，用它找出上一个会话或另一台设备留下的未完成任务。',
      parameters: LIST_PARAMETERS,
      output: { schema: LIST_OUTPUT, render },
      run: listTasks,
      isConcurrencySafe: () => true,
      presentCall: (args) => present('罗列 Roam 任务', 'read', args.state ?? 'all'),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_task_update',
      description:
        '推动一个 DSH Roam 任务在生命周期中流转：start、wait、resume、pause、requeue、complete、fail、retry、cancel。转换必须在当前状态下合法，部分转换还要求提供证据参数；被拒绝的调用不会改变任何状态，并返回原因。',
      parameters: UPDATE_PARAMETERS,
      output: { schema: TASK_OUTPUT, render },
      run: updateTask,
      presentCall: (args) => present('推进 Roam 任务', 'other', args.taskId),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_task_view',
      description: '按 id 读取一个 DSH Roam 任务，包含当前状态、版本和最近一条进度说明。',
      parameters: VIEW_PARAMETERS,
      output: { schema: TASK_OUTPUT, render },
      run: viewTask,
      isConcurrencySafe: () => true,
      presentCall: (args) => present('查看 Roam 任务', 'read', args.taskId),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_task_bind',
      description:
        '把当前会话绑定到一个 DSH Roam 任务，后续轮次就能不依赖上下文找回"这个对话属于哪件事"。重复绑定会覆盖本会话之前的绑定，任务本身状态不变。',
      parameters: BIND_PARAMETERS,
      output: { schema: TASK_OUTPUT, render },
      run: bindTask,
      presentCall: (args) => present('把会话绑定到 Roam 任务', 'other', args.taskId),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_task_current',
      description:
        '读取绑定到本会话的 DSH Roam 任务。在重启、上下文压缩或更换设备之后用它来接上正确的工作，而不是靠对话记忆去猜。',
      parameters: CURRENT_PARAMETERS,
      output: { schema: CURRENT_OUTPUT, render },
      run: currentTask,
      isConcurrencySafe: () => true,
      presentCall: () => present('当前 Roam 任务', 'read'),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_a2a_delegate',
      description:
        '把一件工作委派给会说 A2A 协议（JSON-RPC SendMessage）的外部 Agent。当另一个团队或厂商运行着应当在他们那一侧把事情做完的 Agent 时用它；返回的 peerTaskId 可用 A2A GetTask 方法轮询。这是对调用方自带地址的网络请求，只指向你信任的 Agent。',
      parameters: A2A_PARAMETERS,
      output: { schema: A2A_OUTPUT, render },
      run: delegateToA2A,
      isConcurrencySafe: () => true,
      presentCall: (args) => present('通过 A2A 委派', 'other', args.endpoint),
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      tool({
      name: 'roam_diagnostics',
      description:
        '汇报 DSH Roam 插件在当前进程里的运行状况：HTTP 面状态（路由是否注册成功、webServer 对象属于哪个主机与端口、自请求能否打通），以及账本总量。当插件看起来没生效、或某个 HTTP 端点不响应时用它。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      output: {
        schema: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                pid: { type: 'integer' },
                http: { type: 'object', additionalProperties: true },
                guard: { type: 'object', additionalProperties: true },
                bundle: { type: 'object', additionalProperties: true },
                ledger: { type: 'object', additionalProperties: true },
                board: { type: 'object', additionalProperties: true },
                identity: { type: 'object', additionalProperties: true },
              },
              required: ['pid', 'http', 'guard', 'bundle', 'ledger'],
            },
            errorSchema(['internal_error']),
          ],
        },
        render,
      },
      run: async () => {
        const ledger = await loadLedger();
        const tasks = Object.values(ledger.tasks);
        const states = {};
        for (const task of tasks) states[task.state] = (states[task.state] ?? 0) + 1;
        const board = await fetchRemoteBoard({ limit: 1 });
        return {
          pid: process.pid,
          http: lastHttp,
          guard: lastGuard,
          bundle: {
      moduleUrl: import.meta.url,
      tools: TOOL_NAMES.length,
      guardTools: [...GUARDED_TOOLS],
      ...(globalThis.__dshRoamBootstrap?.info?.() ? { bootstrap: globalThis.__dshRoamBootstrap.info() } : {}),
    },
          ledger: {
            tasks: tasks.length,
            bindings: Object.keys(ledger.bindings).length,
            states,
          },
          board: board.configured
            ? {
                mode: board.ok ? 'shared' : 'local-degraded',
                identity: localIdentity(),
                peer: board.baseUrl,
                tenantId: board.tenantId,
                ...(board.ok ? { remoteCount: (board.items ?? []).length } : { error: board.error }),
              }
            : { mode: 'local', identity: localIdentity() },
        };
      },
      isConcurrencySafe: () => true,
      presentCall: () => present('Roam 自检', 'read'),
      }),
    ),
  );

  // 只读 HTTP 面：webServer 服务在 headless 部署里可能不存在，因此用可选注入
  const httpState = { phase: 'idle' };
  if (typeof ctx.inject === 'function') {
    const timer = setTimeout(() => {
      if (httpState.phase === 'idle') {
        void recordDiagnostic({
          http: {
            status: 'inject-timed-out',
            waitedMs: 5000,
            hint: 'webServer 未解析到本插件作用域；路由未注册',
          },
        });
      }
    }, 5000);
    timer.unref?.();
    try {
      ctx.inject(['webServer'], (scope) => {
        httpState.phase = 'injected';
        try {
          scope.effect(() => {
            const disposers = [
              scope.webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: handleHttpRequest }),
              // 诊断用：与 /api 前缀完全无关的路径，用来区分"路由没注册"和"被上游鉴权拦掉"
              scope.webServer.register({ kind: 'exact', path: '/roam/healthz', handler: handleHttpRequest }),
              scope.webServer.register({ kind: 'exact', path: '/roam/tasks', handler: handleHttpRequest }),
            ];
            return () => {
              for (const off of disposers) off();
            };
          }, 'roam.http()');
          httpState.phase = 'registered';
          lastHttp = {
            status: 'registered',
            pid: process.pid,
            host: scope.webServer.host,
            port: scope.webServer.port,
            paths: [HTTP_PREFIX, '/roam/healthz'],
          };
          void recordDiagnostic({ http: lastHttp });
          const probe = setTimeout(() => {
            void selfCheckHttp(scope.webServer);
          }, 1500);
          probe.unref?.();
        } catch (error) {
          httpState.phase = 'failed';
          void recordDiagnostic({
            http: { status: 'registration-failed', message: String(error?.message ?? error) },
          });
        }
      });
    } catch (error) {
      httpState.phase = 'failed';
      void recordDiagnostic({ http: { status: 'inject-failed', message: String(error?.message ?? error) } });
    }
  } else {
    void recordDiagnostic({ http: { status: 'no-inject-api' } });
  }

  // 返回逆序清理函数：热升级时先卸载旧实现，再挂新实现
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch (error) {
        console.warn('[dsh-roam] 卸载旧实现时出错', error);
      }
    }
  };
}
