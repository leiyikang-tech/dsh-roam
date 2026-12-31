/**
 * 项目配置（D2 的"文档"那半）。
 *
 * 项目指令不是一句备注——它是"这个项目的任务都该遵守什么"的唯一出处。
 * 所以它需要：能读、能改、改的时候不能互相覆盖（If-Match），
 * 以及能被导出成 DSH 侧的 preset 包（另一半在 preset-package.ts）。
 *
 * 为什么导出而不是"直接注入"：DSH 插件可用的钩子只有 `tools/pre-execute`
 * （工具调用前拦截），没有"系统提示注入"的口子。所以插件能写 preset 文件，
 * 但 Host 是否热加载无法从插件侧确认。导出 + 明确说明，比做一个"看起来生效了"的假注入负责。
 */

import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');

const RANK: Record<string, number> = { admin: 3, editor: 2, viewer: 1 };

async function requireAdmin(input: HandlerInput, projectId: string): Promise<{ data: Record<string, unknown>; version: number }> {
  const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!project) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId: input.ctx.principalId },
  });
  const doc = member.items[0];
  const role = doc && String((doc.data as Record<string, unknown>).status) === 'active' ? String((doc.data as Record<string, unknown>).role ?? '') : '';
  if ((RANK[role] ?? 0) < 3) {
    throw new RoamError('PERMISSION_DENIED', '只有项目 admin 能改项目配置', { projectId, role: role || null });
  }
  return { data: project.data as Record<string, unknown>, version: project.version };
}

export const getProjectConfig: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!project) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId: input.ctx.principalId },
  });
  const isMember = Boolean(member.items[0]) && String((member.items[0].data as Record<string, unknown>).status) === 'active';
  if (!isMember) throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员`, { projectId });

  const data = project.data as Record<string, unknown>;
  return {
    data: {
      projectId,
      name: String(data.name ?? ''),
      instruction: String(data.instruction ?? ''),
      mountedSkills: Array.isArray(data.mountedSkills) ? data.mountedSkills : [],
      assetQuotaBytes: Number(data.assetQuotaBytes ?? 0),
      updatedAt: String(data.updatedAt ?? data.createdAt ?? ''),
      // 版本号给调用方做 If-Match：两个人同时改配置，后到的必须知道自己在覆盖什么
      version: project.version,
    },
  };
};

export const updateProjectConfig: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const project = await requireAdmin(input, projectId);

  const rawHeaders = (input.req as unknown as { headers?: Record<string, unknown> }).headers ?? {};
  const ifMatch = String(rawHeaders['if-match'] ?? '').trim();
  if (!ifMatch) {
    throw new RoamError('INVALID_ARGUMENT', '改项目配置必须带 If-Match（值为 GET 返回的 version）', { projectId });
  }
  const expected = Number(ifMatch.replace(/"/g, ''));
  if (!Number.isInteger(expected)) throw new RoamError('INVALID_ARGUMENT', 'If-Match 必须是整数版本号');
  if (expected !== project.version) {
    throw new RoamError('VERSION_CONFLICT', `配置已被别人改过（当前版本 ${project.version}，你基于 ${expected}）`, {
      currentVersion: project.version,
      expectedVersion: expected,
    });
  }

  const body = (input.body ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...project.data, updatedAt: nowIso(input) };
  if (typeof body.instruction === 'string') {
    if (body.instruction.length > 8000) throw new RoamError('INVALID_ARGUMENT', 'instruction 最长 8000 字');
    next.instruction = body.instruction;
  }
  if (body.mountedSkills !== undefined) {
    if (!Array.isArray(body.mountedSkills)) throw new RoamError('INVALID_ARGUMENT', 'mountedSkills 必须是字符串数组');
    next.mountedSkills = body.mountedSkills.map(String).slice(0, 50);
  }
  if (body.assetQuotaBytes !== undefined) {
    const quota = Number(body.assetQuotaBytes);
    if (!Number.isInteger(quota) || quota < 0) throw new RoamError('INVALID_ARGUMENT', 'assetQuotaBytes 必须是非负整数');
    next.assetQuotaBytes = quota;
  }

  const doc = await input.deps.store.put({
    id: projectId,
    tenantId: input.ctx.tenantId,
    collection: projects.collection,
    expectedVersion: project.version,
    data: next,
  });

  await input.deps.store.put({
    id: `aud_${Math.random().toString(36).slice(2, 12)}`,
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: { projectId, action: 'project.config_updated', actor: input.ctx.principalId, detail: { fields: Object.keys(body) }, at: nowIso(input) },
  });

  return {
    data: {
      projectId,
      instruction: String(doc.data.instruction ?? ''),
      mountedSkills: doc.data.mountedSkills ?? [],
      assetQuotaBytes: Number(doc.data.assetQuotaBytes ?? 0),
      version: doc.version,
    },
  };
};

/** 供 preset 包导出使用：把项目配置翻译成 DSH 侧能读的形状 */
export function configForPreset(project: Record<string, unknown>): {
  instruction: string;
  skills: string[];
  title: string;
  slug: string;
} {
  const name = String(project.name ?? 'project');
  // slug 只留 ASCII：preset 目录名要走路径，中文在 Windows 上虽可用，但换到别的系统容易出问题
  const ascii = name.replace(/[^\x20-\x7e]/g, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return {
    instruction: String(project.instruction ?? ''),
    skills: Array.isArray(project.mountedSkills) ? project.mountedSkills.map(String) : [],
    title: name,
    slug: (ascii || 'project').toLowerCase().slice(0, 40),
  };
}

