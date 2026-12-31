/**
 * 任务计划项（D5）：挂在任务下的待办。
 *
 * WorkBuddy 的取舍值得照抄：**不做里程碑、不做依赖、不做工时**，只保留
 * "谁在处理、什么时候开始/到期、状态到哪一步"。理由很简单——真要做甘特，
 * 就该用专业 PM 工具，而不是把它塞进看板。
 *
 * 但有一条我们比它严格：**状态转换要有规则**。
 * todo → doing → done 是正向；done 之后不能再退回 doing（要重开就新建一条），
 * blocked 可以从 todo/doing 进，也能回到 doing，但 blocked 不能直接 done。
 * 这条规则写死在 PLAN_TRANSITIONS 里，不靠"界面别点"。
 */

import { randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';

export const planItems = { collection: 'task_plan_item', prefix: 'plan' };

export type PlanStatus = 'todo' | 'doing' | 'done' | 'blocked';

/** 允许的转换：正向推进 + 打回，不允许 done 复活、不允许跳过 doing 直接 blocked→done */
export const PLAN_TRANSITIONS: Record<PlanStatus, PlanStatus[]> = {
  todo: ['doing', 'done', 'blocked'],
  doing: ['done', 'blocked', 'todo'],
  blocked: ['doing', 'todo'],
  done: [],
};

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

function statusOf(value: unknown, fallback: PlanStatus = 'todo'): PlanStatus {
  const text = String(value ?? '').trim().toLowerCase();
  return (['todo', 'doing', 'done', 'blocked'] as string[]).includes(text) ? (text as PlanStatus) : fallback;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new RoamError('INVALID_ARGUMENT', `时间格式不合法：${value}`);
  return new Date(ms).toISOString();
}

async function loadTask(input: HandlerInput, taskId: string): Promise<{ data: Record<string, unknown>; version: number }> {
  const doc = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `任务 ${taskId} 不存在`);
  return { data: doc.data as Record<string, unknown>, version: doc.version };
}

/**
 * 写权限：任务的当前持有者说了算。
 * 没被认领时任何能读写任务的人都能加待办（离线补记、会前准备都合理）；
 * 一旦被别人认领，其他人只能看——否则"谁在处理"就说不清了。
 */
function assertPlanWriter(input: HandlerInput, task: Record<string, unknown>, taskId: string): void {
  const holder = String(task.assignee ?? task.claimedBy ?? '');
  if (holder.length === 0) return;
  if (holder !== input.ctx.principalId) {
    throw new RoamError('STATE_CONFLICT', `任务 ${taskId} 当前由 ${holder} 持有，待办只能由持有者改`, { holder });
  }
}

async function loadItem(input: HandlerInput, planItemId: string): Promise<{ id: string; data: Record<string, unknown>; version: number }> {
  const doc = await input.deps.store.get(input.ctx.tenantId, planItems.collection, planItemId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `计划项 ${planItemId} 不存在`);
  return { id: doc.id, data: doc.data as Record<string, unknown>, version: doc.version };
}

async function audit(input: HandlerInput, taskId: string, action: string, detail: Record<string, unknown>): Promise<void> {
  await input.deps.store.put({
    id: newId('aud'),
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: {
      // 计划项挂在任务下；项目动态按 projectId 过滤，所以这里带上任务的 projectId（没有就留 null）
      projectId: String((detail.projectId as string) ?? '') || null,
      taskId,
      action,
      actor: input.ctx.principalId,
      detail,
      at: nowIso(input),
    },
  });
}

export const createPlanItem: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await loadTask(input, taskId);
  assertPlanWriter(input, task.data, taskId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const title = String(body.title ?? '').trim();
  if (!title) throw new RoamError('INVALID_ARGUMENT', 'title 必填');
  if (title.length > 200) throw new RoamError('INVALID_ARGUMENT', 'title 最长 200 字');
  const detail = typeof body.detail === 'string' ? body.detail.slice(0, 2000) : '';
  const startAt = isoOrNull(body.startAt);
  const dueAt = isoOrNull(body.dueAt);
  if (startAt && dueAt && Date.parse(startAt) > Date.parse(dueAt)) {
    throw new RoamError('INVALID_ARGUMENT', 'startAt 不能晚于 dueAt');
  }

  const at = nowIso(input);
  const planItemId = newId(planItems.prefix);
  const doc = await input.deps.store.put({
    id: planItemId,
    tenantId: input.ctx.tenantId,
    collection: planItems.collection,
    data: {
      planItemId,
      taskId,
      projectId: task.data.projectId ?? null,
      title,
      detail,
      status: statusOf(body.status),
      assignee: typeof body.assignee === 'string' && body.assignee.trim() ? body.assignee.trim() : input.ctx.principalId,
      startAt,
      dueAt,
      order: Number.isFinite(Number(body.order)) ? Number(body.order) : null,
      createdBy: input.ctx.principalId,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    },
  });
  await audit(input, taskId, 'plan.created', { planItemId, title, projectId: task.data.projectId ?? null });
  return { status: 201, data: { ...(doc.data as Record<string, unknown>), version: doc.version } };
};

export const listTaskPlanItems: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  await loadTask(input, taskId);
  const result = await input.deps.store.list(input.ctx.tenantId, planItems.collection, { limit: 500, filter: { taskId } });
  const items = result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((item) => !item.deletedAt)
    .sort((left, right) => {
      const lo = Number(left.order ?? Number.MAX_SAFE_INTEGER);
      const ro = Number(right.order ?? Number.MAX_SAFE_INTEGER);
      if (lo !== ro) return lo - ro;
      return String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''));
    });
  const counts = items.reduce<Record<string, number>>((acc, item) => {
    const key = String(item.status);
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  return { data: { items, total: items.length, counts } };
};

/** 项目级汇总：一个项目下所有任务的待办，按到期时间排，逾期单独标出来 */
export const listProjectPlanItems: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const result = await input.deps.store.list(input.ctx.tenantId, planItems.collection, { limit: 1000, filter: { projectId } });
  const now = input.deps.clock.now().getTime();
  const items = result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((item) => !item.deletedAt)
    .map((item): Record<string, unknown> => {
      const due = item.dueAt ? Date.parse(String(item.dueAt)) : null;
      return { ...item, overdue: due !== null && due < now && String(item.status) !== 'done' };
    })
    .sort((left, right) => {
      const ld = left.dueAt ? Date.parse(String(left.dueAt)) : Number.MAX_SAFE_INTEGER;
      const rd = right.dueAt ? Date.parse(String(right.dueAt)) : Number.MAX_SAFE_INTEGER;
      return ld - rd;
    });
  return {
    data: {
      items,
      total: items.length,
      overdue: items.filter((item) => item.overdue).length,
      byStatus: items.reduce<Record<string, number>>((acc, item) => {
        const key = String(item.status);
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, {}),
    },
  };
};

export const updatePlanItemStatus: Handler = async (input) => {
  const planItemId = param(input, 'planItemId');
  const item = await loadItem(input, planItemId);
  const task = await loadTask(input, String(item.data.taskId));
  assertPlanWriter(input, task.data, String(item.data.taskId));

  const body = (input.body ?? {}) as Record<string, unknown>;
  const from = statusOf(item.data.status);
  const to = statusOf(body.status, from);
  if (to === from) return { data: { ...item.data, version: item.version, changed: false } };

  const allowed = PLAN_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new RoamError('STATE_CONFLICT', `计划项不能从 ${from} 变成 ${to}`, { from, to, allowed });
  }

  const at = nowIso(input);
  const doc = await input.deps.store.put({
    id: item.id,
    tenantId: input.ctx.tenantId,
    collection: planItems.collection,
    expectedVersion: item.version,
    data: {
      ...item.data,
      status: to,
      updatedAt: at,
      ...(to === 'done' ? { doneAt: at, doneBy: input.ctx.principalId } : {}),
      ...(body.note ? { statusNote: String(body.note).slice(0, 500) } : {}),
    },
  });
  await audit(input, String(item.data.taskId), 'plan.status_changed', {
    planItemId,
    from,
    to,
    projectId: item.data.projectId ?? null,
  });
  return { data: { ...(doc.data as Record<string, unknown>), version: doc.version, changed: true } };
};

/** 改处理人与时间：不动状态（状态另有专门接口，避免"顺手改一堆"） */
export const updatePlanItem: Handler = async (input) => {
  const planItemId = param(input, 'planItemId');
  const item = await loadItem(input, planItemId);
  const task = await loadTask(input, String(item.data.taskId));
  assertPlanWriter(input, task.data, String(item.data.taskId));

  const body = (input.body ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...item.data, updatedAt: nowIso(input) };
  if (typeof body.title === 'string' && body.title.trim()) next.title = body.title.trim().slice(0, 200);
  if (typeof body.detail === 'string') next.detail = body.detail.slice(0, 2000);
  if (typeof body.assignee === 'string') next.assignee = body.assignee.trim() || null;
  if (body.startAt !== undefined) next.startAt = isoOrNull(body.startAt);
  if (body.dueAt !== undefined) next.dueAt = isoOrNull(body.dueAt);
  if (Number.isFinite(Number(body.order))) next.order = Number(body.order);

  const startAt = next.startAt ? String(next.startAt) : null;
  const dueAt = next.dueAt ? String(next.dueAt) : null;
  if (startAt && dueAt && Date.parse(startAt) > Date.parse(dueAt)) {
    throw new RoamError('INVALID_ARGUMENT', 'startAt 不能晚于 dueAt');
  }

  const doc = await input.deps.store.put({
    id: item.id,
    tenantId: input.ctx.tenantId,
    collection: planItems.collection,
    expectedVersion: item.version,
    data: next,
  });
  await audit(input, String(item.data.taskId), 'plan.updated', { planItemId, projectId: item.data.projectId ?? null });
  return { data: { ...(doc.data as Record<string, unknown>), version: doc.version } };
};

export const deletePlanItem: Handler = async (input) => {
  const planItemId = param(input, 'planItemId');
  const item = await loadItem(input, planItemId);
  const task = await loadTask(input, String(item.data.taskId));
  assertPlanWriter(input, task.data, String(item.data.taskId));

  const at = nowIso(input);
  const doc = await input.deps.store.put({
    id: item.id,
    tenantId: input.ctx.tenantId,
    collection: planItems.collection,
    expectedVersion: item.version,
    data: { ...item.data, deletedAt: at, deletedBy: input.ctx.principalId, updatedAt: at },
  });
  await audit(input, String(item.data.taskId), 'plan.deleted', { planItemId, projectId: item.data.projectId ?? null });
  return { data: { planItemId, deletedAt: at, version: doc.version } };
};
