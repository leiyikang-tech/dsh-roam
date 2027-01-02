/**
 * Threads（线程）：一条任务的"执行线"视图。
 *
 * 对应 pi-roam-projects 的 thread。我们不在 task 之外再造实体——
 * Pi 的 thread 本来就是"一次子 agent 运行"，和 task 是同一层东西。
 *
 * 这一层只做四件事：
 *   1. **分组**：waiting / ready / failed / working / hold / idle / resolved（由状态 + 标记推导）；
 *   2. **一行进度 + 步骤**：agent 用 note 更新，人也能改；
 *   3. **静默检测**：十分钟没新消息仍然算 working，但要显示"quiet 38 min"；
 *      从来没说过话的，两分钟后显示"没有任何新消息"，归 idle；
 *   4. **消掉/恢复**：resolved 之后不再听 PR 的检查与评审（PR 那边读这个标记）。
 *
 * 刻意不存的：分组与静默都是**现算**的派生值。存下来就会和状态走散。
 */

import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';

export type ThreadGroup = 'waiting' | 'ready' | 'failed' | 'working' | 'hold' | 'idle' | 'resolved';

const MAX_LINE = 140;
const MAX_STEPS = 20;
const QUIET_AFTER_MS = 10 * 60_000;
const NO_NEWS_AFTER_MS = 2 * 60_000;

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');

/** 任务数据 → 线程视图（列表与详情共用，保证两处口径一致） */
export function threadView(data: Record<string, unknown>, nowMs: number): {
  group: ThreadGroup;
  line: string;
  steps: Array<{ title: string; done: boolean }>;
  stepsDone: number;
  stepsTotal: number;
  quietMinutes: number | null;
  noNews: boolean;
  resolved: boolean;
  readyForReview: boolean;
  settle: ThreadSettle;
} {
  const state = String(data.state ?? 'QUEUED');
  const resolved = Boolean(data.resolvedAt);
  const readyForReview = Boolean(data.readyForReview);

  const rawSteps = Array.isArray(data.steps) ? (data.steps as unknown[]) : [];
  const steps = rawSteps.slice(0, MAX_STEPS).map((item) => {
    const row = (item ?? {}) as Record<string, unknown>;
    return { title: String(row.title ?? ''), done: Boolean(row.done) };
  });
  const stepsDone = steps.filter((step) => step.done).length;

  let group: ThreadGroup;
  if (resolved) group = 'resolved';
  else if (readyForReview) group = 'ready';
  else if (state === 'WAITING') group = 'waiting';
  else if (state === 'FAILED') group = 'failed';
  else if (state === 'RUNNING') group = 'working';
  else if (state === 'PAUSED' || state === 'QUEUED') group = 'hold';
  else group = 'idle';

  // 静默：只有"还在工作"时才谈得上静默
  const lastNews = String(data.lastNewsAt ?? data.updatedAt ?? data.createdAt ?? '');
  const lastNewsMs = lastNews ? Date.parse(lastNews) : Number.NaN;
  const looked = Number.isFinite(lastNewsMs) ? Math.max(0, Math.round((nowMs - lastNewsMs) / 60_000)) : null;
  const quietMinutes = group === 'working' && looked !== null && looked >= 10 ? looked : null;

  // 从来没更新过：启动可能失败，或消息丢了 —— 单独一个信号，不混进 quiet
  const everUpdated = Boolean(data.lastNewsAt);
  const noNews = !everUpdated && looked !== null && looked >= 2 && (state === 'RUNNING' || state === 'QUEUED');

  return {
    group,
    line: String(data.line ?? ''),
    steps,
    stepsDone,
    stepsTotal: steps.length,
    quietMinutes,
    noNews,
    resolved,
    readyForReview,
    settle: settleOf(state, group, resolved),
  };
}

/**
 * 线程结束时要有人"给个结论"（Pi 里叫 settle it）。
 *
 * 什么时候需要：活已经停了（COMPLETED / FAILED），但没人说下一步是什么——
 * 既没标 ready、也没说在等谁、也没消掉。这时线程既不算完成、也不算卡住，
 * 看板上它就是一条"悬着"的记录。
 *
 * 为什么由代码算而不是由模型写：判断标准是状态机的现状，不是文风。
 * 算出来的东西可以断言、可以是按钮、也可以在 A2A 回执里原样带给对端。
 */
export interface ThreadSettle {
  needed: boolean;
  ask: string;
  options: Array<{ value: 'ready' | 'waiting' | 'idle'; label: string; how: string }>;
}

const SETTLE_OPTIONS: ThreadSettle['options'] = [
  { value: 'ready', label: '等你看', how: '有东西要人过目：status=ready' },
  { value: 'waiting', label: '在等人', how: '等外部依赖：status=waiting' },
  { value: 'idle', label: '没事了', how: '可以消掉：status=idle，或者直接 resolve=true' },
];

function settleOf(state: string, group: ThreadGroup, resolved: boolean): ThreadSettle {
  const stopped = state === 'COMPLETED' || state === 'FAILED';
  const needed = !resolved && stopped && group !== 'ready' && group !== 'waiting';
  if (!needed) return { needed: false, ask: '', options: [] };
  return {
    needed: true,
    ask:
      state === 'FAILED'
        ? '这条线程失败了，还没说接下来怎么办：等你看、在等人，还是就这样算了？'
        : '这条线程干完了，还没说下一步：等你看、在等人，还是没事了？',
    options: SETTLE_OPTIONS,
  };
}

/**
 * agent / 人更新线程。
 *
 * body：
 *   { line?, steps?: [{title, done?}], done?: number, status?: 'ready'|'waiting'|'idle',
 *     resolve?: true, reopen?: true }
 *
 * `done: n` 单独用时表示"再打勾 n 个"（Pi 的 `{ done: 2 }` 语义）。
 */
export const noteThread: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const doc = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `任务 ${taskId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  const body = (input.body ?? {}) as Record<string, unknown>;
  const at = nowIso(input);

  const next: Record<string, unknown> = { ...data };

  if (typeof body.line === 'string') {
    const line = body.line.trim();
    if (line.length > MAX_LINE) throw new RoamError('INVALID_ARGUMENT', `进度说明最长 ${MAX_LINE} 字`);
    next.line = line;
  }

  if (body.steps !== undefined) {
    if (!Array.isArray(body.steps)) throw new RoamError('INVALID_ARGUMENT', 'steps 必须是数组');
    if (body.steps.length > MAX_STEPS) throw new RoamError('INVALID_ARGUMENT', `最多 ${MAX_STEPS} 步`);
    next.steps = body.steps.map((item) => {
      const row = (item ?? {}) as Record<string, unknown>;
      const title = String(row.title ?? '').trim();
      if (!title) throw new RoamError('INVALID_ARGUMENT', '每一步都要有 title');
      return { title: title.slice(0, 120), done: Boolean(row.done) };
    });
  }

  if (body.done !== undefined) {
    if (!Array.isArray(next.steps) || next.steps.length === 0) {
      throw new RoamError('INVALID_ARGUMENT', '还没有步骤，先给 steps 再打勾');
    }
    const count = Number(body.done);
    if (!Number.isInteger(count) || count < 0) throw new RoamError('INVALID_ARGUMENT', 'done 必须是非负整数');
    // 单独 done：把前 n 个未完成的打勾；配合 steps 时按 steps 自身 done 为准
    if (body.steps === undefined) {
      const steps = (next.steps as Array<{ title: string; done: boolean }>).map((step) => ({ ...step }));
      let left = count;
      for (const step of steps) {
        if (left <= 0) break;
        if (!step.done) {
          step.done = true;
          left -= 1;
        }
      }
      next.steps = steps;
    }
  }

  if (body.status !== undefined) {
    const status = String(body.status);
    if (!['ready', 'waiting', 'idle'].includes(status)) {
      throw new RoamError('INVALID_ARGUMENT', 'status 只能是 ready / waiting / idle');
    }
    next.readyForReview = status === 'ready';
    // orchestrator 说"等你"就把 ready 撤掉，说"好了"就置上；idle 两个都不设
    if (status === 'idle') next.readyForReview = false;
  }

  if (body.resolve === true) {
    if (next.resolvedAt) return { data: { taskId, resolved: true, alreadyResolved: true } };
    next.resolvedAt = at;
    next.resolvedBy = input.ctx.principalId;
  }
  if (body.reopen === true) {
    if (!next.resolvedAt) return { data: { taskId, resolved: false, alreadyOpen: true } };
    next.resolvedAt = null;
    next.resolvedBy = null;
  }

  const touched = ['line', 'steps', 'done', 'status'].some((key) => body[key] !== undefined);
  // 只有"有内容更新"才算 news：单点 resolve 不是进度
  if (touched) next.lastNewsAt = at;

  const saved = await input.deps.store.put({
    id: taskId,
    tenantId: input.ctx.tenantId,
    collection: 'task',
    expectedVersion: doc.version,
    data: next,
  });

  const view = threadView(saved.data as Record<string, unknown>, input.deps.clock.now().getTime());
  return { data: { taskId, ...view } };
};
