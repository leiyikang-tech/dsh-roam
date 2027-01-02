/**
 * 生成物（artifacts）与自定义视图（custom views）。
 *
 * 对应 pi-roam-projects 的 Artifacts：项目里做出来的文档、widget、看板列在面板里，
 * 任何一个都可以钉成自己的标签页（最多 12 个）。
 *
 * 三条边界：
 *   1. **widget 有脚本，打开才运行**：页面用 sandbox iframe + srcdoc 渲染，
 *      不给 allow-same-origin——一个 widget 不该能读到控制面的 cookie 或 DOM；
 *   2. **视图只是"指向"生成物**：删视图不删生成物；
 *   3. **视图有上限（12）**：没有上限的"钉住"最后会变成一面墙。
 */

import { createHash } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';

export const artifacts = { collection: 'artifact', prefix: 'art' };
export const artifactViews = { collection: 'artifact_view', prefix: 'avw' };

const MAX_VIEWS = 12;
const MAX_CONTENT = 200_000;
const MAX_TITLE = 120;
const KINDS = ['document', 'widget', 'board'];

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const newId = (prefix: string): string => `${prefix}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`;

async function requireMember(input: HandlerInput, projectId: string): Promise<void> {
  const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!project) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId: input.ctx.principalId },
  });
  const row = member.items[0];
  const active = Boolean(row) && String((row.data as Record<string, unknown>).status) === 'active';
  if (!active) throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员`, { projectId });
}

function hashOf(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/** 预览文字：文档给开头，看板给标题，widget 不给（要打开才知道长什么样） */
function previewOf(kind: string, content: string): string {
  if (kind === 'widget') return '';
  const text = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 120);
}

async function allArtifacts(input: HandlerInput, projectId: string): Promise<Array<Record<string, unknown>>> {
  const listed = await input.deps.store.list(input.ctx.tenantId, artifacts.collection, { limit: 1000 });
  return listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId) === projectId && !row.deletedAt)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

async function allViews(input: HandlerInput, projectId: string): Promise<Array<Record<string, unknown>>> {
  const listed = await input.deps.store.list(input.ctx.tenantId, artifactViews.collection, { limit: 200 });
  return listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId) === projectId && !row.deletedAt)
    .sort((left, right) => Number(left.order ?? 0) - Number(right.order ?? 0));
}

export const listArtifacts: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);
  const rows = await allArtifacts(input, projectId);
  const views = await allViews(input, projectId);
  const pinned = new Set(views.map((view) => String(view.artifactId)));
  return {
    data: {
      projectId,
      items: rows.map((row) => ({
        artifactId: String(row.artifactId ?? ''),
        kind: String(row.kind ?? ''),
        title: String(row.title ?? ''),
        preview: previewOf(String(row.kind ?? ''), String(row.content ?? '')),
        contentHash: String(row.contentHash ?? ''),
        taskId: row.taskId ? String(row.taskId) : null,
        createdBy: String(row.createdBy ?? ''),
        createdAt: String(row.createdAt ?? ''),
        updatedAt: String(row.updatedAt ?? ''),
        pinned: pinned.has(String(row.artifactId ?? '')),
      })),
      count: rows.length,
      viewCount: views.length,
      maxViews: MAX_VIEWS,
    },
  };
};

export const createArtifact: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const kind = String(body.kind ?? 'document');
  if (!KINDS.includes(kind)) throw new RoamError('INVALID_ARGUMENT', `kind 只能是 ${KINDS.join(' / ')}`);
  const title = String(body.title ?? '').trim();
  if (!title) throw new RoamError('INVALID_ARGUMENT', '标题不能为空');
  if (title.length > MAX_TITLE) throw new RoamError('INVALID_ARGUMENT', `标题最长 ${MAX_TITLE} 字`);
  const content = String(body.content ?? '');
  if (content.length > MAX_CONTENT) throw new RoamError('INVALID_ARGUMENT', `内容最长 ${MAX_CONTENT} 字节`);

  const artifactId = newId(artifacts.prefix);
  const at = nowIso(input);
  await input.deps.store.put({
    id: artifactId,
    tenantId: input.ctx.tenantId,
    collection: artifacts.collection,
    data: {
      artifactId,
      projectId,
      kind,
      title,
      content,
      contentHash: hashOf(content),
      taskId: body.taskId ? String(body.taskId) : null,
      createdBy: input.ctx.principalId,
      createdAt: at,
      updatedAt: at,
    },
  });
  return { status: 201, data: { artifactId, kind, title, contentHash: hashOf(content) } };
};

export const updateArtifact: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const artifactId = param(input, 'artifactId');
  await requireMember(input, projectId);

  const doc = await input.deps.store.get(input.ctx.tenantId, artifacts.collection, artifactId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `生成物 ${artifactId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.projectId) !== projectId || data.deletedAt) {
    throw new RoamError('RESOURCE_NOT_FOUND', `生成物 ${artifactId} 不属于项目 ${projectId}`);
  }

  const body = (input.body ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...data };
  if (typeof body.title === 'string') {
    const title = body.title.trim();
    if (!title) throw new RoamError('INVALID_ARGUMENT', '标题不能为空');
    next.title = title.slice(0, MAX_TITLE);
  }
  if (typeof body.content === 'string') {
    if (body.content.length > MAX_CONTENT) throw new RoamError('INVALID_ARGUMENT', `内容最长 ${MAX_CONTENT} 字节`);
    next.content = body.content;
    next.contentHash = hashOf(body.content);
  }
  next.updatedAt = nowIso(input);

  const saved = await input.deps.store.put({
    id: artifactId,
    tenantId: input.ctx.tenantId,
    collection: artifacts.collection,
    expectedVersion: doc.version,
    data: next,
  });
  return { data: { artifactId, title: String(saved.data.title ?? ''), contentHash: String(saved.data.contentHash ?? '') } };
};

/** 打开一个生成物：widget 拿内容去 sandbox，document/board 直接给正文 */
export const getArtifact: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const artifactId = param(input, 'artifactId');
  await requireMember(input, projectId);

  const doc = await input.deps.store.get(input.ctx.tenantId, artifacts.collection, artifactId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `生成物 ${artifactId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.projectId) !== projectId || data.deletedAt) {
    throw new RoamError('RESOURCE_NOT_FOUND', `生成物 ${artifactId} 不属于项目 ${projectId}`);
  }
  return {
    data: {
      artifactId,
      kind: String(data.kind ?? ''),
      title: String(data.title ?? ''),
      content: String(data.content ?? ''),
      contentHash: String(data.contentHash ?? ''),
      // 只有 widget 需要 sandbox；前端据此决定渲染方式
      sandboxed: String(data.kind ?? '') === 'widget',
      updatedAt: String(data.updatedAt ?? ''),
    },
  };
};

export const listArtifactViews: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);
  const views = await allViews(input, projectId);
  const rows = await allArtifacts(input, projectId);
  const byId = new Map(rows.map((row) => [String(row.artifactId), row]));
  return {
    data: {
      projectId,
      items: views.map((view) => {
        const artifact = byId.get(String(view.artifactId));
        return {
          viewId: String(view.viewId ?? ''),
          artifactId: String(view.artifactId ?? ''),
          order: Number(view.order ?? 0),
          title: artifact ? String(artifact.title ?? '') : '(生成物已删除)',
          kind: artifact ? String(artifact.kind ?? '') : '',
        };
      }),
      count: views.length,
      maxViews: MAX_VIEWS,
    },
  };
};

export const addArtifactView: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const artifactId = String(body.artifactId ?? '').trim();
  if (!artifactId) throw new RoamError('INVALID_ARGUMENT', 'artifactId 不能为空');

  const rows = await allArtifacts(input, projectId);
  if (!rows.some((row) => String(row.artifactId) === artifactId)) {
    throw new RoamError('RESOURCE_NOT_FOUND', `生成物 ${artifactId} 不在项目 ${projectId} 里`);
  }

  const views = await allViews(input, projectId);
  const existing = views.find((view) => String(view.artifactId) === artifactId);
  if (existing) {
    return { status: 200, data: { viewId: String(existing.viewId), artifactId, duplicated: true } };
  }
  if (views.length >= MAX_VIEWS) {
    throw new RoamError('INVALID_ARGUMENT', `一个项目最多 ${MAX_VIEWS} 个自定义视图，先取消一个`, { maxViews: MAX_VIEWS });
  }

  const viewId = newId(artifactViews.prefix);
  await input.deps.store.put({
    id: viewId,
    tenantId: input.ctx.tenantId,
    collection: artifactViews.collection,
    data: {
      viewId,
      projectId,
      artifactId,
      order: views.length,
      createdBy: input.ctx.principalId,
      createdAt: nowIso(input),
    },
  });
  return { status: 201, data: { viewId, artifactId, order: views.length } };
};

export const removeArtifactView: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const viewId = param(input, 'viewId');
  await requireMember(input, projectId);

  const doc = await input.deps.store.get(input.ctx.tenantId, artifactViews.collection, viewId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `视图 ${viewId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.projectId) !== projectId) throw new RoamError('RESOURCE_NOT_FOUND', `视图 ${viewId} 不属于项目 ${projectId}`);

  // 删视图不删生成物：视图只是"指向"
  await input.deps.store.put({
    id: viewId,
    tenantId: input.ctx.tenantId,
    collection: artifactViews.collection,
    expectedVersion: doc.version,
    data: { ...data, deletedAt: nowIso(input) },
  });
  return { data: { viewId, removed: true } };
};
