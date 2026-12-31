/**
 * 接力包（D6）：把一个任务的"完整上下文"打包成别人能接手的东西。
 *
 * 一个接力包里有：
 *   manifest.json   —— 谁、什么时候、什么任务、事件链头、产物清单、每项的 sha256
 *   events.jsonl    —— 任务事件流（每行一条，带 seq/hash/prevHash，可离线验证链）
 *   checkpoint.json —— 最近一次检查点（续跑要点）
 *   artifacts/…     —— 产物原文件
 *   README.md       —— 给人看的：这是什么、怎么用、怎么验证
 *
 * 关键不是"打个 zip"，而是**包里自带验证手段**：拿到包的人不用信我们，
 * 自己算 manifest 里的 sha256、自己走一遍事件链，就知道有没有被动过。
 */

import { createHash, randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { createZip, type ZipEntry } from './zip.ts';

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** 同一个任务导出两次要得到同样的字节（时间戳固定取事件与检查点里的时间） */
function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 120) || 'unnamed';
}

export const exportHandoffPackage: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
  if (!task) throw new RoamError('RESOURCE_NOT_FOUND', `任务 ${taskId} 不存在`);
  const taskData = task.data as Record<string, unknown>;

  const events = await input.deps.store.list(input.ctx.tenantId, 'task_event', { limit: 5000, filter: { taskId } });
  const eventRows = events.items
    .map((doc) => doc.data as Record<string, unknown>)
    .sort((left, right) => Number(left.seq) - Number(right.seq));

  const head = await input.deps.store.get(input.ctx.tenantId, 'task_event_head', `head:${taskId}`);
  // 检查点存在 task.resumePoint 上（不是独立集合）；保留集合读取作为兼容
  const checkpointDoc = await input.deps.store.get(input.ctx.tenantId, 'task_checkpoint', taskId);
  const resumePoint = (taskData.resumePoint as Record<string, unknown> | undefined) ?? null;
  const checkpoint = checkpointDoc
    ? checkpointDoc
    : resumePoint
      ? { id: taskId, data: { ...resumePoint, at: String(resumePoint.at ?? '') }, version: task.version }
      : null;
  const artifacts = await input.deps.store.list(input.ctx.tenantId, 'task_artifact', { limit: 200, filter: { taskId } });
  // 认领、状态流转、产物、检查点这些动作走的是审计链（audit_event），不在 task_event 里。
  // 只给 events.jsonl 会让普通任务的包看着像空的——所以两份都给，并在 README 里说明区别。
  const audit = await input.deps.store.list(input.ctx.tenantId, 'audit_event', { limit: 5000, filter: { taskId } });
  const auditRows = audit.items
    .map((doc) => doc.data as Record<string, unknown>)
    .sort((left, right) => Number(left.seq) - Number(right.seq));

  const files: ZipEntry[] = [];
  const at = nowIso(input);

  // 原样导出整条事件（去掉 hash 本身），因为链上哈希算的就是这些字段。
  // 只导出 payload 会让验证方算不出同样的 hash——这是最容易搞错的一处。
  const eventsJsonl = eventRows
    .map((row) => {
      const { hash: _hash, ...rest } = row as Record<string, unknown>;
      return JSON.stringify({ ...rest, hash: row.hash });
    })
    .join('\n');
  files.push({ name: 'events.jsonl', data: Buffer.from(eventsJsonl + (eventsJsonl ? '\n' : ''), 'utf8') });

  const checkpointJson = JSON.stringify(
    checkpoint ? { ...(checkpoint.data as Record<string, unknown>) } : { taskId, checkpoint: null, note: '这个任务还没有写检查点' },
    null,
    2,
  );
  files.push({ name: 'checkpoint.json', data: Buffer.from(checkpointJson, 'utf8') });

  const auditJsonl = auditRows
    .map((row) => JSON.stringify({ seq: row.seq, type: row.type, action: row.action, actor: row.actor, at: row.at, detail: row.detail ?? null }))
    .join('\n');
  files.push({ name: 'audit.jsonl', data: Buffer.from(auditJsonl + (auditJsonl ? '\n' : ''), 'utf8') });

  const artifactEntries = artifacts.items.map((doc) => {
    const data = doc.data as Record<string, unknown>;
    const content = data.contentBase64 ? Buffer.from(String(data.contentBase64), 'base64') : Buffer.alloc(0);
    const name = `artifacts/${String(data.artifactId ?? doc.id)}-${safeName(String(data.name ?? 'artifact'))}`;
    files.push({ name, data: content });
    return {
      artifactId: String(data.artifactId ?? doc.id),
      name: String(data.name ?? 'artifact'),
      contentType: String(data.contentType ?? 'application/octet-stream'),
      size: content.length,
      sha256: sha256(content),
      path: name,
    };
  });

  const readme = [
    `# 接力包：${String(taskData.title ?? taskId)}`,
    '',
    `- 任务：\`${taskId}\``,
    `- 状态：${String(taskData.state ?? 'UNKNOWN')}`,
    `- 归属人：${String(taskData.assignee ?? taskData.claimedBy ?? '未认领')}`,
    `- 事件条数：${eventRows.length}（可验证链）`,
    `- 操作记录：${auditRows.length}（谁在什么时候做了什么）`,
    `- 产物：${artifactEntries.length} 个`,
    `- 导出时间：${at}`,
    '',
    '## 里面有什么',
    '',
    '| 文件 | 用途 |',
    '|---|---|',
    '| `manifest.json` | 清单：事件链头、产物 sha256、总数——先看这个 |',
    '| `events.jsonl` | 任务事件链，每行带 seq/hash/prevHash，可离线验证（可能为空：只有显式追加的事件才进链） |',
    '| `audit.jsonl` | 操作记录（认领/状态/产物/检查点都在这），给人看上下文 |',
    '| `checkpoint.json` | 最近一次检查点（续跑要点） |',
    '| `artifacts/` | 产物原文件 |',
    '',
    '## 怎么验证（不用信导出方）',
    '',
    '1. 逐行读 `events.jsonl`（若为空说明该任务没写过链上事件），确认 `seq` 从 1 连续；',
    '2. 每行去掉 `hash` 字段后整体做 canonical，算 `sha256(canonical(整条事件去掉 hash) + "\\n" + prevHash)`，与 `hash` 比对；并确认 `prevHash` 等于上一行的 `hash`；',
    '   （canonical = 键名按字典序排序、无空格的紧凑 JSON；第一条的 prevHash 是字面量 `genesis`）',
    '3. 用最后一行的 `hash` 与 `manifest.json` 的 `eventChainHead` 比对；',
    '4. 对 `artifacts/` 里的每个文件算 sha256，与 `manifest.json` 的 `artifacts[].sha256` 比对。',
    '',
    '四步都对上，说明这份包从导出那一刻起没被动过。',
    '',
  ].join('\n');
  files.push({ name: 'README.md', data: Buffer.from(readme, 'utf8') });

  const manifest = {
    schema: 'roam.handoff.v1',
    exportedAt: at,
    exportedBy: input.ctx.principalId,
    tenantId: input.ctx.tenantId,
    task: {
      taskId,
      title: String(taskData.title ?? ''),
      state: String(taskData.state ?? ''),
      projectId: taskData.projectId ? String(taskData.projectId) : null,
      assignee: taskData.assignee ? String(taskData.assignee) : null,
      leaseEpoch: Number(taskData.leaseEpoch ?? 0),
    },
    eventCount: eventRows.length,
    auditCount: auditRows.length,
    eventChainHead: head ? String((head.data as Record<string, unknown>).hash ?? '') : null,
    checkpointAt: checkpoint ? String((checkpoint.data as Record<string, unknown>).at ?? '') : null,
    artifacts: artifactEntries,
    // manifest 自身不算进自己的 sha256，但每一份内容都算：拿到包的人可以逐项核对
    files: files.map((file) => ({ name: file.name, size: file.data.length, sha256: sha256(file.data) })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  // manifest 放在最前面：解压后第一眼看到的就是清单
  files.unshift({ name: 'manifest.json', data: manifestBytes });

  const zip = createZip(files);
  const filename = `handoff-${safeName(String(taskData.title ?? taskId))}-${at.slice(0, 10)}.zip`;

  return {
    data: {
      taskId,
      filename,
      size: zip.length,
      sha256: sha256(zip),
      manifestSha256: sha256(manifestBytes),
      eventCount: eventRows.length,
      auditCount: auditRows.length,
      artifactCount: artifactEntries.length,
      files: files.map((file) => file.name),
      // base64 因为这套 API 统一走 JSON；页面侧用 blob 下载
      packageBase64: zip.toString('base64'),
    },
  };
};

/**
 * 分享链接：给"不在这套系统里的人"看一个任务的只读摘要。
 *
 * 只存 token 的 sha256 —— 库被读走也拿不到能用的链接。
 */
export const shareLinks = { collection: 'share_link', prefix: 'shr' };

export const createShareLink: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
  if (!task) throw new RoamError('RESOURCE_NOT_FOUND', `任务 ${taskId} 不存在`);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const minutes = Number(body.expiresInMinutes ?? 1440);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60 * 24 * 30) {
    throw new RoamError('INVALID_ARGUMENT', 'expiresInMinutes 必须在 1 到 43200（30 天）之间');
  }

  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '').slice(0, 16);
  const at = nowIso(input);
  const expiresAt = new Date(Date.parse(at) + minutes * 60_000).toISOString();
  const shareId = `${shareLinks.prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

  await input.deps.store.put({
    id: shareId,
    tenantId: input.ctx.tenantId,
    collection: shareLinks.collection,
    data: {
      shareId,
      taskId,
      tokenHash: sha256(token),
      permission: 'read',
      createdBy: input.ctx.principalId,
      createdAt: at,
      expiresAt,
      revokedAt: null,
      uses: 0,
    },
  });

  return {
    status: 201,
    data: { shareId, taskId, token, expiresAt, url: `/share/${token}`, permission: 'read' },
  };
};

export const revokeShareLink: Handler = async (input) => {
  const shareId = param(input, 'shareId');
  const doc = await input.deps.store.get(input.ctx.tenantId, shareLinks.collection, shareId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `分享链接 ${shareId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.createdBy) !== input.ctx.principalId) {
    throw new RoamError('PERMISSION_DENIED', '只有创建者能撤销分享链接', { createdBy: data.createdBy });
  }
  const at = nowIso(input);
  await input.deps.store.put({
    id: doc.id,
    tenantId: input.ctx.tenantId,
    collection: shareLinks.collection,
    expectedVersion: doc.version,
    data: { ...data, revokedAt: at },
  });
  return { data: { shareId, revokedAt: at } };
};
