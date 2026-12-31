/**
 * 任务执行过程的「可接续」部分：事件流（append-only）+ 产物（按内容寻址）+ 断点。
 *
 * 为什么单独成模块：这三件事的完整性规则和任务状态机不是一回事，混在 index.ts 里会被
 * 状态机代码淹掉；而它们恰恰是"换台机器接着干"能不能成立的根。
 *
 * 完整性定义（对齐 DSH durable 的口径）：
 *   1) **只增不改**：事件一旦写入不更新、不删除；更正靠追加新事件。
 *   2) **单调 seq**：同一任务内 seq 从 1 连续递增，任何一端读到的顺序一致。
 *   3) **哈希链**：每条事件的 hash = sha256(规范化 payload + prevHash)，
 *      断链、跳号、被改写都能被 `integrityOf` 查出来 —— 不靠"相信对方"。
 *   4) **幂等**：eventId 由客户端生成，重放同一批只会有一份；网络重试不会把过程写重复。
 *   5) **产物按内容寻址**：sha256 是身份，也是校验；同内容同名字不会重复存。
 *   6) **断点可续**：resumePoint 记"做到第几条事件、产物有哪些、为什么停"，
 *      换机器时按它对齐，而不是靠人回忆。
 *
 * 并发与接续：
 *   - seq 分配沿用审计链那套「链头文档 + expectedVersion 抢占」，跨进程也成立。
 *   - 只有**当前认领者**能写事件/产物/断点；租约过期后别的机器可 takeover，
 *     leaseEpoch 自增作为围栏（fencing）——旧机器再写会被拒，不会和新机器交错。
 */

import { createHash, randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';

export const taskEvents = { collection: 'task_event', prefix: 'evt' };
export const taskEventHead = { collection: 'task_event_head', prefix: 'evth' };
export const taskArtifacts = { collection: 'task_artifact', prefix: 'art' };

/** 单次批量上限：一次塞太多会把事务拖长，也让失败重试代价变大 */
const MAX_EVENTS_PER_BATCH = 100;
/** 产物单条上限（解码后）：先卡在 1 MiB，再大要走对象存储（见 docs/task-continuity.md） */
const MAX_ARTIFACT_BYTES = 1024 * 1024;
const MAX_EVENT_PAYLOAD_BYTES = 16 * 1024;

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

/** 规范化序列化：键排序，避免"同样内容不同键序"算出不同 hash */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

export function eventHash(payload: Record<string, unknown>, prevHash: string): string {
  return createHash('sha256').update(`${canonical(payload)}\n${prevHash}`, 'utf8').digest('hex');
}

function requireHex(value: unknown, field: string): string {
  const text = String(value ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new RoamError('INVALID_ARGUMENT', `${field} 必须是 64 位十六进制 sha256`);
  return text;
}

async function loadTask(input: HandlerInput, taskId: string): Promise<{ data: Record<string, unknown>; version: number }> {
  const doc = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `任务 ${taskId} 不存在`);
  return { data: doc.data as Record<string, unknown>, version: doc.version };
}

/**
 * 当前认领者校验 + 围栏检查。
 * 租约过期**不**在这里放行——放行发生在 claim(takeover)，此处只认"现在谁握着"。
 */
function assertHolder(input: HandlerInput, task: Record<string, unknown>, taskId: string): void {
  // claim 处理写的是 assignee（历史字段），这里两者都认，避免"看着认领了其实没拦住"
  const claimedBy = String(task.assignee ?? task.claimedBy ?? '');
  if (!claimedBy) {
    // 没被认领过：允许写（离线补推、导入过程）——但要在事件里留下是谁写的
    return;
  }
  if (claimedBy !== input.ctx.principalId) {
    throw new RoamError('STATE_CONFLICT', `任务 ${taskId} 当前由 ${claimedBy} 持有，请先 takeover 再写`, {
      claimedBy,
      leaseExpiresAt: task.leaseExpiresAt ?? null,
    });
  }
  const epoch = (input.body as Record<string, unknown> | undefined)?.epoch ?? input.query.epoch;
  if (epoch !== undefined && epoch !== null && epoch !== '') {
    const expected = Number(task.leaseEpoch ?? 0);
    if (Number(epoch) !== expected) {
      throw new RoamError('STATE_CONFLICT', `租约代次不匹配（请求 ${epoch}，当前 ${expected}）：这台机器已被接管`, {
        leaseEpoch: expected,
      });
    }
  }
}

/** 抢一个 seq：链头文档 + expectedVersion，和审计链同一套办法 */
async function reserveEventSeq(
  input: HandlerInput,
  taskId: string,
  build: (seq: number, prevHash: string, at: string) => Record<string, unknown>,
): Promise<{ seq: number; prevHash: string; payload: Record<string, unknown>; hash: string }> {
  const headId = `head:${taskId}`;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const head = await input.deps.store.get(input.ctx.tenantId, taskEventHead.collection, headId);
    const seq = head ? Number(head.data.seq ?? 0) + 1 : 1;
    const prevHash = head ? String(head.data.hash ?? 'genesis') : 'genesis';
    const at = nowIso(input);
    const payload = build(seq, prevHash, at);
    const hash = eventHash(payload, prevHash);
    try {
      await input.deps.store.put({
        id: headId,
        tenantId: input.ctx.tenantId,
        collection: taskEventHead.collection,
        data: { taskId, seq, hash, updatedAt: at },
        ...(head ? { expectedVersion: head.version } : {}),
      });
      return { seq, prevHash, payload, hash };
    } catch (error) {
      const code = error instanceof RoamError ? error.code : '';
      if (code !== 'VERSION_CONFLICT' && code !== 'STATE_CONFLICT') throw error;
    }
  }
  throw new RoamError('STATE_CONFLICT', '事件 seq 竞争过于激烈，本批未写入');
}

/** 追加一批执行事件；同一 eventId 重放只算一次 */
export const appendTaskEvents: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await loadTask(input, taskId);
  assertHolder(input, task.data, taskId);

  const raw = (input.body as Record<string, unknown> | undefined)?.events;
  if (!Array.isArray(raw) || raw.length === 0) throw new RoamError('INVALID_ARGUMENT', 'events 必须是非空数组');
  if (raw.length > MAX_EVENTS_PER_BATCH) {
    throw new RoamError('INVALID_ARGUMENT', `单批最多 ${MAX_EVENTS_PER_BATCH} 条事件`);
  }

  const appended: Array<Record<string, unknown>> = [];
  const duplicates: string[] = [];

  for (const item of raw) {
    const entry = (item ?? {}) as Record<string, unknown>;
    const eventId = String(entry.eventId ?? '').trim();
    if (!eventId) throw new RoamError('INVALID_ARGUMENT', 'events[].eventId 必填（客户端生成，用于幂等）');
    const type = String(entry.type ?? '').trim();
    if (!type) throw new RoamError('INVALID_ARGUMENT', 'events[].type 必填');
    const payload = (entry.payload ?? {}) as Record<string, unknown>;
    const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (payloadBytes > MAX_EVENT_PAYLOAD_BYTES) {
      throw new RoamError('INVALID_ARGUMENT', `单条事件 payload 上限 ${MAX_EVENT_PAYLOAD_BYTES} 字节（当前 ${payloadBytes}）`);
    }

    // 幂等：先查同 taskId + eventId 是否已存在
    const existing = await input.deps.store.list(input.ctx.tenantId, taskEvents.collection, {
      limit: 1,
      filter: { taskId, eventId },
    });
    if (existing.items.length > 0) {
      duplicates.push(eventId);
      continue;
    }

    const reserved = await reserveEventSeq(input, taskId, (seq, prevHash, at) => ({
      taskId,
      eventId,
      seq,
      type,
      payload,
      at: String(entry.at ?? at),
      prevHash,
      actor: input.ctx.principalId,
      deviceId: input.ctx.deviceId ?? null,
      source: input.ctx.channel ?? 'api',
      leaseEpoch: Number(task.data.leaseEpoch ?? 0),
    }));

    const doc = await input.deps.store.put({
      id: newId(taskEvents.prefix),
      tenantId: input.ctx.tenantId,
      collection: taskEvents.collection,
      data: { ...reserved.payload, hash: reserved.hash },
    });
    appended.push({ eventId, seq: reserved.seq, hash: reserved.hash, id: doc.id });
  }

  return { data: { appended: appended.length, duplicates, lastSeq: appended.at(-1)?.seq ?? null, items: appended } };
};

/** 链校验：跳号或 hash 对不上就报出第一处断点 */
export function integrityOf(items: Array<Record<string, unknown>>): { ok: boolean; checked: number; brokenAtSeq: number | null; reason?: string } {
  let prev = 'genesis';
  let expected = 1;
  for (const item of items) {
    const seq = Number(item.seq ?? 0);
    if (seq !== expected) {
      return { ok: false, checked: expected - 1, brokenAtSeq: seq, reason: `seq 不连续：期望 ${expected}，实际 ${seq}` };
    }
    const { hash, ...payload } = item;
    const recomputed = eventHash(payload, prev);
    if (recomputed !== String(hash ?? '')) {
      return { ok: false, checked: expected - 1, brokenAtSeq: seq, reason: 'hash 与内容不一致（被改写或漏字段）' };
    }
    prev = String(hash);
    expected += 1;
  }
  return { ok: true, checked: expected - 1, brokenAtSeq: null };
}

/** 读事件（按 seq 升序，支持 after 断点续读）并顺带做完整性校验 */
export const listTaskEvents: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  await loadTask(input, taskId);
  const after = Number(input.query.after ?? 0);
  const limit = Math.min(Math.max(Number(input.query.limit ?? 200) || 200, 1), 500);

  const result = await input.deps.store.list(input.ctx.tenantId, taskEvents.collection, {
    limit: 1000,
    filter: { taskId },
  });
  const sorted = result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .sort((left, right) => Number(left.seq ?? 0) - Number(right.seq ?? 0));

  const integrity = integrityOf(sorted);
  const window = sorted.filter((item) => Number(item.seq ?? 0) > after).slice(0, limit);
  return {
    data: {
      items: window,
      lastSeq: window.at(-1)?.seq ?? after,
      total: sorted.length,
      hasMore: sorted.some((item) => Number(item.seq ?? 0) > Number(window.at(-1)?.seq ?? after)),
      integrity,
    },
  };
};

/** 上传产物：sha256 既是身份也是校验 */
export const uploadTaskArtifact: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await loadTask(input, taskId);
  assertHolder(input, task.data, taskId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? '').trim();
  if (!name) throw new RoamError('INVALID_ARGUMENT', 'name 必填');
  const kind = String(body.kind ?? 'output').trim();
  const contentType = String(body.contentType ?? 'application/octet-stream').trim();
  const expected = requireHex(body.sha256, 'sha256');
  const contentBase64 = String(body.contentBase64 ?? '');
  if (!contentBase64) throw new RoamError('INVALID_ARGUMENT', 'contentBase64 必填');

  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length === 0) throw new RoamError('INVALID_ARGUMENT', '内容为空');
  if (bytes.length > MAX_ARTIFACT_BYTES) {
    throw new RoamError('INVALID_ARGUMENT', `产物上限 ${MAX_ARTIFACT_BYTES} 字节（当前 ${bytes.length}），更大请走对象存储`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new RoamError('INVALID_ARGUMENT', 'sha256 与内容不符：上传可能被截断或篡改', { expected, actual });
  }

  // 同任务 + 同名字 + 同内容：重复上传直接复用（幂等）
  const existing = await input.deps.store.list(input.ctx.tenantId, taskArtifacts.collection, {
    limit: 5,
    filter: { taskId, name, sha256: actual },
  });
  if (existing.items.length > 0) {
    const doc = existing.items[0]!;
    return { data: { ...doc.data, reused: true } };
  }

  const artifactId = newId(taskArtifacts.prefix);
  const doc = await input.deps.store.put({
    id: artifactId,
    tenantId: input.ctx.tenantId,
    collection: taskArtifacts.collection,
    data: {
      taskId,
      artifactId,
      name,
      kind,
      contentType,
      sha256: actual,
      size: bytes.length,
      contentBase64: bytes.toString('base64'),
      createdBy: input.ctx.principalId,
      createdDeviceId: input.ctx.deviceId ?? null,
      source: input.ctx.channel ?? 'api',
      createdAt: nowIso(input),
      leaseEpoch: Number(task.data.leaseEpoch ?? 0),
    },
  });
  return { data: { ...doc.data, reused: false } };
};

/** 产物清单（不含内容）：接续时先看清单，再按需下载 */
export const listTaskArtifacts: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  await loadTask(input, taskId);
  const result = await input.deps.store.list(input.ctx.tenantId, taskArtifacts.collection, {
    limit: 200,
    filter: { taskId },
  });
  const items = result.items.map((doc) => {
    const { contentBase64, ...meta } = doc.data as Record<string, unknown>;
    return { ...meta, downloadable: Boolean(contentBase64) };
  });
  return { data: { items, total: items.length } };
};

/** 下载产物：带上 content-sha256，客户端自己再核一遍 */
export const downloadTaskArtifact: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const artifactId = param(input, 'artifactId');
  const doc = await input.deps.store.get(input.ctx.tenantId, taskArtifacts.collection, artifactId);
  if (!doc || String((doc.data as Record<string, unknown>).taskId) !== taskId) {
    throw new RoamError('RESOURCE_NOT_FOUND', `产物 ${artifactId} 不存在`);
  }
  const data = doc.data as Record<string, unknown>;
  const content = Buffer.from(String(data.contentBase64 ?? ''), 'base64');
  const actual = createHash('sha256').update(content).digest('hex');
  if (actual !== String(data.sha256)) {
    throw new RoamError('STATE_CONFLICT', '产物内容与登记的 sha256 不一致（存储层被改动过）', {
      expected: data.sha256,
      actual,
    });
  }
  return {
    data: { artifactId, name: data.name, contentType: data.contentType, sha256: actual, size: content.length, contentBase64: content.toString('base64') },
  };
};

/**
 * 记断点：换机器时"从哪继续"的唯一依据。
 * 只允许当前持有者写——否则两台机器各写一个断点，谁也说不清做到哪了。
 */
export const putTaskCheckpoint: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await loadTask(input, taskId);
  assertHolder(input, task.data, taskId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const seq = Number(body.seq ?? 0);
  if (!Number.isInteger(seq) || seq < 0) throw new RoamError('INVALID_ARGUMENT', 'seq 必须是非负整数');
  const resumePoint = {
    seq,
    note: typeof body.note === 'string' ? body.note.slice(0, 500) : null,
    artifactIds: Array.isArray(body.artifactIds) ? body.artifactIds.map(String).slice(0, 100) : [],
    at: nowIso(input),
    by: input.ctx.principalId,
    deviceId: input.ctx.deviceId ?? null,
    leaseEpoch: Number(task.data.leaseEpoch ?? 0),
  };
  const doc = await input.deps.store.put({
    id: taskId,
    tenantId: input.ctx.tenantId,
    collection: 'task',
    data: { ...task.data, resumePoint },
    expectedVersion: task.version,
  });
  return { data: { taskId, resumePoint, version: doc.version } };
};
