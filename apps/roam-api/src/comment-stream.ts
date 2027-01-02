/**
 * 分享页留言的实时推送（SSE）。
 *
 * 为什么不用轮询：分享页是给人看的，2 秒一拉会在每分钟几十条留言时变成噪音；
 * 而且轮询在"页面开着没人说话"时也一直在发请求。
 *
 * 边界仍然是那条：**公开页只能看到这条链接的留言**，推送也一样——
 * 订阅按 shareId 分桶，发一条留言只推给订阅了同一条链接的人。
 */

const subscribers = new Map<string, Set<(event: string, data: unknown) => void>>();

export type CommentEvent = { commentId: string; author: string; text: string; at: string };

/** 订阅一条链接的留言；返回退订函数 */
export function subscribeComments(shareId: string, send: (event: string, data: unknown) => void): () => void {
  const bucket = subscribers.get(shareId) ?? new Set();
  bucket.add(send);
  subscribers.set(shareId, bucket);
  return () => {
    const current = subscribers.get(shareId);
    if (!current) return;
    current.delete(send);
    if (current.size === 0) subscribers.delete(shareId);
  };
}

/** 广播一条新留言（只给订阅了同一条链接的人） */
export function publishComment(shareId: string, event: CommentEvent): number {
  const bucket = subscribers.get(shareId);
  if (!bucket || bucket.size === 0) return 0;
  let delivered = 0;
  for (const send of bucket) {
    try {
      send('comment', event);
      delivered += 1;
    } catch {
      // 单个连接写失败不影响其它人
    }
  }
  return delivered;
}

/** 当前订阅数（给巡检/诊断用：能证明"有人在听"） */
export function subscriberCount(shareId?: string): number {
  if (shareId) return subscribers.get(shareId)?.size ?? 0;
  let total = 0;
  for (const bucket of subscribers.values()) total += bucket.size;
  return total;
}
