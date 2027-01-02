/**
 * 机器（machines）：项目可以勾选多台机器，线程只在勾选的机器上启动。
 *
 * 对应 pi-roam-projects 的 Machines。三条照抄它的结论：
 *   1. 项目**自己的机器**永远在列表里且至少一个勾选——没有"零台机器"的项目；
 *   2. 在没勾的机器上启线程会被拒绝（含"把已有线程移过去"）；
 *   3. 编排者要知道每台机器上有多少未完成线程，以便"用最闲的"。
 *
 * 这是护栏不是锁：真正危险的操作是"agent 自己决定去哪台机器跑"，
 * 所以拒绝发生在**写入口**，而不是靠提示词劝。
 */

import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';

export const projectMachines = { collection: 'project_machine', prefix: 'pmc' };

/** 项目自己的工作机：没有显式配置时就是它 */
export const DEFAULT_MACHINE = 'local';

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

async function rowsOf(input: HandlerInput, projectId: string): Promise<Array<Record<string, unknown>>> {
  const listed = await input.deps.store.list(input.ctx.tenantId, projectMachines.collection, { limit: 200 });
  return listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId) === projectId && !row.deletedAt)
    .sort((left, right) => String(left.machineId).localeCompare(String(right.machineId)));
}

/**
 * 带文档 id 的行。
 *
 * 为什么需要：登记时文档 id 是随机生成的（`pmc_xxx`），而 machineId 只是 data 里的字段。
 * 更新时如果拿 machineId 去 put，就会**新建一条**而不是改原来那条——
 * 表现是页面上同一台机器出现两次（一次勾着、一次没勾）。这是看截图时发现的真 bug。
 */
async function rowsWithIdsOf(
  input: HandlerInput,
  projectId: string,
): Promise<Array<{ id: string; row: Record<string, unknown> }>> {
  const listed = await input.deps.store.list(input.ctx.tenantId, projectMachines.collection, { limit: 200 });
  return listed.items
    .filter((doc) => String((doc.data as Record<string, unknown>).projectId) === projectId && !(doc.data as Record<string, unknown>).deletedAt)
    .map((doc) => ({ id: doc.id, row: doc.data as Record<string, unknown> }))
    .sort((left, right) => String(left.row.machineId).localeCompare(String(right.row.machineId)));
}

/** 每个机器上还有多少没做完的线程（现算，不存计数器） */
async function openThreadsByMachine(input: HandlerInput): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const listed = await input.deps.store.list(input.ctx.tenantId, 'task', { limit: 2000 });
  for (const doc of listed.items) {
    const row = doc.data as Record<string, unknown>;
    if (!row.machineId) continue;
    if (row.resolvedAt) continue;
    const state = String(row.state ?? '');
    if (state === 'COMPLETED' || state === 'CANCELLED') continue;
    const machineId = String(row.machineId);
    counts.set(machineId, (counts.get(machineId) ?? 0) + 1);
  }
  return counts;
}

export const listProjectMachines: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);

  const rows = await rowsOf(input, projectId);
  const counts = await openThreadsByMachine(input);
  const items = rows.map((row) => ({
    machineId: String(row.machineId),
    folder: String(row.folder ?? ''),
    ticked: Boolean(row.ticked),
    openThreads: counts.get(String(row.machineId)) ?? 0,
  }));
  return {
    data: {
      projectId,
      items,
      tickedCount: items.filter((item) => item.ticked).length,
      // 给编排者的建议：最闲的那台
      leastBusy: items.filter((item) => item.ticked).sort((left, right) => left.openThreads - right.openThreads)[0]?.machineId ?? null,
    },
  };
};

export const addProjectMachine: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const machineId = String(body.machineId ?? '').trim();
  if (!machineId) throw new RoamError('INVALID_ARGUMENT', 'machineId 不能为空');
  if (machineId.length > 80) throw new RoamError('INVALID_ARGUMENT', 'machineId 最长 80 字');

  const rows = await rowsOf(input, projectId);
  const existing = rows.find((row) => String(row.machineId) === machineId);
  if (existing) {
    return { status: 200, data: { machineId, ticked: Boolean(existing.ticked), duplicated: true } };
  }

  // 第一台机器默认勾选：不能让项目处在"一台可用的都没有"的状态
  const ticked = body.ticked === undefined ? rows.length === 0 : body.ticked === true;
  await input.deps.store.put({
    id: newId(projectMachines.prefix),
    tenantId: input.ctx.tenantId,
    collection: projectMachines.collection,
    data: {
      projectId,
      machineId,
      folder: typeof body.folder === 'string' ? body.folder.slice(0, 300) : '',
      ticked,
      addedBy: input.ctx.principalId,
      at: nowIso(input),
    },
  });
  return { status: 201, data: { machineId, ticked } };
};

export const updateProjectMachine: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const machineId = param(input, 'machineId');
  await requireMember(input, projectId);

  const rows = await rowsWithIdsOf(input, projectId);
  const target = rows.find((item) => String(item.row.machineId) === machineId);
  if (!target) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 里没有机器 ${machineId}`);
  const row = target.row;

  const body = (input.body ?? {}) as Record<string, unknown>;
  const nextTicked = typeof body.ticked === 'boolean' ? body.ticked : Boolean(row.ticked);

  // 至少要留一台：取消最后一台就等于让项目没法再启线程
  if (Boolean(row.ticked) && !nextTicked) {
    const remaining = rows.filter((item) => String(item.row.machineId) !== machineId && Boolean(item.row.ticked));
    if (remaining.length === 0) {
      throw new RoamError('INVALID_ARGUMENT', '至少要留一台勾选的机器，否则线程没地方跑', { projectId });
    }
  }

  await input.deps.store.put({
    // 用文档自己的 id：拿 machineId 去 put 会新建一条，页面就会出现两台同名机器
    id: target.id,
    tenantId: input.ctx.tenantId,
    collection: projectMachines.collection,
    data: {
      ...row,
      ticked: nextTicked,
      folder: typeof body.folder === 'string' ? body.folder.slice(0, 300) : row.folder,
      updatedAt: nowIso(input),
    },
  });
  return { data: { machineId, ticked: nextTicked } };
};

/**
 * 启动前校验：这台机器在这项目里勾了吗。
 *
 * 被 createTask 与"移动线程"共用。没配置任何机器时，只认默认机器——
 * 不能让"没配"变成"哪台都能跑"。
 */
export async function assertMachineAllowed(input: HandlerInput, projectId: string, machineId: string): Promise<void> {
  const rows = await rowsOf(input, projectId);
  const allowed = rows.length === 0 ? [DEFAULT_MACHINE] : rows.filter((row) => Boolean(row.ticked)).map((row) => String(row.machineId));
  if (!allowed.includes(machineId)) {
    throw new RoamError('POLICY_DENIED', `机器 ${machineId} 没有在这个项目里勾选（可用：${allowed.join(' / ') || '无'}）`, {
      projectId,
      machineId,
      allowed,
    });
  }
}
