/**
 * 分享页上的评论（D6「多人协作」的最小可用形态）。
 *
 * 边界很清楚：**分享链接本身仍然只读**。写权限不能跟着一个匿名链接走——
 * 链接一转发就失控。所以评论是另一条通道，而且必须满足三条：
 *
 *   1. 组织者显式开「允许评论」（默认关，只读是默认态）；
 *   2. 评论必须留昵称——出了问题至少要能说清"是谁说的"；
 *   3. 每条链接每小时有配额，超了 429——匿名写入口必须有自己的闸。
 *
 * 这几条都不做"更聪明"的自动化：分享页没有登录态，任何"自动识别身份"都是假身份。
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { RoamError } from '../../kernel/src/index.ts';

export const shareComments = { collection: 'share_comment', prefix: 'cmt' };
export const shareLinksCollection = 'share_link';

/** 每条链接每小时最多 30 条：够讨论，不够刷屏 */
export const MAX_PER_HOUR = 30;
export const MAX_LENGTH = 500;
const SHARE_INDEX_TENANT = '__share';

type Store = {
  get: (tenantId: string, collection: string, id: string) => Promise<any>;
  list: (tenantId: string, collection: string, options?: any) => Promise<any>;
  put: (doc: any) => Promise<any>;
};

type Clock = { now: () => Date };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

type LinkContext = { tenantId: string; shareId: string; taskId: string; allowComment: boolean; expiresAt: string; createdBy: string };

/** 解析 token → 链接信息（失败一律当作不存在，不区分"没有"和"不该给你"） */
export async function linkOfToken(store: Store, clock: Clock, token: string): Promise<LinkContext | null> {
  if (!token) return null;
  const index = await store.get(SHARE_INDEX_TENANT, 'share_index', sha256(token));
  if (!index) return null;
  const tenantId = String(index.data.tenantId);
  const link = await store.get(tenantId, shareLinksCollection, String(index.data.shareId));
  if (!link) return null;
  const data = link.data as Record<string, unknown>;
  if (data.revokedAt) return null;
  if (Date.parse(String(data.expiresAt)) < clock.now().getTime()) return null;
  return {
    tenantId,
    shareId: String(data.shareId),
    taskId: String(data.taskId),
    allowComment: Boolean(data.allowComment),
    expiresAt: String(data.expiresAt),
    createdBy: String(data.createdBy ?? ''),
  };
}

async function commentsOf(store: Store, tenantId: string, shareId: string): Promise<Array<Record<string, unknown>>> {
  const listed = await store.list(tenantId, shareComments.collection, { limit: 1000 });
  const items = (listed.items ?? []) as Array<{ data: Record<string, unknown> }>;
  return items
    .map((doc) => doc.data)
    .filter((row) => String(row.shareId) === shareId)
    .filter((row) => !row.hiddenAt)
    .sort((left, right) => String(left.at).localeCompare(String(right.at)));
}

export async function listComments(store: Store, clock: Clock, token: string): Promise<{ items: Array<{ commentId: string; author: string; text: string; at: string }>; allowComment: boolean }> {
  const link = await linkOfToken(store, clock, token);
  if (!link) return { items: [], allowComment: false };
  const rows = await commentsOf(store, link.tenantId, link.shareId);
  return {
    items: rows.map((row) => ({
      commentId: String(row.commentId ?? ''),
      author: String(row.author ?? ''),
      text: String(row.text ?? ''),
      at: String(row.at ?? ''),
    })),
    allowComment: link.allowComment,
  };
}

export type AddCommentResult =
  | { ok: true; commentId: string; shareId: string; taskId: string; tenantId: string; createdBy: string; author: string; text: string }
  | { ok: false; status: number; code: string; message: string };

/**
 * 隐藏一条评论（软删）：内容还在库里，只是公开展示时不再出现。
 *
 * 为什么需要它：协作链接是匿名写入口，被刷屏时**主人必须能收拾**——
 * 否则唯一的办法是撤销整条链接，等于把正常讨论也一起关掉。
 */
export async function hideComment(
  store: Store,
  clock: Clock,
  input: { shareId: string; commentId: string; tenantId: string },
): Promise<{ ok: boolean; status: number; code?: string; message?: string }> {
  const doc = await store.get(input.tenantId, shareComments.collection, input.commentId);
  if (!doc) return { ok: false, status: 404, code: 'RESOURCE_NOT_FOUND', message: '评论不存在' };
  const data = doc.data as Record<string, unknown>;
  if (String(data.shareId) !== input.shareId) return { ok: false, status: 404, code: 'RESOURCE_NOT_FOUND', message: '评论不属于这条链接' };
  if (data.hiddenAt) return { ok: true, status: 200 };
  await store.put({
    id: doc.id,
    tenantId: input.tenantId,
    collection: shareComments.collection,
    expectedVersion: doc.version,
    data: { ...data, hiddenAt: clock.now().toISOString() },
  });
  return { ok: true, status: 200 };
}

export async function addComment(
  store: Store,
  clock: Clock,
  token: string,
  body: { author?: unknown; text?: unknown },
): Promise<AddCommentResult> {
  const link = await linkOfToken(store, clock, token);
  if (!link) return { ok: false, status: 404, code: 'RESOURCE_NOT_FOUND', message: '链接不存在' };
  if (!link.allowComment) {
    return { ok: false, status: 403, code: 'PERMISSION_DENIED', message: '这条链接是只读的：需要组织者开「允许评论」才能留言' };
  }

  const author = String(body.author ?? '').trim().slice(0, 40);
  const text = String(body.text ?? '').trim().slice(0, MAX_LENGTH);
  if (!author) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: '留个昵称，方便别人知道是谁说的' };
  if (text.length < 2) return { ok: false, status: 400, code: 'INVALID_ARGUMENT', message: '评论太短了' };

  const rows = await commentsOf(store, link.tenantId, link.shareId);
  const hourAgo = clock.now().getTime() - 3_600_000;
  const recent = rows.filter((row) => Date.parse(String(row.at ?? '')) >= hourAgo);
  if (recent.length >= MAX_PER_HOUR) {
    return { ok: false, status: 429, code: 'RATE_LIMITED', message: `这条链接一小时内最多 ${MAX_PER_HOUR} 条评论，稍后再试` };
  }

  const commentId = newId(shareComments.prefix);
  await store.put({
    id: commentId,
    tenantId: link.tenantId,
    collection: shareComments.collection,
    data: {
      commentId,
      shareId: link.shareId,
      taskId: link.taskId,
      author,
      text,
      at: clock.now().toISOString(),
    },
  });
  return { ok: true, commentId, shareId: link.shareId, taskId: link.taskId, tenantId: link.tenantId, createdBy: link.createdBy, author, text };
}

/**
 * 隐藏评论（需要任务写权限：分享者是任务的创建者/协作者）。
 *
 * 放在 API 侧而不是分享页上：分享页没有身份，能删评论的必须是"有账号的人"。
 */
export const hideShareComment: Handler = async (input: HandlerInput) => {
  const shareId = String(input.params.shareId ?? '');
  const commentId = String(input.params.commentId ?? '');
  const result = await hideComment(input.deps.store as never, input.deps.clock, {
    shareId,
    commentId,
    tenantId: input.ctx.tenantId,
  });
  if (!result.ok) throw new RoamError('RESOURCE_NOT_FOUND', result.message ?? '评论不存在');
  return { data: { shareId, commentId, hidden: true } };
};
