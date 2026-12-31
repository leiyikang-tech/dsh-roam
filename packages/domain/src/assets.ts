/**
 * 项目资产库（D7）：产物入库、配额计量、版本历史。
 *
 * 三件事必须同时成立，否则"资产库"只是个文件列表：
 *   1. **配额算得清**：按每个资产"当前版本"的大小累计，旧版本不重复占额；
 *   2. **版本留得住**：新版本不覆盖旧的，`versions[]` 只增不改；
 *   3. **权限一致**：读要看项目成员，写要 editor 以上（viewer 只能看）。
 *
 * 和任务产物的关系：任务产物（0.1.61）是"某次执行的输出"，按 taskId 挂；
 * 项目资产是"项目的东西"，按 projectId 挂、有版本。两者用 sha256 对上——
 * 入库时可以直接引用一个已有的工件（artifactId），不必把内容再传一遍。
 */

import { createHash, randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';

export const projectAssets = { collection: 'project_asset', prefix: 'ast' };

const MAX_ASSET_BYTES = 1024 * 1024;
const KINDS = ['doc', 'sheet', 'slide', 'pdf', 'image', 'video', 'audio', 'web', 'markdown', 'other'];

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

function kindOf(value: unknown): string {
  const text = String(value ?? '').trim().toLowerCase();
  return KINDS.includes(text) ? text : 'other';
}

function requireHex(value: unknown, field: string): string {
  const text = String(value ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new RoamError('INVALID_ARGUMENT', `${field} 必须是 64 位十六进制 sha256`);
  return text;
}

const RANK: Record<string, number> = { admin: 3, editor: 2, viewer: 1 };

/** 与项目模块同一套判定：读要成员，写要 editor+（不引 project.ts 的私有函数，避免循环依赖） */
async function requireRole(input: HandlerInput, projectId: string, need: 'read' | 'write'): Promise<{ role: string; project: Record<string, unknown>; version: number }> {
  const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!project) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId: input.ctx.principalId },
  });
  const doc = member.items[0];
  const active = doc && String((doc.data as Record<string, unknown>).status) === 'active';
  const role = active ? String((doc!.data as Record<string, unknown>).role ?? 'viewer') : '';
  const rank = active ? (RANK[role] ?? 0) : 0;
  const needed = need === 'read' ? 1 : 2;
  if (rank < needed) {
    throw new RoamError(need === 'read' ? 'POLICY_DENIED' : 'PERMISSION_DENIED', active ? `${role} 不能${need === 'read' ? '读' : '写'}该项目资产` : '不是项目成员', {
      projectId,
      role: active ? role : null,
    });
  }
  return { role, project: project.data as Record<string, unknown>, version: project.version };
}

/** 用量：只看当前版本，旧版本不重复计额 */
export function usageOf(assets: Array<Record<string, unknown>>): { usedBytes: number; assetCount: number; byKind: Record<string, number> } {
  let usedBytes = 0;
  const byKind: Record<string, number> = {};
  let assetCount = 0;
  for (const asset of assets) {
    if (asset.deletedAt) continue;
    const versions = Array.isArray(asset.versions) ? (asset.versions as Array<Record<string, unknown>>) : [];
    const current = versions.find((v) => Number(v.version) === Number(asset.currentVersion)) ?? versions.at(-1);
    const size = Number(current?.size ?? 0);
    usedBytes += size;
    assetCount += 1;
    const kind = String(asset.kind ?? 'other');
    byKind[kind] = (byKind[kind] ?? 0) + size;
  }
  return { usedBytes, assetCount, byKind };
}

async function loadAssets(input: HandlerInput, projectId: string): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const result = await input.deps.store.list(input.ctx.tenantId, projectAssets.collection, {
    limit: 1000,
    filter: { projectId },
  });
  return result.items.map((doc) => ({ id: doc.id, data: doc.data as Record<string, unknown> }));
}

async function loadAsset(input: HandlerInput, projectId: string, assetId: string): Promise<{ id: string; data: Record<string, unknown>; version: number }> {
  const doc = await input.deps.store.get(input.ctx.tenantId, projectAssets.collection, assetId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `资产 ${assetId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.projectId) !== projectId) throw new RoamError('RESOURCE_NOT_FOUND', `资产 ${assetId} 不属于项目 ${projectId}`);
  if (data.deletedAt) throw new RoamError('STATE_CONFLICT', `资产 ${assetId} 已删除`, { deletedAt: data.deletedAt });
  return { id: doc.id, data, version: doc.version };
}

/**
 * 解析一次上传的内容：要么给 base64（自己带 sha256），要么引用已有工件 artifactId。
 * 两条路都必须落到 (sha256, size, contentType, content?)，后续逻辑不再分叉。
 */
async function resolveContent(
  input: HandlerInput,
  body: Record<string, unknown>,
): Promise<{ sha256: string; size: number; contentType: string; contentBase64: string | null; artifactId: string | null }> {
  const artifactId = body.artifactId ? String(body.artifactId) : null;
  if (artifactId) {
    const doc = await input.deps.store.get(input.ctx.tenantId, 'task_artifact', artifactId);
    if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `工件 ${artifactId} 不存在，不能引用入库`);
    const data = doc.data as Record<string, unknown>;
    return {
      sha256: String(data.sha256),
      size: Number(data.size ?? 0),
      contentType: String(data.contentType ?? 'application/octet-stream'),
      contentBase64: data.contentBase64 ? String(data.contentBase64) : null,
      artifactId,
    };
  }

  const contentBase64 = String(body.contentBase64 ?? '');
  if (!contentBase64) throw new RoamError('INVALID_ARGUMENT', 'contentBase64 或 artifactId 必填');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length === 0) throw new RoamError('INVALID_ARGUMENT', '内容为空');
  if (bytes.length > MAX_ASSET_BYTES) {
    throw new RoamError('INVALID_ARGUMENT', `单次资产上限 ${MAX_ASSET_BYTES} 字节（当前 ${bytes.length}），更大请走对象存储`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  const expected = body.sha256 ? requireHex(body.sha256, 'sha256') : actual;
  if (actual !== expected) {
    throw new RoamError('INVALID_ARGUMENT', 'sha256 与内容不符：上传可能被截断或篡改', { expected, actual });
  }
  return {
    sha256: actual,
    size: bytes.length,
    contentType: String(body.contentType ?? 'application/octet-stream'),
    contentBase64: bytes.toString('base64'),
    artifactId: null,
  };
}

/** 建资产（v1）：入库前先算配额，超了直接拒，不留半截 */
export const createAsset: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const { project } = await requireRole(input, projectId, 'write');

  const body = (input.body ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? '').trim();
  if (!name) throw new RoamError('INVALID_ARGUMENT', 'name 必填');
  if (name.length > 200) throw new RoamError('INVALID_ARGUMENT', 'name 最长 200 字');

  const content = await resolveContent(input, body);
  const quota = Number(project.assetQuotaBytes ?? 0);
  const existing = await loadAssets(input, projectId);
  const used = usageOf(existing.map((item) => item.data)).usedBytes;
  if (quota > 0 && used + content.size > quota) {
    throw new RoamError('STATE_CONFLICT', `项目配额不足：已用 ${used} + 本次 ${content.size} > 上限 ${quota}`, {
      usedBytes: used,
      incomingBytes: content.size,
      quotaBytes: quota,
    });
  }

  const at = nowIso(input);
  const assetId = newId(projectAssets.prefix);
  const version = {
    version: 1,
    sha256: content.sha256,
    size: content.size,
    contentType: content.contentType,
    contentBase64: content.contentBase64,
    artifactId: content.artifactId,
    note: typeof body.note === 'string' ? body.note.slice(0, 200) : null,
    createdBy: input.ctx.principalId,
    createdAt: at,
  };
  const doc = await input.deps.store.put({
    id: assetId,
    tenantId: input.ctx.tenantId,
    collection: projectAssets.collection,
    data: {
      assetId,
      projectId,
      name,
      kind: kindOf(body.kind),
      currentVersion: 1,
      versions: [version],
      createdBy: input.ctx.principalId,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    },
  });

  await input.deps.store.put({
    id: newId('aud'),
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: { projectId, action: 'asset.created', actor: input.ctx.principalId, detail: { assetId, name, size: content.size, sha256: content.sha256 }, at },
  });

  return {
    status: 201,
    data: { assetId, name, kind: kindOf(body.kind), currentVersion: 1, size: content.size, sha256: content.sha256, usedBytes: used + content.size, quotaBytes: quota },
  };
};

/** 清单：不返回内容，只给元信息与当前版本大小 */
export const listAssets: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireRole(input, projectId, 'read');
  const assets = await loadAssets(input, projectId);
  const alive = assets.filter((item) => !item.data.deletedAt);
  const items = alive
    .map((item) => {
      const versions = (item.data.versions ?? []) as Array<Record<string, unknown>>;
      const current = versions.find((v) => Number(v.version) === Number(item.data.currentVersion)) ?? versions.at(-1) ?? {};
      return {
        assetId: item.data.assetId,
        name: item.data.name,
        kind: item.data.kind,
        currentVersion: item.data.currentVersion,
        versionCount: versions.length,
        size: current.size,
        sha256: current.sha256,
        contentType: current.contentType,
        updatedAt: item.data.updatedAt,
        createdBy: item.data.createdBy,
      };
    })
    .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')));
  const usage = usageOf(alive.map((item) => item.data));
  return { data: { items, total: items.length, usage } };
};

export const getAsset: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const assetId = param(input, 'assetId');
  await requireRole(input, projectId, 'read');
  const asset = await loadAsset(input, projectId, assetId);
  const versions = ((asset.data.versions ?? []) as Array<Record<string, unknown>>).map((v) => {
    const { contentBase64, ...meta } = v;
    return { ...meta, downloadable: Boolean(contentBase64) };
  });
  return { data: { ...asset.data, versions, version: asset.version } };
};

/** 追加版本：老版本保留，配额按"新版本替换旧版本"的差额算 */
export const addAssetVersion: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const assetId = param(input, 'assetId');
  const { project } = await requireRole(input, projectId, 'write');
  const asset = await loadAsset(input, projectId, assetId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const content = await resolveContent(input, body);
  const versions = (asset.data.versions ?? []) as Array<Record<string, unknown>>;
  const current = versions.find((v) => Number(v.version) === Number(asset.data.currentVersion)) ?? versions.at(-1) ?? {};

  if (String(current.sha256) === content.sha256) {
    // 同内容再传一次：幂等返回，不造一个"内容完全一样的新版本"
    return {
      data: {
        assetId,
        currentVersion: Number(asset.data.currentVersion),
        size: Number(current.size ?? 0),
        sha256: content.sha256,
        duplicate: true,
      },
    };
  }

  const quota = Number(project.assetQuotaBytes ?? 0);
  const others = (await loadAssets(input, projectId)).filter((item) => String(item.data.assetId) !== assetId);
  const usedWithoutThis = usageOf(others.map((item) => item.data)).usedBytes;
  if (quota > 0 && usedWithoutThis + content.size > quota) {
    throw new RoamError('STATE_CONFLICT', `项目配额不足：其他资产 ${usedWithoutThis} + 本版本 ${content.size} > 上限 ${quota}`, {
      usedBytes: usedWithoutThis,
      incomingBytes: content.size,
      quotaBytes: quota,
    });
  }

  const at = nowIso(input);
  const nextVersion = Math.max(...versions.map((v) => Number(v.version) || 0), 0) + 1;
  const doc = await input.deps.store.put({
    id: asset.id,
    tenantId: input.ctx.tenantId,
    collection: projectAssets.collection,
    expectedVersion: asset.version,
    data: {
      ...asset.data,
      currentVersion: nextVersion,
      versions: [
        ...versions,
        {
          version: nextVersion,
          sha256: content.sha256,
          size: content.size,
          contentType: content.contentType,
          contentBase64: content.contentBase64,
          artifactId: content.artifactId,
          note: typeof body.note === 'string' ? body.note.slice(0, 200) : null,
          createdBy: input.ctx.principalId,
          createdAt: at,
        },
      ],
      updatedAt: at,
    },
  });

  await input.deps.store.put({
    id: newId('aud'),
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: { projectId, action: 'asset.version_added', actor: input.ctx.principalId, detail: { assetId, version: nextVersion, size: content.size }, at },
  });

  return {
    data: { assetId, currentVersion: nextVersion, size: content.size, sha256: content.sha256, usedBytes: usedWithoutThis + content.size, quotaBytes: quota, version: doc.version },
  };
};

/** 软删除：只标记，配额立刻释放；内容留在库里，需要时可人工恢复 */
export const deleteAsset: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const assetId = param(input, 'assetId');
  await requireRole(input, projectId, 'write');
  const asset = await loadAsset(input, projectId, assetId);
  const at = nowIso(input);
  const doc = await input.deps.store.put({
    id: asset.id,
    tenantId: input.ctx.tenantId,
    collection: projectAssets.collection,
    expectedVersion: asset.version,
    data: { ...asset.data, deletedAt: at, deletedBy: input.ctx.principalId, updatedAt: at },
  });
  await input.deps.store.put({
    id: newId('aud'),
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: { projectId, action: 'asset.deleted', actor: input.ctx.principalId, detail: { assetId }, at },
  });
  const remaining = usageOf((await loadAssets(input, projectId)).map((item) => item.data).filter((data) => !data.deletedAt));
  return { data: { assetId, deletedAt: at, usedBytes: remaining.usedBytes, version: doc.version } };
};

/** 用量：配额、已用、按类型分布——项目卡片上要显示的就是这几个数 */
export const getProjectUsage: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const { project } = await requireRole(input, projectId, 'read');
  const assets = await loadAssets(input, projectId);
  const usage = usageOf(assets.map((item) => item.data));
  const quotaBytes = Number(project.assetQuotaBytes ?? 0);
  return {
    data: {
      projectId,
      usedBytes: usage.usedBytes,
      quotaBytes,
      remainingBytes: quotaBytes > 0 ? Math.max(quotaBytes - usage.usedBytes, 0) : null,
      assetCount: usage.assetCount,
      byKind: usage.byKind,
    },
  };
};
