/**
 * 测试痕迹清理的"选谁删"规则。
 *
 * 单独抽出来是为了能测：删除是不可逆操作，规则必须有一堆用例钉着，
 * 而不是靠某个人当场拍的 SQL。
 *
 * 硬性约束（任何一条不满足就不删）：
 *   1) **来源必须在允许清单里**——来路不明（没有 source）的任务永远不删
 *   2) 只删终态任务（COMPLETED / CANCELLED / FAILED）
 *   3) 标题必须命中至少一条"测试痕迹"特征
 *   4) 有子任务的父任务：子任务不在删除集合里，父任务也不删（不留孤儿）
 *   5) 显式排除名单优先（谁被点名保护就永远不删）
 */

export const TERMINAL_STATES = ['COMPLETED', 'CANCELLED', 'FAILED'] as const;

/**
 * 默认认哪些来源是"自己造的测试数据"。
 *
 * 真实渠道（dsh / web / a2a / api）**故意不在里面**：
 * 它们可能是别人建的任务，删了就找不回来。
 */
export const DEFAULT_SOURCES = ['probe', 'e2e', 'selftest', 'ui-acceptance', 'test'] as const;

/** 默认认哪些标题是"测试痕迹"；可以用 --pattern 追加 */
export const DEFAULT_PATTERNS: RegExp[] = [
  /^UI 验收/,
  /^UI 新建/,
  /^控制面自检/,
  // 看板真浏览器检查每次造一个任务，收尾会取消掉，这里要认得出来
  /^看板自检/,
  // 双机/审计/来源字段这些自测产物，标题前缀固定
  /^双机协同端到端验证/,
  /^版本冲突验证/,
  /^来源字段自检/,
  /^任务板自测/,
  /^共享板探针/,
  /^共享板认领探针/,
  /^真库/,
  /^并发认领/,
  /^幂等建任务/,
  /^无主任务/,
  /^alice 的任务/,
  /^多进程审计/,
  /^压测/,
  /^诊断/,
  /^造洞/,
  /^归档/,
  /^轮转/,
];

export interface PurgeTask {
  taskId: string;
  title: string;
  state: string;
  /** 谁、从哪个渠道建的：probe / e2e / dsh / web / a2a / api … */
  source?: string;
  /** 建它的人，用于交叉核对 */
  createdBy?: string;
  createdAt?: string;
  parentTaskId?: string | null;
}

export interface PurgeOptions {
  patterns?: RegExp[];
  /** 允许删的来源；不传就用 DEFAULT_SOURCES */
  sources?: readonly string[];
  allowStates?: readonly string[];
  /** 只删这个时间点之前创建的（ISO 字符串比较） */
  before?: string;
  /** 最多删多少条，防手抖 */
  max?: number;
  /** 永不删除的任务 id */
  protect?: string[];
  /** 只删这个人建的（可选，进一步收窄） */
  createdBy?: string;
}

export interface PurgeDecision {
  taskId: string;
  title: string;
  state: string;
  source: string;
  reason: string;
}

export interface PurgePlan {
  remove: PurgeDecision[];
  keep: PurgeDecision[];
}

/**
 * 纯函数：给一批任务，算出删哪些、留哪些、为什么。
 * 不做 IO，方便用内存数据反复测边界。
 */
export function planPurge(tasks: PurgeTask[], options: PurgeOptions = {}): PurgePlan {
  const patterns = options.patterns ?? DEFAULT_PATTERNS;
  const sources = new Set<string>(options.sources ?? DEFAULT_SOURCES);
  const allowStates = new Set<string>(options.allowStates ?? TERMINAL_STATES);
  const protect = new Set(options.protect ?? []);
  const childrenOf = new Map<string, PurgeTask[]>();
  for (const task of tasks) {
    if (!task.parentTaskId) continue;
    const list = childrenOf.get(task.parentTaskId) ?? [];
    list.push(task);
    childrenOf.set(task.parentTaskId, list);
  }

  const remove: PurgeDecision[] = [];
  const keep: PurgeDecision[] = [];

  for (const task of tasks) {
    const base = { taskId: task.taskId, title: task.title, state: task.state, source: task.source ?? '' };

    // 来源是第一条：没有来源就不许删。这一条挡住的正是"把别人的东西删了"。
    if (!task.source || task.source.trim().length === 0) {
      keep.push({ ...base, reason: '来源未知（没有 source 字段）——按规矩不删' });
      continue;
    }
    if (!sources.has(task.source)) {
      keep.push({ ...base, reason: `来源 ${task.source} 不在允许清单（别人建的？）` });
      continue;
    }
    if (options.createdBy !== undefined && (task.createdBy ?? '') !== options.createdBy) {
      keep.push({ ...base, reason: `创建者 ${task.createdBy ?? '未知'} 不是 ${options.createdBy}` });
      continue;
    }
    if (protect.has(task.taskId)) {
      keep.push({ ...base, reason: '被显式保护' });
      continue;
    }
    if (!allowStates.has(task.state)) {
      keep.push({ ...base, reason: `状态 ${task.state} 不是终态` });
      continue;
    }
    if (options.before !== undefined) {
      const created = task.createdAt ?? '';
      if (created.length === 0 || created >= options.before) {
        keep.push({ ...base, reason: `创建时间 ${created || '未知'} 不早于 ${options.before}` });
        continue;
      }
    }
    const matched = patterns.filter((pattern) => pattern.test(task.title));
    if (matched.length === 0) {
      keep.push({ ...base, reason: '标题不像测试痕迹' });
      continue;
    }
    remove.push({ ...base, reason: `命中 ${matched.map((p) => p.source).join(' / ')}` });
  }

  // 子任务不在删除集合里 → 父任务也不能删（否则留下够不着的孤儿）
  const removeIds = new Set(remove.map((item) => item.taskId));
  const blockedParents = new Set<string>();
  for (const [parentId, kids] of childrenOf) {
    if (!removeIds.has(parentId)) continue;
    if (kids.some((kid) => !removeIds.has(kid.taskId))) blockedParents.add(parentId);
  }
  const finalRemove: PurgeDecision[] = [];
  for (const item of remove) {
    if (blockedParents.has(item.taskId)) {
      keep.push({ ...item, reason: '有子任务要保留，父任务不能单独删' });
      continue;
    }
    finalRemove.push(item);
  }

  const capped =
    options.max !== undefined && finalRemove.length > options.max ? finalRemove.slice(0, options.max) : finalRemove;
  if (capped.length < finalRemove.length) {
    for (const item of finalRemove.slice(capped.length)) {
      keep.push({ ...item, reason: `超过上限 ${options.max}，本次不删` });
    }
  }

  return { remove: capped, keep };
}
