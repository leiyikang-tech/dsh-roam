/**
 * 动态流与消息中心（D8）。
 *
 * 已有的"动态"是两套各写各的：项目动作写 `project_activity`，任务动作写 `audit_event`。
 * 这里不改写它们的写入方式（那是审计链，动它要付代价），而是**做一个只读的合并读模型**——
 * 谁想"我错过了什么"，只有一个入口。
 *
 * 三路（对应 D8 的三条流）：
 *   · project：某个项目的动作（成员变更、资产、邀请、计划项）
 *   · task：某个任务的动作（认领、状态、评论、产物）
 *   · person：我做过什么（审计里 actor = 我）
 *
 * 未读怎么算：按"人 + 项目"记一个水位线（`feed_read`），只统计水位线之后的条目。
 * 不做"每条一个已读标记"——那会随事件数线性膨胀，而用户真正关心的只是"从哪儿开始没看"。
 */

import { randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';

export const feedReads = { collection: 'feed_read', prefix: 'frd' };

const EPOCH = '1970-01-01T00:00:00.000Z';
const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
const q = (input: HandlerInput, name: string): string => String((input.query as Record<string, unknown>)[name] ?? '').trim();

type FeedItem = {
  id: string;
  stream: 'project' | 'task' | 'person';
  kind: string;
  actor: string;
  at: string;
  projectId: string | null;
  taskId: string | null;
  detail: Record<string, unknown> | null;
  unread: boolean;
};

async function myProjects(input: HandlerInput): Promise<Array<{ projectId: string; name: string; role: string }>> {
  const memberships = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 500,
    filter: { principalId: input.ctx.principalId },
  });
  const active = memberships.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((item) => String(item.status) === 'active');
  const result: Array<{ projectId: string; name: string; role: string }> = [];
  for (const member of active) {
    const projectId = String(member.projectId);
    const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
    if (!project) continue;
    result.push({ projectId, name: String((project.data as Record<string, unknown>).name ?? projectId), role: String(member.role ?? 'viewer') });
  }
  return result;
}

/** 当前水位线：没标记过就是 EPOCH（也就是"全都算未读"） */
export async function watermarkOf(input: HandlerInput, projectId: string): Promise<string> {
  const found = await input.deps.store.list(input.ctx.tenantId, feedReads.collection, {
    limit: 1,
    filter: { principalId: input.ctx.principalId, projectId },
  });
  const doc = found.items[0];
  return doc ? String((doc.data as Record<string, unknown>).readAt ?? EPOCH) : EPOCH;
}

async function projectItems(input: HandlerInput, projectId: string, watermark: string, limit: number): Promise<FeedItem[]> {
  const result = await input.deps.store.list(input.ctx.tenantId, 'project_activity', { limit, filter: { projectId } });
  return result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .map((data) => ({
      id: `pa:${String(data.at)}:${String(data.action)}:${String(data.actor)}`,
      stream: 'project' as const,
      kind: String(data.action ?? 'unknown'),
      actor: String(data.actor ?? ''),
      at: String(data.at ?? EPOCH),
      projectId,
      taskId: data.taskId ? String(data.taskId) : null,
      detail: (data.detail as Record<string, unknown>) ?? null,
      unread: String(data.at ?? EPOCH) > watermark,
    }));
}

async function taskItems(input: HandlerInput, taskId: string, limit: number): Promise<FeedItem[]> {
  const result = await input.deps.store.list(input.ctx.tenantId, 'audit_event', { limit, filter: { taskId } });
  return result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .map((data) => ({
      id: `ae:${String(data.seq)}`,
      stream: 'task' as const,
      kind: `${String(data.type ?? '')}.${String(data.action ?? '')}`.replace(/^\./, ''),
      actor: String(data.actor ?? ''),
      at: String(data.at ?? EPOCH),
      projectId: null,
      taskId,
      detail: (data.detail as Record<string, unknown>) ?? null,
      unread: false,
    }));
}

async function personItems(input: HandlerInput, limit: number): Promise<FeedItem[]> {
  // 两套写入：任务动作在 audit_event，项目动作在 project_activity。person 流要合并两者，
  // 否则"我做过什么"会缺掉一半（建项目、发邀请、传资产都不在审计链里）。
  const audit = await input.deps.store.list(input.ctx.tenantId, 'audit_event', { limit, filter: { actor: input.ctx.principalId } });
  const projectActions = await input.deps.store.list(input.ctx.tenantId, 'project_activity', { limit, filter: { actor: input.ctx.principalId } });
  const merged = [
    ...audit.items.map((doc) => ({ doc, source: 'audit' as const })),
    ...projectActions.items.map((doc) => ({ doc, source: 'project' as const })),
  ];
  return merged.map(({ doc }) => doc)
    .map((doc) => doc.data as Record<string, unknown>)
    .map((data) => ({
      id: `ae:${String(data.seq)}`,
      stream: 'person' as const,
      kind: `${String(data.type ?? '')}.${String(data.action ?? '')}`.replace(/^\./, ''),
      actor: String(data.actor ?? ''),
      at: String(data.at ?? EPOCH),
      projectId: data.projectId ? String(data.projectId) : null,
      taskId: data.taskId ? String(data.taskId) : null,
      detail: (data.detail as Record<string, unknown>) ?? null,
      unread: false,
    }));
}

const byAtDesc = (left: FeedItem, right: FeedItem): number => right.at.localeCompare(left.at);

export const listFeed: Handler = async (input) => {
  const stream = (q(input, 'stream') || 'project').toLowerCase();
  if (!['project', 'task', 'person'].includes(stream)) {
    throw new RoamError('INVALID_ARGUMENT', 'stream 只能是 project / task / person');
  }
  const limit = Math.min(Math.max(Number(q(input, 'limit') || 50), 1), 200);
  const since = q(input, 'since');

  let items: FeedItem[] = [];

  if (stream === 'project') {
    const projectId = q(input, 'projectId');
    if (projectId) {
      const role = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
        limit: 1,
        filter: { projectId, principalId: input.ctx.principalId },
      });
      const member = role.items[0];
      if (!member || String((member.data as Record<string, unknown>).status) !== 'active') {
        throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员，看不到它的动态`, { projectId });
      }
      items = await projectItems(input, projectId, await watermarkOf(input, projectId), limit * 4);
    } else {
      // 不指定项目：把"我参与的所有项目"合并，按时间倒序
      const mine = await myProjects(input);
      for (const project of mine) {
        const watermark = await watermarkOf(input, project.projectId);
        items.push(...(await projectItems(input, project.projectId, watermark, limit)));
      }
    }
  } else if (stream === 'task') {
    const taskId = q(input, 'taskId');
    if (!taskId) throw new RoamError('INVALID_ARGUMENT', 'stream=task 需要 taskId');
    const task = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
    if (!task) throw new RoamError('RESOURCE_NOT_FOUND', `任务 ${taskId} 不存在`);
    const data = task.data as Record<string, unknown>;
    const projectId = data.projectId ? String(data.projectId) : '';
    const holder = String(data.assignee ?? data.claimedBy ?? '');
    let allowed = holder === input.ctx.principalId;
    if (!allowed && projectId) {
      const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
        limit: 1,
        filter: { projectId, principalId: input.ctx.principalId },
      });
      allowed = Boolean(member.items[0]) && String((member.items[0].data as Record<string, unknown>).status) === 'active';
    }
    if (!allowed) throw new RoamError('POLICY_DENIED', `看不到任务 ${taskId} 的动态（非持有者且非项目成员）`, { taskId });
    items = await taskItems(input, taskId, limit * 2);
  } else {
    items = await personItems(input, limit * 2);
  }

  items.sort(byAtDesc);
  if (since) items = items.filter((item) => item.at > since);
  const page = items.slice(0, limit);
  return {
    data: {
      stream,
      items: page,
      total: items.length,
      unread: page.filter((item) => item.unread).length,
      cursor: page.length > 0 ? page[page.length - 1].at : null,
    },
  };
};

/** 未读汇总：按项目分组，给出总数——"我错过了什么"就看这一屏 */
export const getFeedUnread: Handler = async (input) => {
  const mine = await myProjects(input);
  const byProject: Array<{ projectId: string; name: string; role: string; unread: number; latestAt: string | null }> = [];
  let total = 0;
  for (const project of mine) {
    const watermark = await watermarkOf(input, project.projectId);
    const events = await projectItems(input, project.projectId, watermark, 500);
    const unreadEvents = events.filter((item) => item.unread);
    total += unreadEvents.length;
    byProject.push({
      projectId: project.projectId,
      name: project.name,
      role: project.role,
      unread: unreadEvents.length,
      latestAt: unreadEvents.map((item) => item.at).sort().at(-1) ?? null,
    });
  }
  byProject.sort((left, right) => right.unread - left.unread);
  return { data: { total, byProject, projects: byProject.length } };
};

/**
 * 标已读：把水位线推到 now（或调用方给的时间）。
 * 只允许推到"现在或更早"——推未来等于把明天的消息也预先读掉。
 */
export const markFeedRead: Handler = async (input) => {
  const body = (input.body ?? {}) as Record<string, unknown>;
  const projectId = String(body.projectId ?? '').trim();
  if (!projectId) throw new RoamError('INVALID_ARGUMENT', 'projectId 必填');
  const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId: input.ctx.principalId },
  });
  if (!member.items[0] || String((member.items[0].data as Record<string, unknown>).status) !== 'active') {
    throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员`, { projectId });
  }

  const now = nowIso(input);
  const requested = typeof body.upTo === 'string' && body.upTo.trim() ? body.upTo.trim() : now;
  const parsed = Date.parse(requested);
  if (Number.isNaN(parsed)) throw new RoamError('INVALID_ARGUMENT', `upTo 不是合法时间：${requested}`);
  const readAt = new Date(Math.min(parsed, Date.parse(now))).toISOString();

  const existing = await input.deps.store.list(input.ctx.tenantId, feedReads.collection, {
    limit: 1,
    filter: { principalId: input.ctx.principalId, projectId },
  });
  const doc = existing.items[0];
  if (doc) {
    // 水位线只进不退：往回推会让已经读过的又变未读
    const current = String((doc.data as Record<string, unknown>).readAt ?? EPOCH);
    if (readAt <= current) {
      return { data: { projectId, readAt: current, changed: false } };
    }
    await input.deps.store.put({
      id: doc.id,
      tenantId: input.ctx.tenantId,
      collection: feedReads.collection,
      expectedVersion: doc.version,
      data: { ...(doc.data as Record<string, unknown>), readAt, updatedAt: now },
    });
    return { data: { projectId, readAt, changed: true } };
  }

  const id = newId(feedReads.prefix);
  await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: feedReads.collection,
    data: { readMarkId: id, principalId: input.ctx.principalId, projectId, readAt, updatedAt: now },
  });
  return { data: { projectId, readAt, changed: true } };
};
