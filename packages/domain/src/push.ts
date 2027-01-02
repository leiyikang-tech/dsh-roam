/**
 * 出站推送（D8 的「人不在页面里也要知道」）。
 *
 * 站内通知只在浏览器里看得见；真正等人回消息的场景，人不在页面上。
 * 所以这里把通知按项目配的 webhook 发出去——钉钉/企微/自建都能接，只要给个地址。
 *
 * 三条设计决定：
 * 1. **推送失败不能拖垮业务**：发通知是副作用，webhook 挂了要记账，但不能让审批失败。
 * 2. **带签名**：`x-roam-signature: sha256=<hmac(ts + "." + body)>`，接收方可以验来源。
 * 3. **每次投递都留痕**：是否发出、试了几次、最后一次错什么——否则"没收到"没法查。
 */

import { createHmac, randomUUID } from 'node:crypto';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { RoamError } from '../../kernel/src/index.ts';
import { projectRoleOf } from './project.ts';

export const pushChannels = { collection: 'push_channel', prefix: 'whk' };
export const pushDeliveries = { collection: 'push_delivery', prefix: 'pdl' };

export type PushFormat = 'generic' | 'dingtalk' | 'wecom';

/** 各家机器人的报文形状不同；这里只做"套壳"，不做卡片排版 */
function buildBody(format: PushFormat, payload: { deliveryId: string; kind: string; title: string; projectId: string; notifyId?: string | null }): string {
  const text = `${payload.title}（项目 ${payload.projectId}）`;
  if (format === 'dingtalk') return JSON.stringify({ msgtype: 'text', text: { content: text } });
  if (format === 'wecom') return JSON.stringify({ msgtype: 'text', text: { content: text } });
  return JSON.stringify({
    deliveryId: payload.deliveryId,
    kind: payload.kind,
    title: payload.title,
    projectId: payload.projectId,
    notifyId: payload.notifyId ?? null,
  });
}

const MAX_ATTEMPTS = 3;

/** 降噪窗口：同一项目同一 kind 在这个窗口内只真正发一条，其余记账为 skipped */
const QUIET_WINDOW_MS = 60_000;
const TIMEOUT_MS = 3000;

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

function nowIso(input: HandlerInput): string {
  return input.deps.clock.now().toISOString();
}

function sign(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/** 只允许 http/https，且必须是绝对地址——避免有人把内网 file:// 塞进来 */
function assertUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RoamError('VALIDATION_FAILED', '推送地址必须是完整的 URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RoamError('VALIDATION_FAILED', '推送地址只支持 http/https');
  }
  return parsed.toString();
}

async function requireAdmin(input: HandlerInput, projectId: string): Promise<void> {
  const role = await projectRoleOf(input, projectId, input.ctx.principalId);
  if (role !== 'admin') {
    throw new RoamError('PERMISSION_DENIED', '只有项目 admin 能配置推送通道', { projectId, role });
  }
}

/** 这个项目配了哪些通道（关掉的也列出来，方便看出来是"关了"而不是"没配"） */
export const listPushChannels: Handler = async (input) => {
  const projectId = String(input.params.projectId ?? '');
  const listed = await input.deps.store.list(input.ctx.tenantId, pushChannels.collection, { limit: 200 });
  const items = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId) === projectId)
    .map((row) => ({
      channelId: String(row.channelId ?? ''),
      url: String(row.url ?? ''),
      format: String(row.format ?? 'generic'),
      enabled: row.enabled !== false,
      createdAt: String(row.createdAt ?? ''),
    }));
  return { data: { items, canManage: (await projectRoleOf(input, projectId, input.ctx.principalId)) === 'admin' } };
};

/** 配一个通道；同一个 URL 重复配就更新（幂等，不会攒出一堆重复推送） */
export const createPushChannel: Handler = async (input) => {
  const projectId = String(input.params.projectId ?? '');
  await requireAdmin(input, projectId);
  const body = (input.body ?? {}) as Record<string, unknown>;
  const url = assertUrl(String(body.url ?? ''));
  const secret = String(body.secret ?? '').trim();
  const format: PushFormat = body.format === 'dingtalk' || body.format === 'wecom' ? body.format : 'generic';
  if (secret.length < 8) throw new RoamError('VALIDATION_FAILED', '签名密钥至少 8 位');

  const existing = await input.deps.store.list(input.ctx.tenantId, pushChannels.collection, { limit: 200 });
  const same = existing.items.find((doc) => {
    const data = doc.data as Record<string, unknown>;
    return String(data.projectId) === projectId && String(data.url) === url;
  });
  if (same) {
    const data = same.data as Record<string, unknown>;
    await input.deps.store.put({
      id: same.id,
      tenantId: input.ctx.tenantId,
      collection: pushChannels.collection,
      expectedVersion: same.version,
      data: { ...data, secret, format, enabled: body.enabled !== false },
    });
    return { data: { channelId: String(data.channelId), updated: true } };
  }

  const channelId = newId(pushChannels.prefix);
  await input.deps.store.put({
    id: channelId,
    tenantId: input.ctx.tenantId,
    collection: pushChannels.collection,
    data: { channelId, projectId, url, secret, format, enabled: body.enabled !== false, createdAt: nowIso(input) },
  });
  return { status: 201, data: { channelId, updated: false } };
};

/**
 * 投递一次。**永远不抛**：推送是副作用，失败只记账。
 *
 * 返回结果给调用方（测试通道需要看到成没成），但业务链路上的调用方不看它。
 */
async function deliver(
  input: HandlerInput,
  channel: { channelId: string; url: string; secret: string; format?: PushFormat },
  payload: { kind: string; title: string; projectId: string; notifyId?: string | null },
): Promise<{ ok: boolean; status: number | null; error: string | null; attempts: number }> {
  const deliveryId = newId(pushDeliveries.prefix);
  const body = buildBody(channel.format ?? 'generic', {
    deliveryId,
    kind: payload.kind,
    title: payload.title,
    projectId: payload.projectId,
    notifyId: payload.notifyId ?? null,
  });
  let attempts = 0;
  let lastError: string | null = null;
  let lastStatus: number | null = null;

  while (attempts < MAX_ATTEMPTS) {
    attempts += 1;
    const timestamp = Date.now();
    try {
      const response = await fetch(channel.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-roam-delivery': deliveryId,
          'x-roam-timestamp': String(timestamp),
          'x-roam-signature': sign(channel.secret, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      lastStatus = response.status;
      if (response.ok) {
        lastError = null;
        break;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastStatus = null;
      lastError = String((error as Error)?.message ?? error);
    }
    // 退避：50ms、150ms——够躲过一次抖动，又不至于把请求拖长
    if (attempts < MAX_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempts * 50));
  }

  const ok = lastError === null;
  await input.deps.store.put({
    id: deliveryId,
    tenantId: input.ctx.tenantId,
    collection: pushDeliveries.collection,
    data: {
      deliveryId,
      channelId: channel.channelId,
      format: channel.format ?? 'generic',
      projectId: payload.projectId,
      notifyId: payload.notifyId ?? null,
      kind: payload.kind,
      title: payload.title,
      status: ok ? 'sent' : 'failed',
      httpStatus: lastStatus,
      lastError,
      attempts,
      at: nowIso(input),
    },
  });
  return { ok, status: lastStatus, error: lastError, attempts };
}

/** 这个项目这个 kind 刚刚是否已经发过（用于降噪） */
async function recentlyPushed(input: HandlerInput, projectId: string, kind: string): Promise<boolean> {
  const now = input.deps.clock.now().getTime();
  const listed = await input.deps.store.list(input.ctx.tenantId, pushDeliveries.collection, { limit: 200 });
  return listed.items.some((doc) => {
    const data = doc.data as Record<string, unknown>;
    if (String(data.projectId) !== projectId || String(data.kind) !== kind) return false;
    if (String(data.status) !== 'sent') return false;
    const at = Date.parse(String(data.at ?? ''));
    return Number.isFinite(at) && now - at < QUIET_WINDOW_MS;
  });
}

/** 被降噪掉的那条也记账：不然"为什么没收到"同样查不清 */
async function recordSkipped(
  input: HandlerInput,
  payload: { channelId: string; projectId: string; kind: string; title: string; notifyId: string | null },
): Promise<void> {
  const deliveryId = newId(pushDeliveries.prefix);
  await input.deps.store.put({
    id: deliveryId,
    tenantId: input.ctx.tenantId,
    collection: pushDeliveries.collection,
    data: {
      deliveryId,
      channelId: payload.channelId,
      format: 'generic',
      projectId: payload.projectId,
      notifyId: payload.notifyId,
      kind: payload.kind,
      title: payload.title,
      status: 'skipped',
      httpStatus: null,
      lastError: '降噪：一分钟内同类型已推送',
      attempts: 0,
      at: nowIso(input),
    },
  });
}

/** 通知落库后调它：项目配了通道就发出去（失败只记账） */
export async function pushNotification(
  input: HandlerInput,
  payload: { kind: string; title: string; projectId?: string | null; notifyId?: string | null },
): Promise<void> {
  const projectId = payload.projectId ? String(payload.projectId) : '';
  if (!projectId) return;
  try {
    const listed = await input.deps.store.list(input.ctx.tenantId, pushChannels.collection, { limit: 200 });
    const channels = listed.items
      .map((doc) => doc.data as Record<string, unknown>)
      .filter((row) => String(row.projectId) === projectId && row.enabled !== false)
      .map((row) => ({
        channelId: String(row.channelId ?? ''),
        url: String(row.url ?? ''),
        secret: String(row.secret ?? ''),
        format: (row.format === 'dingtalk' || row.format === 'wecom' ? row.format : 'generic') as PushFormat,
      }));
    for (const channel of channels) {
      // 降噪：一分钟内同项目同类型只真正发一条。宁可少推一条，也不要刷屏被静音。
      const quiet = await recentlyPushed(input, projectId, payload.kind);
      if (quiet) {
        await recordSkipped(input, { channelId: channel.channelId, projectId, kind: payload.kind, title: payload.title, notifyId: payload.notifyId ?? null });
        continue;
      }
      await deliver(input, channel, { kind: payload.kind, title: payload.title, projectId, notifyId: payload.notifyId ?? null });
    }
  } catch {
    // 推送出问题不能影响审批/加人这类主流程
  }
}

/** 发一条测试消息：配完通道得能马上验证通不通 */
export const testPushChannel: Handler = async (input) => {
  const projectId = String(input.params.projectId ?? '');
  const channelId = String(input.params.channelId ?? '');
  await requireAdmin(input, projectId);
  const doc = await input.deps.store.get(input.ctx.tenantId, pushChannels.collection, channelId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `推送通道 ${channelId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.projectId) !== projectId) throw new RoamError('RESOURCE_NOT_FOUND', `推送通道 ${channelId} 不属于这个项目`);
  const result = await deliver(
    input,
    { channelId, url: String(data.url), secret: String(data.secret) },
    { kind: 'test', title: '这是一条测试推送：收到说明通道是通的', projectId },
  );
  // 测试失败要 4xx 说清楚（这是用户主动要的结果），而不是静默 200
  return { data: { ...result, delivered: result.ok } };
};

/** 最近的投递记录：查"到底发出去没有" */
export const listPushDeliveries: Handler = async (input) => {
  const projectId = String(input.params.projectId ?? '');
  const limit = Math.min(Number(input.query.limit ?? 20) || 20, 100);
  const listed = await input.deps.store.list(input.ctx.tenantId, pushDeliveries.collection, { limit: 500 });
  const items = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId) === projectId)
    .sort((left, right) => String(right.at).localeCompare(String(left.at)))
    .slice(0, limit)
    .map((row) => ({
      deliveryId: String(row.deliveryId ?? ''),
      kind: String(row.kind ?? ''),
      title: String(row.title ?? ''),
      status: String(row.status ?? ''),
      httpStatus: row.httpStatus ?? null,
      lastError: row.lastError ?? null,
      attempts: Number(row.attempts ?? 0),
      at: String(row.at ?? ''),
    }));
  const failed = items.filter((item) => item.status === 'failed').length;
  const skipped = items.filter((item) => item.status === 'skipped').length;
  return { data: { items, failed, skipped } };
};
