/**
 * 项目容器 + 成员与邀请 + 角色权限（WorkBuddy D1/D3/D4 的 Roam 版）。
 *
 * 为什么先做这三块：D2 配置、D7 资产、D8 动态、D10 成本归属全部挂在"项目"和"谁是成员"上，
 * 这三块不做，后面每一块都要临时造一个"项目"出来。
 *
 * 三档角色（比 WorkBuddy 的"未定义"多一步：写死并实现叠加算法）：
 *   admin  > editor  > viewer
 *   - 项目动作：admin 才能改成员/角色/审批；editor 能建任务、传产物；viewer 只读
 *   - 任务动作：任务认领者对该任务恒为 editor 级（叠加取高者），但**不能**提升项目动作权限
 *   - 不变量：项目至少留一个 admin；最后一个 admin 不能被降级或移除
 *
 * 邀请是两段式（WorkBuddy MEM-01/02 的原样）：任何成员都能发邀请链接，放人由 admin 决定。
 * 这样"社交传播"和"治理审批"分开，企业里才不会出现"谁都能拉人进来"。
 */

import { randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { notify } from './notifications.ts';
import { applyTenantDefaults } from './defaults.ts';

export const projects = { collection: 'project', prefix: 'prj' };
export const projectMembers = { collection: 'project_member', prefix: 'pmb' };
export const projectInvites = { collection: 'project_invite', prefix: 'pinv' };

export type ProjectRole = 'admin' | 'editor' | 'viewer';
const ROLES: ProjectRole[] = ['admin', 'editor', 'viewer'];
const RANK: Record<ProjectRole, number> = { admin: 3, editor: 2, viewer: 1 };
const DEFAULT_INVITE_ROLE: ProjectRole = 'editor';

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

function roleOf(value: unknown, fallback: ProjectRole): ProjectRole {
  const text = String(value ?? '').trim().toLowerCase();
  return (ROLES as string[]).includes(text) ? (text as ProjectRole) : fallback;
}

/**
 * 权限叠加算法（S4 那份"必须自己写死"的规格，这里就是它的实现）。
 * 返回 true/false，不给"大概可以"的中间态；reason 用于解释越权。
 */
export function resolveProjectPermission(input: {
  projectRole: ProjectRole | null;
  taskRole?: 'assignee' | 'collaborator' | 'reader' | null;
  action: 'project.read' | 'project.write' | 'project.admin' | 'task.write' | 'asset.write';
}): { allowed: boolean; reason: string; effective: ProjectRole | null } {
  const { projectRole, taskRole, action } = input;

  if (projectRole === null) {
    // 非成员：只有被显式授权成任务协作者时，能写"那一个任务"，读项目本身仍不行
    if (action === 'task.write' && taskRole === 'assignee') {
      return { allowed: true, reason: '非项目成员，但为该任务认领者', effective: null };
    }
    return { allowed: false, reason: '不是项目成员', effective: null };
  }

  const need: Record<typeof action, number> = {
    'project.read': 1,
    'project.write': 2,
    'project.admin': 3,
    'task.write': 2,
    'asset.write': 2,
  };
  let effective = projectRole;
  // 任务角色只能抬高"任务写"这一类，不能抬高项目动作
  if (action === 'task.write' && taskRole === 'assignee' && RANK[effective] < RANK.editor) {
    effective = 'editor';
  }
  const allowed = RANK[effective] >= need[action];
  return {
    allowed,
    reason: allowed ? `${effective} 满足 ${action}` : `${projectRole} 不满足 ${action}（需要 ${need[action]} 档）`,
    effective,
  };
}

/** 查某人在某项目的角色（active 成员才算）；离开项目后立刻失效 */
export async function projectRoleOf(input: HandlerInput, projectId: string, principalId: string): Promise<ProjectRole | null> {
  const found = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId },
  });
  const doc = found.items[0];
  if (!doc || String((doc.data as Record<string, unknown>).status) !== 'active') return null;
  return roleOf((doc.data as Record<string, unknown>).role, 'viewer');
}

async function loadProject(input: HandlerInput, projectId: string): Promise<{ data: Record<string, unknown>; version: number }> {
  const doc = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  return { data: doc.data as Record<string, unknown>, version: doc.version };
}

async function memberOf(input: HandlerInput, projectId: string, principalId: string): Promise<{ data: Record<string, unknown>; version: number } | null> {
  const found = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId },
  });
  const doc = found.items[0];
  if (!doc || String((doc.data as Record<string, unknown>).status) !== 'active') return null;
  return { data: doc.data as Record<string, unknown>, version: doc.version };
}

/** 读项目动作：先做成员判定，再按角色矩阵判 */
async function requireProject(input: HandlerInput, projectId: string, action: 'project.read' | 'project.write' | 'project.admin') {
  const project = await loadProject(input, projectId);
  const member = await memberOf(input, projectId, input.ctx.principalId);
  const decision = resolveProjectPermission({
    projectRole: member ? roleOf(member.data.role, 'viewer') : null,
    action,
  });
  if (!decision.allowed) {
    throw new RoamError(action === 'project.read' ? 'POLICY_DENIED' : 'PERMISSION_DENIED', decision.reason, {
      projectId,
      role: member ? roleOf(member.data.role, 'viewer') : null,
      action,
    });
  }
  return { project, member, decision, role: member ? roleOf(member.data.role, 'viewer') : null };
}

async function audit(input: HandlerInput, action: string, projectId: string, detail: Record<string, unknown>): Promise<void> {
  // 复用任务审计链：项目动作也要能被追责，但不要为它另造一条链
  await input.deps.store.put({
    id: newId('aud'),
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: {
      projectId,
      action,
      actor: input.ctx.principalId,
      deviceId: input.ctx.deviceId ?? null,
      detail,
      at: nowIso(input),
    },
  });
}

async function listMembers(input: HandlerInput, projectId: string): Promise<Array<Record<string, unknown>>> {
  const result = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 500,
    filter: { projectId },
  });
  return result.items.map((doc) => doc.data as Record<string, unknown>);
}

/** 建项目：创建者自动成为 admin（没有这一步，项目一建就没人能管） */
export const createProject: Handler = async (input) => {
  const body = (input.body ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? '').trim();
  if (name.length === 0) throw new RoamError('INVALID_ARGUMENT', 'name 必填');
  if (name.length > 120) throw new RoamError('INVALID_ARGUMENT', 'name 最长 120 字');

  const at = nowIso(input);
  const projectId = newId(projects.prefix);
  const project = await input.deps.store.put({
    id: projectId,
    tenantId: input.ctx.tenantId,
    collection: projects.collection,
    data: (await applyTenantDefaults(input, {
      projectId,
      name,
      // D2 的配置文档先留字段，注入能力在插件侧（见 docs/requirements-integration.md 5.1）
      instruction: typeof body.instruction === 'string' ? body.instruction.slice(0, 8000) : '',
      // 空间可以不选（null）；选了就是项目归属，列表按它聚合
      spaceId: typeof body.spaceId === 'string' && body.spaceId.trim().length > 0 ? body.spaceId.trim() : null,
      mountedSkills: Array.isArray(body.mountedSkills) ? body.mountedSkills.map(String).slice(0, 50) : [],
      mountedConnectors: Array.isArray(body.mountedConnectors) ? body.mountedConnectors.map(String).slice(0, 50) : [],
      visibility: body.visibility === 'external' ? 'external' : 'org',
      status: 'ACTIVE',
      assetQuotaBytes: Number(body.assetQuotaBytes) > 0 ? Math.floor(Number(body.assetQuotaBytes)) : 5 * 1024 * 1024 * 1024,
      createdBy: input.ctx.principalId,
      createdAt: at,
      updatedAt: at,
    })).project,
    // 默认值是"复制"不是"继承"：改租户默认不影响已有项目
  });

  const ownerMemberId = newId(projectMembers.prefix);
  await input.deps.store.put({
    id: ownerMemberId,
    tenantId: input.ctx.tenantId,
    collection: projectMembers.collection,
    data: {
      memberId: ownerMemberId,
      projectId,
      principalId: input.ctx.principalId,
      role: 'admin',
      status: 'active',
      joinedAt: at,
      invitedBy: null,
    },
  });
  await audit(input, 'project.created', projectId, { name });
  return { status: 201, data: { ...(project.data as Record<string, unknown>), role: 'admin', version: project.version } };
};

/** 我参与的项目（只列 active；archive 的不在列表里，但能按 id 读） */
export const listProjects: Handler = async (input) => {
  const mine = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 500,
    filter: { principalId: input.ctx.principalId, status: 'active' },
  });
  const items: Array<Record<string, unknown>> = [];
  for (const doc of mine.items) {
    const projectId = String((doc.data as Record<string, unknown>).projectId);
    const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
    if (!project) continue;
    if (String((project.data as Record<string, unknown>).status) === 'ARCHIVED') continue;
    const members = await listMembers(input, projectId);
    items.push({
      ...(project.data as Record<string, unknown>),
      role: (doc.data as Record<string, unknown>).role,
      memberCount: members.filter((m) => String(m.status) === 'active').length,
      version: project.version,
    });
  }
  items.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')));
  return { data: { items, total: items.length } };
};

export const getProject: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const { project, role } = await requireProject(input, projectId, 'project.read');
  const members = await listMembers(input, projectId);
  return {
    data: {
      ...(project.data as Record<string, unknown>),
      myRole: role,
      members: members.filter((m) => String(m.status) === 'active'),
      version: project.version,
    },
  };
};

export const listProjectMembers: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireProject(input, projectId, 'project.read');
  const members = await listMembers(input, projectId);
  return { data: { items: members, total: members.length } };
};

/**
 * 发邀请：任何成员都能发（MEM-01），但只是"申请入口"，放人还要 admin 批（MEM-02）。
 * token 就是邀请链接里的那一段，一次性、可撤销。
 */
export const createProjectInvite: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireProject(input, projectId, 'project.read');
  const body = (input.body ?? {}) as Record<string, unknown>;
  const inviteId = newId(projectInvites.prefix);
  const token = randomUUID().replaceAll('-', '');
  const at = nowIso(input);
  const doc = await input.deps.store.put({
    id: inviteId,
    tenantId: input.ctx.tenantId,
    collection: projectInvites.collection,
    data: {
      inviteId,
      projectId,
      token,
      role: roleOf(body.role, DEFAULT_INVITE_ROLE),
      note: typeof body.note === 'string' ? body.note.slice(0, 200) : null,
      status: 'open',
      applicantId: null,
      applicantNote: null,
      createdBy: input.ctx.principalId,
      createdAt: at,
      decidedBy: null,
      decidedAt: null,
    },
  });
  await audit(input, 'project.invite.created', projectId, { inviteId, role: roleOf(body.role, DEFAULT_INVITE_ROLE) });
  return { status: 201, data: { ...(doc.data as Record<string, unknown>), version: doc.version } };
};

/** 申请人提交（记录是谁、为什么想进来），此时还没进项目 */
export const applyProjectInvite: Handler = async (input) => {
  const inviteId = param(input, 'inviteId');
  const doc = await input.deps.store.get(input.ctx.tenantId, projectInvites.collection, inviteId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `邀请 ${inviteId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  if (String(data.status) !== 'open') {
    throw new RoamError('STATE_CONFLICT', `邀请状态为 ${String(data.status)}，不能再申请`, { status: data.status });
  }
  // 已经有人申请过：同一个人重复申请按幂等处理，换个人来要拒——
  // 否则同一条邀请谁都能覆盖申请，最后批准的是谁就说不清。
  if (data.applicantId && String(data.applicantId) !== input.ctx.principalId) {
    throw new RoamError('STATE_CONFLICT', '这条邀请已被他人申请，请让管理员处理或重新发起邀请', { applicantId: data.applicantId });
  }
  const body = (input.body ?? {}) as Record<string, unknown>;
  const updated = await input.deps.store.put({
    id: inviteId,
    tenantId: input.ctx.tenantId,
    collection: projectInvites.collection,
    expectedVersion: doc.version,
    data: {
      ...data,
      applicantId: input.ctx.principalId,
      applicantNote: typeof body.note === 'string' ? body.note.slice(0, 200) : null,
      appliedAt: nowIso(input),
    },
  });
  await audit(input, 'project.invite.applied', String(data.projectId), { inviteId, applicant: input.ctx.principalId });
  await writeActivity(input, String(data.projectId), 'invite.applied', { inviteId, applicant: input.ctx.principalId, role: data.role });
  await notifyProjectAdmins(input, String(data.projectId), `有人申请加入项目（申请人：${input.ctx.principalId}）`, 'invite.applied');
  return { data: { ...(updated.data as Record<string, unknown>), version: updated.version } };
};


/**
 * 用邀请令牌申请加入。
 *
 * 被邀请人手里只有链接里的那一段 token，拿不到 inviteId——所以按 token 反查。
 * 令牌一次性：申请过的邀请状态不再是 open，重复用同一条令牌会被拒。
 */
export const applyProjectInviteByToken: Handler = async (input) => {
  const body = (input.body ?? {}) as Record<string, unknown>;
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (token.length < 8) throw new RoamError('INVALID_ARGUMENT', '缺少邀请令牌', { field: 'token' });
  const found = await input.deps.store.list(input.ctx.tenantId, projectInvites.collection, {
    limit: 50,
    filter: { token },
  });
  const doc = found.items[0];
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', '邀请令牌无效或已失效', { field: 'token' });
  const inviteId = doc.id;
  const data = doc.data as Record<string, unknown>;
  if (String(data.status) !== 'open') {
    throw new RoamError('STATE_CONFLICT', `邀请状态为 ${String(data.status)}，不能再申请`, { status: data.status });
  }
  // 已有人申请：同一个人重复申请按幂等处理，换个人来要拒
  if (data.applicantId && String(data.applicantId) !== input.ctx.principalId) {
    throw new RoamError('STATE_CONFLICT', '这条邀请已被他人申请，请让管理员处理或重新发起邀请', { applicantId: data.applicantId });
  }
  const updated = await input.deps.store.put({
    id: inviteId,
    tenantId: input.ctx.tenantId,
    collection: projectInvites.collection,
    expectedVersion: doc.version,
    data: {
      ...data,
      applicantId: input.ctx.principalId,
      applicantNote: typeof body.note === 'string' ? body.note.slice(0, 200) : null,
      appliedAt: nowIso(input),
    },
  });
  await audit(input, 'project.invite.applied', String(data.projectId), { inviteId, applicant: input.ctx.principalId, via: 'token' });
  await writeActivity(input, String(data.projectId), 'invite.applied', { inviteId, applicant: input.ctx.principalId, role: data.role, via: 'token' });
  await notifyProjectAdmins(input, String(data.projectId), `有人用邀请链接申请加入（申请人：${input.ctx.principalId}）`, 'invite.applied');
  return { data: { ...(updated.data as Record<string, unknown>), version: updated.version } };
};


/** 有人申请加入时通知这个项目的 admin：审批人靠它知道「有人等着我批」，不用守着页面刷 */
async function notifyProjectAdmins(input: HandlerInput, projectId: string, title: string, kind: 'invite.applied'): Promise<void> {
  const members = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, { limit: 200, filter: { projectId } });
  for (const doc of members.items) {
    const data = doc.data as Record<string, unknown>;
    if (String(data.role) !== 'admin' || String(data.status ?? 'active') !== 'active') continue;
    if (String(data.principalId) === input.ctx.principalId) continue;
    await notify(input, { principalId: String(data.principalId), kind, title, projectId });
  }
}
/** 申请/批准这类事要进项目动态：审批人靠它知道"有人等着我批" */
async function writeActivity(input: HandlerInput, projectId: string, action: string, detail: Record<string, unknown>): Promise<void> {
  await input.deps.store.put({
    id: newId('act'),
    tenantId: input.ctx.tenantId,
    collection: 'project_activity',
    data: {
      projectId,
      taskId: null,
      action,
      actor: input.ctx.principalId,
      detail,
      at: nowIso(input),
    },
  });
}


/**
 * 某个项目的邀请与申请。
 *
 * 之前只有 create/apply/decide，没有任何"列出来"的口子——于是审批人必须
 * 在自己刚点过"生成邀请链接"的那一次会话里才能批，一刷新就再也找不到入口了。
 */
export const listProjectInvites: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireProject(input, projectId, 'project.admin');
  const result = await input.deps.store.list(input.ctx.tenantId, projectInvites.collection, {
    limit: 100,
    filter: { projectId },
  });
  const items = result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .map((data) => ({
      inviteId: String(data.inviteId ?? ''),
      role: String(data.role ?? 'editor'),
      status: String(data.status ?? 'open'),
      applicantId: data.applicantId ?? null,
      appliedAt: data.appliedAt ?? null,
      createdAt: data.createdAt ?? null,
      // 令牌不外泄：列表只给"有没有人申请"，不给凭据
      token: null,
    }))
    .sort((a, b) => (String(b.appliedAt ?? b.createdAt) < String(a.appliedAt ?? a.createdAt) ? -1 : 1));
  const pending = items.filter((item) => item.status === 'open' && item.applicantId).length;
  return { data: { items, pending, total: items.length } };
};


/** 项目空间：给项目分层用（空间 → 项目）。之前项目是平铺的，多了以后找不着。 */
export const projectSpaces = { collection: 'project_space', prefix: 'spc' };

export const createProjectSpace: Handler = async (input) => {
  const body = (input.body ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? '').trim();
  if (name.length === 0) throw new RoamError('INVALID_ARGUMENT', 'name 必填');
  if (name.length > 120) throw new RoamError('INVALID_ARGUMENT', 'name 最长 120 字');
  const spaceId = newId(projectSpaces.prefix);
  const doc = await input.deps.store.put({
    id: spaceId,
    tenantId: input.ctx.tenantId,
    collection: projectSpaces.collection,
    data: {
      spaceId,
      name,
      description: typeof body.description === 'string' ? body.description.slice(0, 500) : '',
      createdBy: input.ctx.principalId,
      createdAt: nowIso(input),
    },
  });
  return { status: 201, data: { ...(doc.data as Record<string, unknown>), version: doc.version } };
};

export const listProjectSpaces: Handler = async (input) => {
  const result = await input.deps.store.list(input.ctx.tenantId, projectSpaces.collection, { limit: 200 });
  const projectDocs = await input.deps.store.list(input.ctx.tenantId, projects.collection, { limit: 500 });
  const countBySpace = new Map<string, number>();
  for (const doc of projectDocs.items) {
    const spaceId = String((doc.data as Record<string, unknown>).spaceId ?? '');
    if (spaceId) countBySpace.set(spaceId, (countBySpace.get(spaceId) ?? 0) + 1);
  }
  const items = result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .map((data) => ({
      spaceId: String(data.spaceId ?? ''),
      name: String(data.name ?? ''),
      description: String(data.description ?? ''),
      projectCount: countBySpace.get(String(data.spaceId ?? '')) ?? 0,
      createdAt: data.createdAt ?? null,
    }))
    .sort((a, b) => (String(a.name) < String(b.name) ? -1 : 1));
  return { data: { items, total: items.length } };
};

/**
 * 直接加人。
 *
 * 邀请链接是"对方先申请"的路子；很多场景下 admin 就是知道该加谁
 * （同组同事、自己的另一个账号），不该逼着走一遍链接。
 */
export const addProjectMemberDirect: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireProject(input, projectId, 'project.admin');
  const body = (input.body ?? {}) as Record<string, unknown>;
  const principalId = String(body.principalId ?? '').trim();
  if (principalId.length === 0) throw new RoamError('INVALID_ARGUMENT', 'principalId 必填');
  const role = roleOf(body.role, DEFAULT_INVITE_ROLE);

  const existing = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId },
  });
  const at = nowIso(input);
  if (existing.items[0]) {
    // 已在组里：改角色而不是报错（否则"加人"按钮对已有成员就是坏的）
    const doc = existing.items[0];
    const updated = await input.deps.store.put({
      id: doc.id,
      tenantId: input.ctx.tenantId,
      collection: projectMembers.collection,
      expectedVersion: doc.version,
      data: { ...(doc.data as Record<string, unknown>), role, status: 'active' },
    });
    return { data: { ...(updated.data as Record<string, unknown>), version: updated.version, updated: true } };
  }

  const memberId = newId(projectMembers.prefix);
  const doc = await input.deps.store.put({
    id: memberId,
    tenantId: input.ctx.tenantId,
    collection: projectMembers.collection,
    data: { memberId, projectId, principalId, role, status: 'active', joinedAt: at, addedBy: input.ctx.principalId },
  });
  await writeActivity(input, projectId, 'member.added', { principalId, role, by: input.ctx.principalId });
  await notify(input, { principalId, kind: 'member.added', title: `你已被加入项目，角色：${role}`, projectId });
  return { status: 201, data: { ...(doc.data as Record<string, unknown>), version: doc.version, updated: false } };
};

const CROSS_DECIDE_ROLE: ProjectRole = 'admin';

/** 审批：只有 admin；批准时按邀请里写的角色入组，已入组的重复批准按幂等处理 */
export const decideProjectInvite: Handler = async (input) => {
  const inviteId = param(input, 'inviteId');
  const doc = await input.deps.store.get(input.ctx.tenantId, projectInvites.collection, inviteId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `邀请 ${inviteId} 不存在`);
  const data = doc.data as Record<string, unknown>;
  const projectId = String(data.projectId);

  await requireProject(input, projectId, 'project.admin');

  if (String(data.status) !== 'open') {
    throw new RoamError('STATE_CONFLICT', `邀请已处理（${String(data.status)}）`, { status: data.status });
  }
  const applicantId = String(data.applicantId ?? '');
  if (applicantId.length === 0) {
    throw new RoamError('STATE_CONFLICT', '还没有人申请，不能审批');
  }

  const body = (input.body ?? {}) as Record<string, unknown>;
  const decision = String(body.decision ?? '').trim();
  if (decision !== 'approve' && decision !== 'reject') {
    throw new RoamError('INVALID_ARGUMENT', "decision 只能是 approve 或 reject");
  }
  const at = nowIso(input);

  if (decision === 'approve') {
    const existing = await memberOf(input, projectId, applicantId);
    if (existing) {
      // 已经是成员：把角色抬到不降级的那个（幂等且不夺权）
      const current = roleOf(existing.data.role, 'viewer');
      const wanted = roleOf(body.role ?? data.role, DEFAULT_INVITE_ROLE);
      const next = RANK[wanted] > RANK[current] ? wanted : current;
      if (next !== current) {
        await input.deps.store.put({
          id: String(existing.data.memberId),
          tenantId: input.ctx.tenantId,
          collection: projectMembers.collection,
          expectedVersion: existing.version,
          data: { ...existing.data, role: next },
        });
      }
    } else {
      const memberId = newId(projectMembers.prefix);
      await input.deps.store.put({
        id: memberId,
        tenantId: input.ctx.tenantId,
        collection: projectMembers.collection,
        data: {
          memberId,
          projectId,
          principalId: applicantId,
          role: roleOf(body.role ?? data.role, DEFAULT_INVITE_ROLE),
          status: 'active',
          joinedAt: at,
          invitedBy: String(data.createdBy ?? ''),
        },
      });
    }
  }

  const updated = await input.deps.store.put({
    id: inviteId,
    tenantId: input.ctx.tenantId,
    collection: projectInvites.collection,
    expectedVersion: doc.version,
    data: {
      ...data,
      status: decision === 'approve' ? 'approved' : 'rejected',
      decidedBy: input.ctx.principalId,
      decidedAt: at,
    },
  });
  await audit(input, decision === 'approve' ? 'project.invite.approved' : 'project.invite.rejected', projectId, {
    inviteId,
    applicant: applicantId,
    role: roleOf(body.role ?? data.role, DEFAULT_INVITE_ROLE),
  });
  return { data: { ...(updated.data as Record<string, unknown>), version: updated.version } };
};

/** 改角色：admin 专属；最后一名 admin 不能被降级 */
export const changeMemberRole: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const principalId = param(input, 'principalId');
  const { role: myRole } = await requireProject(input, projectId, 'project.admin');
  if (myRole !== CROSS_DECIDE_ROLE) throw new RoamError('PERMISSION_DENIED', '只有 admin 能改角色');

  const target = await memberOf(input, projectId, principalId);
  if (!target) throw new RoamError('RESOURCE_NOT_FOUND', `${principalId} 不是该项目成员`);
  const body = (input.body ?? {}) as Record<string, unknown>;
  const next = roleOf(body.role, roleOf(target.data.role, 'viewer'));

  if (roleOf(target.data.role, 'viewer') === 'admin' && next !== 'admin') {
    const members = await listMembers(input, projectId);
    const admins = members.filter((m) => String(m.status) === 'active' && roleOf(m.role, 'viewer') === 'admin');
    if (admins.length <= 1) {
      throw new RoamError('STATE_CONFLICT', '项目至少要留一名 admin：这是最后一名，不能降级', {
        projectId,
        admins: admins.map((m) => m.principalId),
      });
    }
  }

  const doc = await input.deps.store.put({
    id: String(target.data.memberId),
    tenantId: input.ctx.tenantId,
    collection: projectMembers.collection,
    expectedVersion: target.version,
    data: { ...target.data, role: next },
  });
  await audit(input, 'project.member.role_changed', projectId, { principalId, from: target.data.role, to: next });
  return { data: { ...(doc.data as Record<string, unknown>), version: doc.version } };
};

/** 移除成员：admin 专属；不能移除最后一名 admin，也不能把自己移出去（避免把自己锁在外面） */
export const removeMember: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const principalId = param(input, 'principalId');
  await requireProject(input, projectId, 'project.admin');

  if (principalId === input.ctx.principalId) {
    throw new RoamError('STATE_CONFLICT', '不能把自己移出项目；请先转让 admin');
  }
  const target = await memberOf(input, projectId, principalId);
  if (!target) throw new RoamError('RESOURCE_NOT_FOUND', `${principalId} 不是该项目成员`);

  if (roleOf(target.data.role, 'viewer') === 'admin') {
    const members = await listMembers(input, projectId);
    const admins = members.filter((m) => String(m.status) === 'active' && roleOf(m.role, 'viewer') === 'admin');
    if (admins.length <= 1) {
      throw new RoamError('STATE_CONFLICT', '这是最后一名 admin，不能移除');
    }
  }

  const doc = await input.deps.store.put({
    id: String(target.data.memberId),
    tenantId: input.ctx.tenantId,
    collection: projectMembers.collection,
    expectedVersion: target.version,
    data: { ...target.data, status: 'removed', removedAt: nowIso(input), removedBy: input.ctx.principalId },
  });
  await audit(input, 'project.member.removed', projectId, { principalId });
  return { data: { ...(doc.data as Record<string, unknown>), version: doc.version } };
};

/** 项目动态（D8 的第一块）：先给"谁动了什么"，成员动态流再往上叠 */
export const listProjectActivity: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireProject(input, projectId, 'project.read');
  const limit = Math.min(Math.max(Number(input.query.limit ?? 100) || 100, 1), 500);
  const result = await input.deps.store.list(input.ctx.tenantId, 'project_activity', {
    limit: 1000,
    filter: { projectId },
  });
  const items = result.items
    .map((doc) => doc.data as Record<string, unknown>)
    .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
    .slice(-limit);
  return { data: { items, total: items.length } };
};
