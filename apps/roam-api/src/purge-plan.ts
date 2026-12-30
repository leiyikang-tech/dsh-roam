/**
 * 测试痕迹清理的"选谁删"规则。
 *
 * 单独抽出来是为了能测：删除是不可逆操作，规则必须有一堆用例钉着，
 * 而不是靠某个人当场拍的 SQL。
 *
 * 硬性约束（任何一条不满足就不删）：
 *   1) 只删终态任务（COMPLETED / CANCELLED / FAILED）——还在跑的绝不动
 *   2) 标题必须命中至少一条"测试痕迹"特征
 *   3) 有子任务的父任务：子任务不在删除集合里，父任务也不删（不留孤儿）
 *   4) 显式排除名单优先（谁被点名保护就永远不删）
 */

export const TERMINAL_STATES = ['COMPLETED', 'CANCELLED', 'FAILED'] as const;

/** 默认认哪些标题是"测试痕迹"；可以用 --pattern 追加 */
export const DEFAULT_PATTERNS: RegExp[] = [
  /^UI 验收/,
  /^UI 新建/,
  /^控制面自检/,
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
  createdAt?: string;
  parentTaskId?: string | null;
}

export interface PurgeOptions {
  patterns?: RegExp[];
  allowStates?: readonly string[];
  /** 只删这个时间点之前创建的（ISO 字符串比较） */
  before?: string;
  /** 最多删多少条，防手抖 */
  max?: number;
  /** 永不删除的任务 id */
  protect?: string[];
}

export interface PurgeDecision {
  taskId: string;
  title: string;
  state: string;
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
    const base = { taskId: task.taskId, title: task.title, state: task.state };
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
