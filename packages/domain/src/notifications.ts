/**
 * 站内通知（D8 的「关掉页面也知道发生了什么」）。
 *
 * 现有的 project_activity 是「项目流」——按项目聚合，谁都能看。
 * 通知是另一件事：**按人**，只给他该知道的（有人申请加入、我被加进项目、
 * 有人 @ 我、我的任务被预算拦住），并且有已读/未读。
 *
 * 边界：只写「谁、什么事、指向哪」，不复制正文内容。
 */

import { randomUUID } from 'node:crypto';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { pushNotification } from './push.ts';

export const notifications = { collection: 'notification', prefix: 'ntf' };

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

function nowIso(input: HandlerInput): string {
  return input.deps.clock.now().toISOString();
}

export type NotifyKind = 'invite.applied' | 'member.added' | 'invite.decided' | 'mention' | 'budget.blocked' | 'budget.warn' | 'share.comment';

/**
 * 给某个人写一条通知。
 *
 * 从别的 handler 里调用（比如审批、加人、@提及），所以做成导出函数而不是只走接口——
 * 一个人不会去「调接口通知自己」。
 */
export async function notify(
  input: HandlerInput,
  to: { principalId: string; kind: NotifyKind; title: string; projectId?: string | null; taskId?: string | null; link?: string | null },
): Promise<void> {
  if (!to.principalId) return;
  const notifyId = newId(notifications.prefix);
  await input.deps.store.put({
    id: notifyId,
    tenantId: input.ctx.tenantId,
    collection: notifications.collection,
    data: {
      notifyId,
      principalId: to.principalId,
      kind: to.kind,
      title: to.title,
      projectId: to.projectId ?? null,
      taskId: to.taskId ?? null,
      link: to.link ?? null,
      readAt: null,
      at: nowIso(input),
    },
  });
  // 站内通知之外，项目配了 webhook 就一并推出去（失败不影响主流程）
  await pushNotification(input, { kind: to.kind, title: to.title, projectId: to.projectId ?? null, notifyId });
}

/** 我的通知（默认只看未读，可 limit） */
export const listNotifications: Handler = async (input) => {
  const onlyUnread = String(input.query.unread ?? '') === '1';
  const limit = Math.min(Number(input.query.limit ?? 50) || 50, 200);
  const listed = await input.deps.store.list(input.ctx.tenantId, notifications.collection, { limit: 1000 });
  const mine = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.principalId) === input.ctx.principalId)
    .filter((row) => (onlyUnread ? !row.readAt : true))
    .sort((left, right) => String(right.at).localeCompare(String(left.at)));
  const items = mine.slice(0, limit).map((row) => ({
    notifyId: String(row.notifyId ?? ''),
    kind: String(row.kind ?? ''),
    title: String(row.title ?? ''),
    projectId: row.projectId ? String(row.projectId) : null,
    taskId: row.taskId ? String(row.taskId) : null,
    link: row.link ? String(row.link) : null,
    read: Boolean(row.readAt),
    at: String(row.at ?? ''),
  }));
  return { data: { items, unread: mine.filter((row) => !row.readAt).length } };
};

/** 标一条已读（只能标自己的） */
export const readNotification: Handler = async (input) => {
  const notifyId = String(input.params.notifyId ?? '');
  const doc = await input.deps.store.get(input.ctx.tenantId, notifications.collection, notifyId);
  if (!doc) return { status: 404, data: null };
  const data = doc.data as Record<string, unknown>;
  // 别人的通知一律当作不存在：不然就能靠 id 猜出别人收到过什么
  if (String(data.principalId) !== input.ctx.principalId) return { status: 404, data: null };
  if (data.readAt) return { data: { notifyId, read: true, changed: false } };
  await input.deps.store.put({
    id: notifyId,
    tenantId: input.ctx.tenantId,
    collection: notifications.collection,
    expectedVersion: doc.version,
    data: { ...data, readAt: nowIso(input) },
  });
  return { data: { notifyId, read: true, changed: true } };
};

/** 全部标已读 */
export const readAllNotifications: Handler = async (input) => {
  const listed = await input.deps.store.list(input.ctx.tenantId, notifications.collection, { limit: 1000 });
  let changed = 0;
  for (const doc of listed.items) {
    const data = doc.data as Record<string, unknown>;
    if (String(data.principalId) !== input.ctx.principalId || data.readAt) continue;
    await input.deps.store.put({
      id: doc.id,
      tenantId: input.ctx.tenantId,
      collection: notifications.collection,
      expectedVersion: doc.version,
      data: { ...data, readAt: nowIso(input) },
    });
    changed += 1;
  }
  return { data: { changed } };
};
