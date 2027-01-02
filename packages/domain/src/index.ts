/**
 * 领域处理器：把 85 项 REST 操作映射到文档存储 + 状态机 + 幂等/租户/审计。
 * 约定：id 由服务端生成；data 里不保存 tenantId/id/version（存于文档行）；
 *       状态迁移一律经 packages/state-machines 的 apply()，非法迁移抛 STATE_CONFLICT。
 */
import { noteThread, threadView } from './thread.ts';
import { addProjectMachine, assertMachineAllowed, listProjectMachines, updateProjectMachine } from './machines.ts';
import { assertModelAllowed, getProjectThreadModel, setProjectThreadModel } from './thread-model.ts';
import { linkPullRequest, listPullRequests, pollPullRequest, unlinkPullRequest } from './pull-requests.ts';
import { getTenantDefaults, setTenantDefaults } from './defaults.ts';
import {
  addArtifactView,
  createArtifact,
  getArtifact,
  listArtifactViews,
  listArtifacts,
  removeArtifactView,
  updateArtifact,
} from './artifacts.ts';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, rm } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import { MACHINES, apply as applyTransition, type Machine } from '../../state-machines/src/index.ts';
import { decide as decideApproval, evaluate as evaluateApproval } from '../../approval/src/index.ts';
import { advance as advanceWorkflow, type WorkflowDoc } from './durable.ts';
import { projectRoleOf } from './project.ts';
import { listNotifications, readAllNotifications, readNotification } from './notifications.ts';
import { createPushChannel, listPushChannels, listPushDeliveries, testPushChannel } from './push.ts';
import { hideShareComment, shareComments } from './share-comments.ts';
import {
  addAssetVersion,
  createAsset,
  deleteAsset,
  getAsset,
  getProjectUsage,
  listAssets,
} from './assets.ts';
import { getProjectConfig, updateProjectConfig } from './project-config.ts';
import {
  addProjectMemory,
  addProjectPin,
  deleteProjectMemory,
  editProjectMemory,
  getProjectContext,
  listProjectMemory,
  listProjectPins,
  removeProjectPin,
} from './context.ts';
import { exportPresetPackage } from './preset-package.ts';
import {
  createShareLink,
  exportHandoffPackage,
  revokeShareLink,
} from './handoff.ts';
import {
  exportUsage,
  getUsageSummary,
  listProjectBudgetBlocks,
  getProjectTokenUsage,
  getProjectUsageTrend,
  recordUsage,
  setUsageQuota, assertBudgetAllows } from './usage.ts';
import {
  getFeedUnread,
  listFeed,
  markFeedRead,
} from './feed.ts';
import {
  createPlanItem,
  deletePlanItem,
  listProjectPlanItems,
  listTaskPlanItems,
  updatePlanItem,
  updatePlanItemStatus,
} from './plan.ts';
import {
  applyProjectInvite,
  applyProjectInviteByToken,
  changeMemberRole,
  createProject,
  createProjectSpace,
  listProjectSpaces,
  addProjectMemberDirect,
  createProjectInvite,
  listProjectInvites,
  decideProjectInvite,
  getProject,
  listProjectActivity,
  listProjectMembers,
  listProjects,
  removeMember,
} from './project.ts';
import {
  appendTaskEvents,
  downloadTaskArtifact,
  listTaskArtifacts,
  listTaskEvents,
  putTaskCheckpoint,
  uploadTaskArtifact,
} from './continuity.ts';
import {
  evaluatePolicy,
  gradeDeviceRisk,
  hmacAttestationVerifier,
  noopAttestationVerifier,
  type AttestationVerdict,
} from '../../security/src/index.ts';
import type { Document } from '../../store/src/index.ts';
import type { Handler, HandlerInput, Route } from '../../api-runtime/src/index.ts';

const nowIso = (deps: HandlerInput['deps']): string => deps.clock.now().toISOString();
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

const MANAGED_KEYS = new Set(['id', 'version', 'tenantId', 'createdAt', 'updatedAt', 'tenant_id']);

function cleanBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RoamError('INVALID_ARGUMENT', '请求体必须是 JSON 对象');
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (MANAGED_KEYS.has(key) || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RoamError('INVALID_ARGUMENT', `${field} 必填且必须是非空字符串`);
  }
  return value.trim();
}

function param(input: HandlerInput, name: string): string {
  const value = input.params[name];
  if (!value) throw new RoamError('INVALID_ARGUMENT', `缺少路径参数 ${name}`);
  return value;
}

function present(doc: Document): Record<string, unknown> {
  const data = doc.data as Record<string, unknown>;
  return {
    id: doc.id,
    ...data,
    // 任务的身份字段必须是 taskId：早期 demo 文档只有 id，
    // 客户端按 taskId 去重会把这些并成同一个 undefined，条数就对不上
    ...(doc.collection === 'task' && data.taskId === undefined ? { taskId: doc.id } : {}),
    version: doc.version,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

async function load(input: HandlerInput, collection: string, id: string): Promise<Document> {
  const doc = await input.deps.store.get(input.ctx.tenantId, collection, id);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `${collection} ${id} 不存在`);
  return doc;
}

interface CreateOptions {
  prefix: string;
  collection: string;
  required?: string[];
  defaults?: Record<string, unknown>;
  status?: number;
  decorate?: (body: Record<string, unknown>, input: HandlerInput) => Record<string, unknown>;
}

function createHandler(options: CreateOptions): Handler {
  return async (input) => {
    const body = cleanBody(input.body);
    for (const field of options.required ?? []) requireString(body, field);
    const id = newId(options.prefix);
    const data = {
      ...options.defaults,
      // 来源（谁、从哪个渠道建的）必须落库：删东西的时候只能认它，
      // 不写来源的一律当"来路不明"，永远不删。
      source: input.ctx.channel ?? 'api',
      ...(input.ctx.deviceId ? { createdDeviceId: input.ctx.deviceId } : {}),
      ...body,
      ...(options.decorate ? options.decorate(body, input) : {}),
      createdBy: input.ctx.principalId,
    };
    const doc = await input.deps.store.put({
      id,
      tenantId: input.ctx.tenantId,
      collection: options.collection,
      data,
    });
    return { status: options.status ?? 201, data: present(doc) };
  };
}

/** 列表一次最多取多少条：与客户端 DEFAULT/MAX 对齐 */
const MAX_LIST_LIMIT = 200;

/** 优先级只认这三个值：别让任意字符串进库（它能被拼进页面的 class 属性） */
const TASK_PRIORITIES = ['high', 'normal', 'low'] as const;
function priorityOf(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'normal';
  if (typeof value !== 'string' || !(TASK_PRIORITIES as readonly string[]).includes(value)) {
    throw new RoamError('INVALID_ARGUMENT', `priority 只能是 ${TASK_PRIORITIES.join(' / ')}`);
  }
  return value;
}

function getHandler(collection: string, idParam = 'id'): Handler {
  // 必须包成 { data }：运行时只取 result.data，直接返回文档会被当成 data=null
  return async (input) => ({ data: present(await load(input, collection, param(input, idParam))) });
}

function listHandler(collection: string, options: { filterKeys?: string[] } = {}): Handler {
  return async (input) => {
    // 上限之外不再"悄悄截断"：调用方以为要了 9999 条会误判数据量
    const rawLimit = input.query.limit;
    if (rawLimit !== undefined) {
      const requested = Number(rawLimit);
      if (!Number.isInteger(requested) || requested < 1 || requested > MAX_LIST_LIMIT) {
        throw new RoamError('INVALID_ARGUMENT', `limit 必须是 1..${MAX_LIST_LIMIT} 的整数`);
      }
    }
    const filter: Record<string, unknown> = {};
    for (const key of options.filterKeys ?? []) {
      const value = input.query[key];
      if (value !== undefined) filter[key] = value;
    }
    const result = await input.deps.store.list(input.ctx.tenantId, collection, {
      limit: Number(input.query.limit ?? undefined) || undefined,
      cursor: input.query.cursor ?? undefined,
      filter,
    });
    return {
      data: {
        items: result.items.map(present),
        nextCursor: result.nextCursor ?? null,
        hasMore: Boolean(result.nextCursor),
      },
    };
  };
}

function patchHandler(collection: string, idParam = 'id'): Handler {
  return async (input) => {
    const id = param(input, idParam);
    const current = await load(input, collection, id);
    const body = cleanBody(input.body);
    const expected = Number(input.body?.expectedVersion ?? input.query.expectedVersion ?? NaN);
    const doc = await input.deps.store.put({
      id,
      tenantId: input.ctx.tenantId,
      collection,
      data: { ...current.data, ...body },
      ...(Number.isFinite(expected) ? { expectedVersion: expected } : {}),
    });
    return { data: present(doc) };
  };
}

function deleteHandler(collection: string, idParam = 'id'): Handler {
  return async (input) => {
    const id = param(input, idParam);
    await load(input, collection, id);
    await input.deps.store.delete(input.ctx.tenantId, collection, id);
    return { status: 200, data: { id, deleted: true } };
  };
}

/** 认领租约默认 5 分钟；到点没心跳就自动退回待办，避免"认领完崩了，任务永远在进行中"。 */
const DEFAULT_LEASE_SECONDS = 300;

/**
 * 回收过期租约：把 RUNNING 但租约已过期的任务退回 QUEUED。
 *
 * 为什么要它：认领只是"谁来干"，干的人可能崩了/断网了/换机器了。
 * 没有回收的话任务永远卡在 RUNNING，别人也不能认领——比没人认领更糟。
 *
 * 为什么是懒回收而不是后台定时器：store 按租户隔离，后台扫全租户需要维护租户清单；
 * 而"有人看板就顺带回收"已经够用（看板 4 秒轮询一次），实现简单、没有额外进程。
 */
async function sweepExpiredLeases(input: HandlerInput): Promise<number> {
  const result = await input.deps.store.list(input.ctx.tenantId, tasks.collection, {
    limit: 100,
    filter: { state: 'RUNNING' },
  });
  const now = input.deps.clock.now().getTime();
  // 老任务没有租约字段（认领功能比租约早）：不处理它们会永远停在"进行中"，
  // 别人也不能认领——这比没人认领更糟。按最后更新时间给一个兜底期限。
  const STALE_RUNNING_MS = 10 * 60 * 1000;
  let requeued = 0;
  for (const doc of result.items) {
    const expiresAt = doc.data.leaseExpiresAt;
    // 时间戳可能只存在文档列上（老数据没有把 updatedAt 写进 data），所以两级都看
    const stamp =
      expiresAt ??
      doc.data.claimedAt ??
      doc.data.updatedAt ??
      (typeof doc.updatedAt === 'string' ? doc.updatedAt : undefined) ??
      (typeof doc.createdAt === 'string' ? doc.createdAt : undefined);
    const expired =
      typeof expiresAt === 'string' && expiresAt.length > 0
        ? Date.parse(expiresAt) <= now
        : typeof stamp === 'string' && stamp.length > 0 && now - Date.parse(stamp) > STALE_RUNNING_MS;
    if (!expired) continue;
    await input.deps.store.put({
      id: doc.id,
      tenantId: input.ctx.tenantId,
      collection: tasks.collection,
      expectedVersion: doc.version,
      data: {
        ...doc.data,
        state: 'QUEUED',
        assignee: undefined,
        leaseExpiresAt: undefined,
        requeuedAt: new Date(now).toISOString(),
        requeueReason: expiresAt ? 'lease_expired' : 'stale_running',
        updatedBy: input.ctx.principalId,
      },
    });
    requeued += 1;
  }
  return requeued;
}

/**
 * 任务归属与治理。
 *
 * 背景（2026-12-29/30 的实际问题）：板子是共享的，但任务没有"归谁所有"这个概念——
 * 任何人认领任何任务，A 机建的任务被 B 机拿走也不会有人说一声；同一个人的两台设备
 * 又看不出是同一人。这里补三件事：
 *   1) owner：建任务的人；同一 principal 的不同设备算同一人，设备只作为发生地记录。
 *   2) approval：跨用户接手需要 owner 批准（none/pending/approved/rejected）。
 *   3) parentTaskId：任务可以有上下级，子任务没结束父任务不能完成，且不允许成环。
 */
const TERMINAL_TASK_STATES = new Set(['COMPLETED', 'CANCELLED', 'FAILED']);
const APPROVAL_VALUES = new Set(['none', 'pending', 'approved', 'rejected']);
const MAX_TASK_DEPTH = 8;

function ownerOf(doc: Document): string {
  return typeof doc.data.owner === 'string' && doc.data.owner.length > 0
    ? doc.data.owner
    : String(doc.data.createdBy ?? '');
}

function approvalOf(doc: Document): string {
  const value = String(doc.data.approval ?? 'none');
  return APPROVAL_VALUES.has(value) ? value : 'none';
}

/** 子任务：按 parentTaskId 精确过滤（PG 走 jsonb @>，内存实现同样语义） */
async function childrenOf(input: HandlerInput, taskId: string): Promise<Document[]> {
  const result = await input.deps.store.list(input.ctx.tenantId, tasks.collection, {
    limit: 200,
    filter: { parentTaskId: taskId },
  });
  return result.items;
}

/** 向上走父链，防环也防"自己的孙子当自己爹" */
async function assertParentAcceptable(input: HandlerInput, parentId: string, selfId: string): Promise<void> {
  if (parentId === selfId) throw new RoamError('INVALID_ARGUMENT', '任务不能以自己为上级');
  let cursor = parentId;
  const seen = new Set<string>();
  for (let depth = 0; depth < MAX_TASK_DEPTH; depth += 1) {
    if (seen.has(cursor)) throw new RoamError('INVALID_ARGUMENT', '任务上下级出现环');
    seen.add(cursor);
    if (cursor === selfId) throw new RoamError('INVALID_ARGUMENT', '任务上下级出现环');
    const parent = await input.deps.store.get(input.ctx.tenantId, tasks.collection, cursor);
    if (!parent) {
      if (depth === 0) throw new RoamError('RESOURCE_NOT_FOUND', `上级任务 ${parentId} 不存在`);
      return;
    }
    if (depth === 0 && TERMINAL_TASK_STATES.has(String(parent.data.state))) {
      throw new RoamError('STATE_CONFLICT', `上级任务已是 ${String(parent.data.state)}，不能再挂子任务`, {
        parentState: parent.data.state,
      });
    }
    const next = parent.data.parentTaskId;
    if (typeof next !== 'string' || next.length === 0) return;
    cursor = next;
  }
  throw new RoamError('INVALID_ARGUMENT', `任务层级超过 ${MAX_TASK_DEPTH} 层`);
}

/** 认领一条任务：QUEUED → RUNNING，并把认领人写进 assignee。已被别人认领则 409。 */
async function claimOne(input: HandlerInput, doc: Document) {
  // 预算硬刹车放在最前面：超预算连认领都不给，而不是跑完再告诉你超了。
  // 已经在跑的任务不在这里被掐断——中途杀 Agent 比让它跑完更贵。
  await assertBudgetAllows(input, doc.id);
  const current = String(doc.data.state ?? 'QUEUED');
  const assignee = typeof doc.data.assignee === 'string' ? doc.data.assignee : '';
  const me = input.ctx.principalId;

  // 租约到期后允许另一台机器接管（takeover）：这是"换台电脑接着干"的入口。
  // 没有显式 takeover:true 就一律拒——免得网络抖动时两台机器同时以为自己是主人。
  const leaseExpired =
    typeof doc.data.leaseExpiresAt === 'string' && doc.data.leaseExpiresAt.length > 0
      ? Date.parse(String(doc.data.leaseExpiresAt)) <= input.deps.clock.now().getTime()
      : false;
  const wantsTakeover = (input.body as Record<string, unknown> | undefined)?.takeover === true;

  if (assignee.length > 0 && assignee !== me) {
    if (current === 'RUNNING' && wantsTakeover && leaseExpired) {
      await appendAudit(input, {
        type: 'task',
        action: 'lease.takeover',
        taskId: doc.id,
        detail: { from: assignee, to: me, leaseExpiresAt: doc.data.leaseExpiresAt ?? null, leaseEpoch: Number(doc.data.leaseEpoch ?? 0) },
      });
    } else {
      throw new RoamError('STATE_CONFLICT', `任务已被 ${assignee} 认领`, {
        assignee,
        leaseExpiresAt: doc.data.leaseExpiresAt ?? null,
        leaseExpired,
        hint: leaseExpired ? '租约已过期：带 takeover:true 可接管' : '租约仍有效，等它过期或让持有者释放',
      });
    }
  }
  // 同一个人换设备接着干：租约过期 + 设备变了（或显式 takeover）→ 重新认领并推进 epoch，
  // 让旧设备手里的 epoch 立刻失效。否则"我在另一台电脑上继续"会让两台机器同时写。
  const sameeButOtherDevice =
    current === 'RUNNING' &&
    assignee === me &&
    leaseExpired &&
    (wantsTakeover || String(doc.data.claimedDeviceId ?? '') !== String(input.ctx.deviceId ?? ''));
  if (current === 'RUNNING' && assignee === me && !sameeButOtherDevice) return doc; // 幂等：同一台设备重复认领
  const sameeDeviceSwitch = current === 'RUNNING' && assignee === me && leaseExpired;
  if (current !== 'QUEUED' && !(current === 'RUNNING' && (wantsTakeover || sameeDeviceSwitch) && leaseExpired)) {
    throw new RoamError('STATE_CONFLICT', `状态 ${current} 不可认领，只有 QUEUED 可以`, { state: current });
  }

  // 跨用户接手必须先获批：否则"共享板"就变成"谁手快谁拿走"
  const owner = ownerOf(doc);
  const approval = approvalOf(doc);
  if (owner.length > 0 && owner !== me && approval !== 'approved') {
    throw new RoamError(
      'POLICY_DENIED',
      `任务属于 ${owner}，跨用户认领需要先获得批准（当前 approval=${approval}）`,
      { owner, approval, required: 'approval=approved' },
    );
  }

  const leaseSeconds = (() => {
    const raw = (input.body as Record<string, unknown> | undefined)?.leaseSeconds;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 30 && value <= 86_400 ? value : DEFAULT_LEASE_SECONDS;
  })();
  const now = input.deps.clock.now();

  const updated = await input.deps.store.put({
    id: doc.id,
    tenantId: input.ctx.tenantId,
    collection: tasks.collection,
    expectedVersion: doc.version,
    data: {
      ...doc.data,
      state: 'RUNNING',
      assignee: me,
      claimedAt: now.toISOString(),
      leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000).toISOString(),
      // 围栏代次：每认领一次 +1。换机器（takeover）后旧机器手里的 epoch 就失效，
      // 它再写事件/产物会被拒——这是"两台机器接续执行"不互相踩的唯一硬约束。
      leaseEpoch: Number(doc.data.leaseEpoch ?? 0) + 1,
      ...(input.ctx.deviceId ? { claimedDeviceId: input.ctx.deviceId } : {}),
      updatedBy: me,
    },
  });
  await appendAudit(input, {
    type: 'task',
    action: 'claimed',
    taskId: doc.id,
    detail: {
      leaseExpiresAt: updated.data.leaseExpiresAt ?? null,
      leaseEpoch: updated.data.leaseEpoch ?? null,
      approval: approvalOf(doc),
    },
  });
  return updated;
}

function transitionHandler<S extends string>(
  collection: string,
  machine: Machine<S>,
  idParam = 'id',
): Handler {  return async (input) => {
    const id = param(input, idParam);
    const current = await load(input, collection, id);
    const to = String(input.body?.to ?? '');
    if (!to) throw new RoamError('INVALID_ARGUMENT', 'to 必填');
    const from = String(current.data.state ?? machine.initial[0]) as S;
    // 乐观并发：带上期望版本，版本不符就 409。
    // 不带就是"最后写的赢"，跨机同时改会静默丢掉一次修改——这类丢数据最难查。
    const expectedVersion = input.body?.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== current.version) {
      throw new RoamError('STATE_CONFLICT', '任务版本已变化，请先读取最新状态', {
        expectedVersion: current.version,
        state: from,
      });
    }
    const satisfied = new Set<string>(
      Array.isArray(input.body?.satisfiedGuards) ? input.body.satisfiedGuards.map(String) : [],
    );
    const result = applyTransition(machine, from, to as S, {
      checkGuard: (guard) => satisfied.has(guard),
    });
    if (!result.ok) {
      const code =
        result.code === 'GUARD_REJECTED'
          ? 'POLICY_DENIED'
          : result.code === 'UNKNOWN_STATE'
            ? 'INVALID_ARGUMENT'
            : 'STATE_CONFLICT';
      throw new RoamError(code, result.reason, { from, to, failure: result.code });
    }
    if (result.idempotent) return { data: present(current) };

    // 父任务不能越过未收尾的子任务：否则看板上会出现"上级已完成、下级还在跑"
    if (collection === tasks.collection && String(result.state) === 'COMPLETED') {
      const kids = await childrenOf(input, id);
      const open = kids.filter((kid) => !TERMINAL_TASK_STATES.has(String(kid.data.state)));
      if (open.length > 0) {
        throw new RoamError('POLICY_DENIED', `还有 ${open.length} 个子任务未结束，父任务不能完成`, {
          openChildren: open.map((kid) => ({ taskId: kid.id, state: kid.data.state })),
        });
      }
    }

    // 放回待办 = 交回给大家（D6 接力的关键一步）。
    // 不清理的话：认领人还挂在身上，别人认领会被拒；持有者也没有"释放"的入口，
    // 任务就成了"谁都拿不动"的孤岛。同时把 epoch +1：旧设备手里的凭据立刻失效，
    // 免得它以为任务还是自己的，继续往里写。
    const requeued = collection === tasks.collection && String(result.state) === 'QUEUED' && from !== 'QUEUED';
    const patched = requeued
      ? {
          ...current.data,
          state: result.state,
          assignee: '',
          leaseExpiresAt: '',
          leaseEpoch: Number(current.data.leaseEpoch ?? 0) + 1,
          updatedBy: input.ctx.principalId,
        }
      : { ...current.data, state: result.state, updatedBy: input.ctx.principalId };
    if (requeued && 'claimedDeviceId' in patched) delete (patched as Record<string, unknown>).claimedDeviceId;

    const doc = await input.deps.store.put({
      id,
      tenantId: input.ctx.tenantId,
      collection,
      data: patched,
    });
    if (collection === tasks.collection) {
      await appendAudit(input, {
        type: 'task',
        action: 'transitioned',
        taskId: id,
        detail: { from, to: String(result.state) },
      });
    }
    return { data: present(doc) };
  };
}

export interface DomainContext {
  clock: HandlerInput['deps']['clock'];
}

// ---------------------------------------------------------------- 各契约包实现

/**
 * 任务讨论（BBS 式、只追加）。
 *
 * 为什么是"只追加"：一个任务会有多渠道反馈（DSH 里的会话、A2A 对端、看板网页、脚本），
 * 如果允许改写，就没人知道"刚才那条结论是谁在什么时候改的"。所以：
 *   - 每条是一个独立文档，永不覆盖；
 *   - 更正靠新条目 + replyTo 指向被更正的那条；
 *   - 同任务内 seq 递增，保证任何一端读到的顺序一致；
 *   - 记录 author / deviceId / source（哪个渠道来的）/ 当时的任务版本。
 */

/**
 * 更正关系：只追加的前提下，"哪条才是最新结论"不能靠客户端各自猜。
 *
 * 并发语义（定死，不靠约定）：
 *   - 多条更正可以同时存在，一条都不丢——历史是用来回放的，不是用来"选一个赢家"；
 *   - 每条被更正的条目带 correctedBy（全部更正它的 seq，升序），
 *     最新一条就是"当前生效的结论"，superseded: true 表示它有更正；
 *   - 同一条被两个人同时更正不算冲突：correctedBy 里会有两条，
 *     谁先谁后看 seq，客户端要提示"这条存在多个更正版本"。
 */
function decorateCorrections(items: Array<Record<string, unknown>>): Array<Record<string, unknown> & { entryId?: string; seq?: number }> {
  const byTarget = new Map<string, number[]>();
  for (const item of items) {
    const replyTo = typeof item.replyTo === 'string' ? item.replyTo : '';
    if (item.kind !== 'retract' || replyTo.length === 0) continue;
    const seq = Number(item.seq) || 0;
    const list = byTarget.get(replyTo) ?? [];
    list.push(seq);
    byTarget.set(replyTo, list);
  }
  const seqById = new Map(items.map((item) => [String(item.entryId ?? ''), Number(item.seq) || 0]));
  return items.map((item) => {
    const entryId = String(item.entryId ?? '');
    const correctedBy = (byTarget.get(entryId) ?? []).slice().sort((a, b) => a - b);
    const replyTo = typeof item.replyTo === 'string' ? item.replyTo : '';
    const isCorrection = item.kind === 'retract' && replyTo.length > 0;
    // 回的是第几楼：父楼层被删/不在本页时，客户端要能把它放到那个位置，而不是丢到末尾
    const storedSeq = item.replyToSeq === undefined || item.replyToSeq === null ? null : Number(item.replyToSeq);
    const replyToSeq = replyTo.length > 0 ? (seqById.get(replyTo) ?? storedSeq) : null;
    return {
      ...item,
      ...(replyTo.length > 0
        ? { replyToSeq, replyToMissing: seqById.has(replyTo) ? false : true }
        : {}),
      ...(isCorrection ? { correctsSeq: seqById.get(replyTo) ?? null } : {}),
      ...(correctedBy.length > 0
        ? { correctedBy, superseded: true, latestCorrectionSeq: correctedBy[correctedBy.length - 1] }
        : {}),
    };
  });
}

const DISCUSSION_KINDS = new Set(['comment', 'update', 'feedback', 'decision', 'retract']);
const DISCUSSION_MAX_LENGTH = 4000;


/**
 * 审计链：只追加 + 逐条哈希串联。
 *
 * 为什么不是"再写一张日志表"：多机协作时最怕的是"事后补一条"或"改一条"。
 * 这里每条记录的 hash = sha256(上一条 hash + 本条规范化内容)，任何一条被改，
 * 后面整条链都对不上——verify 能直接指出断在第几条。
 *
 * 记录的是"谁、在哪台设备、通过哪个渠道、对哪个任务、做了什么"，
 * 不记录业务正文（正文在任务与讨论里），所以审计本身不含敏感内容。
 */
function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`;
}

function auditHash(payload: unknown): string {
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

/**
 * 读取整条审计链。
 *
 * 这里必须翻页：底层 list 有单次条数上限，只读一页会让"最早的几条"缺失，
 * 于是第一条的 prevHash 不是 genesis —— 校验就会把一条完好的链误报成"被篡改"。
 * 这个误报比漏报更糟：它会让"验证通过"变得不可信。
 */
async function listAudit(input: HandlerInput, limit = 1000): Promise<Document[]> {
  const pageSize = Math.min(Math.max(limit, 1), 200);
  const collected: Document[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 200; page += 1) {
    const result = await input.deps.store.list(input.ctx.tenantId, auditEvents.collection, {
      limit: pageSize,
      ...(cursor ? { cursor } : {}),
    });
    collected.push(...result.items);
    if (!result.nextCursor || result.items.length === 0) break;
    cursor = result.nextCursor;
  }
  return collected.slice().sort((a, b) => Number(a.data.seq) - Number(b.data.seq));
}

/**
 * 审计写入串行化。
 *
 * seq / prevHash 是"读最后一条再 +1"，并发时两个请求会读到同一个最后一条，
 * 结果是两条同 seq 或 prevHash 对不上。单进程内用一条 Promise 链排好队即可；
 * 多进程部署还需要换成数据库序列或行锁（见 docs/audit-and-testing.md 的未做项）。
 */
let auditChain: Promise<void> = Promise.resolve();

/** 追加一条审计；失败不阻断业务（审计坏了要让业务继续，但必须吼一声） */
function appendAudit(
  input: HandlerInput,
  entry: { type: string; action: string; taskId?: string; detail?: Record<string, unknown> },
): Promise<void> {
  const run = auditChain.then(() => appendAuditUnsafe(input, entry)).catch((error) => {
    console.warn('[roam] 审计写入失败：', (error as Error).message);
  });
  auditChain = run;
  return run;
}

/**
 * 原子分配 seq（跨进程安全）。
 *
 * 为什么不能用"读最后一条再 +1"：两个进程同时读到最后一条 #7，就会都写 #8；
 * 或者一个写 #8（prev=hash7）、另一个写 #9（prev=hash7），链就断了。
 *
 * 这里把 (seq, lastHash) 放在一条 audit_head 文档里，用乐观并发（expectedVersion）抢占：
 *   - 抢到的人拿到唯一 seq，并在 head 里留下自己这条的 hash；
 *   - 抢不到的人重新读 head 再来，最多试 8 次。
 * 任何实现了 expectedVersion 的 store（内存 / PostgreSQL）都成立。
 */
async function reserveAuditSeq(
  input: HandlerInput,
  buildPayload: (seq: number, prevHash: string, at: string) => Record<string, unknown>,
): Promise<{ seq: number; prevHash: string; payload: Record<string, unknown>; hash: string }> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const head = await input.deps.store.get(input.ctx.tenantId, auditHead.collection, auditHead.id);
    let seq: number;
    let prevHash: string;
    let expectedVersion: number | undefined;
    if (head) {
      seq = Number(head.data.seq ?? 0) + 1;
      prevHash = String(head.data.hash ?? 'genesis');
      expectedVersion = head.version;
    } else {
      // 首次（或从旧版本升级）：用已有链的尾巴做起点
      const existing = await listAudit(input);
      const last = existing[existing.length - 1];
      seq = existing.length === 0 ? 1 : Number(last?.data.seq ?? 0) + 1;
      prevHash = existing.length === 0 ? 'genesis' : String(last?.data.hash ?? '');
      expectedVersion = undefined;
    }
    const at = nowIso(input.deps);
    const payload = buildPayload(seq, prevHash, at);
    const hash = auditHash(payload);
    try {
      await input.deps.store.put({
        id: auditHead.id,
        tenantId: input.ctx.tenantId,
        collection: auditHead.collection,
        data: { seq, hash, updatedAt: at },
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      });
      return { seq, prevHash, payload, hash };
    } catch (error) {
      const code = error instanceof RoamError ? error.code : '';
      if (code !== 'VERSION_CONFLICT' && code !== 'STATE_CONFLICT') throw error;
      // 被别人抢先：读新的链头再来一次
    }
  }
  throw new RoamError('STATE_CONFLICT', '审计链头竞争过于激烈，本次审计未写入');
}


/**
 * 审计链对账（自愈）。
 *
 * 已知空洞来源：CAS 抢到 seq 之后、写 audit_event 之前进程崩了 —— head 指向一个不存在的 hash，
 * 之后每次校验都会报 brokenAt。办法不是"忽略"，而是补一条 recovered 事件把链接回去，
 * 并把它标成"这一段是补的"，而不是假装没发生。
 */

/**
 * 保留期与归档。
 *
 * 审计只增不删，链校验又是全量遍历——几万条之后每次读 /audit 都在扫全表。
 * 但直接删旧条目会把链头接断，所以顺序是：
 *   1) 把最老的 N 条写成 JSONL（一行一条），算整文件 sha256；
 *   2) 写一条 audit_checkpoint 记录"归档到哪个 seq、最后一条的 hash、文件在哪、文件指纹"；
 *   3) 才把这些条目从库里删掉。
 * 之后校验从检查点的 hash 往后接，报告"从第几条起可校验"，而不是假装链从 genesis 开始。
 */
const auditCheckpoint = { collection: 'audit_checkpoint', id: 'checkpoint' };
const DEFAULT_AUDIT_MAX_EVENTS = 5000;

function auditRetentionLimit(): number {
  const raw = Number(process.env.ROAM_AUDIT_MAX_EVENTS ?? '');
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_AUDIT_MAX_EVENTS;
}

function archiveDir(): string {
  return process.env.ROAM_AUDIT_ARCHIVE_DIR ?? join(process.cwd(), '.roam-audit-archive');
}

/** 最多保留多少个归档分段；更老的整段删掉（默认 10 段，配合 8 MB ≈ 80 MB 上限） */
function keepSegments(): number {
  const raw = Number(process.env.ROAM_AUDIT_KEEP_SEGMENTS ?? '');
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10;
}

/** 单个归档文件的大小上限；超过就切新文件（默认 8 MB） */
function rotateBytes(): number {
  const raw = Number(process.env.ROAM_AUDIT_ROTATE_BYTES ?? '');
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 8 * 1024 * 1024;
}

function segmentName(tenantId: string, at: string, index: number): string {
  // 带序号：同一秒内连切两个文件时，光靠时间戳会撞名，撞名就等于没切
  const stamp = at.replace(/[-:]/g, '').replace(/\..*$/, '');
  return `audit-${tenantId}-${stamp}-${String(index).padStart(3, '0')}.jsonl`;
}


/**
 * 校验归档文件。
 *
 * 归档时有 sha256 指纹，但如果没人重算，它只是一行字。这里做两件事：
 *   1) 重算文件 sha256，和检查点里记的比对（防"文件被改/被换"）；
 *   2) 逐条重算链（prevHash 是否串得上），确认归档段自身没被动过手脚。
 * 第 2 步不能只信文件里的 hash 字段，必须从内容重算。
 */
async function verifyArchive(input: HandlerInput): Promise<{
  file: string | null;
  exists: boolean;
  entries: number;
  expectedSha256: string | null;
  actualSha256: string | null;
  hashMatches: boolean;
  chainVerified: boolean;
  brokenAtSeq: number | null;
  segments: Array<{
    file: string;
    entries: number;
    fromSeq: number;
    toSeq: number;
    hashMatches: boolean;
    chainVerified: boolean;
    brokenAtSeq: number | null;
  }>;
}> {
  const doc = await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id);
  const empty = {
    file: null as string | null,
    exists: false,
    entries: 0,
    expectedSha256: null as string | null,
    actualSha256: null as string | null,
    hashMatches: false,
    chainVerified: false,
    brokenAtSeq: null as number | null,
    segments: [] as Array<{
      file: string;
      entries: number;
      fromSeq: number;
      toSeq: number;
      hashMatches: boolean;
      chainVerified: boolean;
      brokenAtSeq: number | null;
    }>,
  };
  if (!doc) return empty;

  const segments = segmentsOf(doc.data as Record<string, unknown>).sort((a, b) => a.fromSeq - b.fromSeq);
  if (segments.length === 0) return { ...empty, expectedSha256: String(doc.data.archiveSha256 ?? '') || null };

  const results = [] as typeof empty.segments;
  let expectedPrev: string | null = null;
  let allMatch = true;
  let allVerified = true;
  let firstBroken: number | null = null;
  let totalEntries = 0;

  for (const segment of segments) {
    totalEntries += segment.entries;
    if (!existsSync(segment.file)) {
      allMatch = false;
      allVerified = false;
      results.push({ file: segment.file, entries: segment.entries, fromSeq: segment.fromSeq, toSeq: segment.toSeq, hashMatches: false, chainVerified: false, brokenAtSeq: null });
      continue;
    }
    const content = readFileSync(segment.file);
    const actual = createHash('sha256').update(content).digest('hex');
    const hashMatches = actual === segment.sha256;
    if (!hashMatches) allMatch = false;

    const lines = content.toString('utf8').split('\n').filter((line) => line.trim().length > 0);
    let chainVerified = true;
    let brokenAtSeq: number | null = null;
    for (const line of lines) {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        chainVerified = false;
        brokenAtSeq = -1;
        break;
      }
      const { hash, eventId, ...rest } = entry as { hash?: string; eventId?: string } & Record<string, unknown>;
      if (auditHash(rest as Record<string, unknown>) !== hash) {
        chainVerified = false;
        brokenAtSeq = Number(entry.seq ?? -1);
        break;
      }
      // 跨分段也要接得上：上一分段的最后一条 hash，必须是这一分段第一条的 prevHash
      if (expectedPrev !== null && String(entry.prevHash) !== expectedPrev) {
        chainVerified = false;
        brokenAtSeq = Number(entry.seq ?? -1);
        break;
      }
      expectedPrev = String(hash);
    }
    if (!chainVerified) {
      allVerified = false;
      if (firstBroken === null) firstBroken = brokenAtSeq;
    }
    results.push({
      file: segment.file,
      entries: lines.length,
      fromSeq: segment.fromSeq,
      toSeq: segment.toSeq,
      hashMatches,
      chainVerified,
      brokenAtSeq,
    });
  }

  const latest = segments[segments.length - 1];
  return {
    file: latest.file,
    exists: existsSync(latest.file),
    entries: totalEntries,
    expectedSha256: latest.sha256,
    actualSha256: existsSync(latest.file)
      ? createHash('sha256').update(readFileSync(latest.file)).digest('hex')
      : null,
    hashMatches: allMatch,
    chainVerified: allVerified,
    brokenAtSeq: firstBroken,
    segments: results,
  };
}

interface AuditSegment {
  file: string;
  entries: number;
  fromSeq: number;
  toSeq: number;
  sha256: string;
  updatedAt: string;
}

/** 读出检查点里的分段清单（兼容只有单文件的旧检查点） */
function segmentsOf(data: Record<string, unknown>): AuditSegment[] {
  if (Array.isArray(data.segments)) return data.segments as AuditSegment[];
  if (typeof data.archiveFile === 'string' && data.archiveFile.length > 0) {
    return [
      {
        file: data.archiveFile,
        entries: Number(data.archivedCount ?? 0),
        fromSeq: 1,
        toSeq: Number(data.seq ?? 0),
        sha256: String(data.archiveSha256 ?? ''),
        updatedAt: String(data.updatedAt ?? ''),
      },
    ];
  }
  return [];
}

async function trimAndArchive(input: HandlerInput, events: Document[]): Promise<{ trimmed: number; checkpointSeq: number | null }> {
  const max = auditRetentionLimit();
  const overflow = events.length - max;
  if (overflow <= 0) return { trimmed: 0, checkpointSeq: null };

  const toArchive = events.slice(0, overflow);
  const last = toArchive[toArchive.length - 1];
  const dir = archiveDir();
  await mkdir(dir, { recursive: true });

  const previous = await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id);
  const segments = segmentsOf((previous?.data ?? {}) as Record<string, unknown>);
  const now = nowIso(input.deps);

  // 当前写哪个文件：没有、或者已经超过大小上限，就切一个新的
  let current = segments[segments.length - 1];
  const currentSize = current ? (existsSync(current.file) ? statSync(current.file).size : 0) : 0;
  if (!current || currentSize >= rotateBytes()) {
    let index = segments.length + 1;
    let candidate = join(dir, segmentName(input.ctx.tenantId, now, index));
    while (existsSync(candidate)) {
      index += 1;
      candidate = join(dir, segmentName(input.ctx.tenantId, now, index));
    }
    current = {
      file: candidate,
      entries: 0,
      fromSeq: Number(toArchive[0].data.seq),
      toSeq: Number(last.data.seq),
      sha256: '',
      updatedAt: now,
    };
    segments.push(current);
  }

  // 超过保留段数的老段：整段删掉，并把"删到哪"记进检查点。
  // 不记的话，/audit 会报一个自己解释不了的 verifiedFrom，看起来像"链从中间开始"。
  const keep = keepSegments();
  let prunedUpTo = Number((previous?.data as Record<string, unknown> | undefined)?.prunedUpTo ?? 0) || 0;
  let prunedSegments = Number((previous?.data as Record<string, unknown> | undefined)?.prunedSegments ?? 0) || 0;
  while (segments.length > keep) {
    const oldest = segments.shift()!;
    try {
      if (existsSync(oldest.file)) await rm(oldest.file, { force: true });
    } catch {
      /* 删不掉不影响主流程，下一轮再试 */
    }
    prunedUpTo = oldest.toSeq;
    prunedSegments += 1;
  }
  if (segments.length === 0) {
    // 全删光了：立刻新建一段，否则没有地方可写
    const fresh = {
      file: join(dir, segmentName(input.ctx.tenantId, now, 1)),
      entries: 0,
      fromSeq: Number(toArchive[0].data.seq),
      toSeq: Number(last.data.seq),
      sha256: '',
      updatedAt: now,
    };
    segments.push(fresh);
  }
  if (!current || !segments.includes(current)) current = segments[segments.length - 1];

  const lines = toArchive.map((doc) => JSON.stringify(doc.data)).join('\n') + '\n';
  await appendFile(current.file, lines, 'utf8');
  current.entries += toArchive.length;
  current.toSeq = Number(last.data.seq);
  current.sha256 = createHash('sha256').update(readFileSync(current.file)).digest('hex');
  current.updatedAt = now;

  await input.deps.store.put({
    id: auditCheckpoint.id,
    tenantId: input.ctx.tenantId,
    collection: auditCheckpoint.collection,
    data: {
      seq: Number(last.data.seq),
      hash: String(last.data.hash),
      archivedCount: (Number(previous?.data.archivedCount ?? 0) || 0) + toArchive.length,
      // 新字段：分段清单；旧字段保留，方便老读者/老文档对照
      segments,
      prunedUpTo,
      prunedSegments,
      archiveFile: current.file,
      archiveSha256: current.sha256,
      updatedAt: now,
    },
    ...(previous ? { expectedVersion: previous.version } : {}),
  });

  for (const doc of toArchive) {
    await input.deps.store.delete(input.ctx.tenantId, auditEvents.collection, doc.id);
  }
  return { trimmed: toArchive.length, checkpointSeq: Number(last.data.seq) };
}

async function readAuditCheckpoint(input: HandlerInput): Promise<{ seq: number; hash: string } | null> {
  const doc = await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id);
  if (!doc) return null;
  return { seq: Number(doc.data.seq ?? 0), hash: String(doc.data.hash ?? '') };
}

async function reconcileAudit(input: HandlerInput): Promise<{ repaired: number; action: string }> {
  const events = await listAudit(input);
  const lastEvent = events[events.length - 1];
  const head = await input.deps.store.get(input.ctx.tenantId, auditHead.collection, auditHead.id);

  if (!lastEvent && !head) return { repaired: 0, action: 'empty' };

  if (!lastEvent && head) {
    // 事件全没了（例如清库）但 head 还在：把 head 归零，别让链从半空开始
    await input.deps.store.put({
      id: auditHead.id,
      tenantId: input.ctx.tenantId,
      collection: auditHead.collection,
      data: { seq: 0, hash: 'genesis', updatedAt: nowIso(input.deps) },
      expectedVersion: head.version,
    });
    return { repaired: 0, action: 'head-reset' };
  }

  if (lastEvent && !head) {
    // 从旧版本升级：用现有链尾巴播种 head
    await input.deps.store.put({
      id: auditHead.id,
      tenantId: input.ctx.tenantId,
      collection: auditHead.collection,
      data: { seq: Number(lastEvent.data.seq ?? 0), hash: String(lastEvent.data.hash ?? ''), updatedAt: nowIso(input.deps) },
    });
    return { repaired: 0, action: 'head-seeded' };
  }

  const headSeq = Number(head!.data.seq ?? 0);
  const lastSeq = Number(lastEvent!.data.seq ?? 0);
  if (headSeq === lastSeq) return { repaired: 0, action: 'aligned' };
  if (headSeq < lastSeq) {
    // head 落后（旧版本升级或外部写入）：推到最新，否则下次分配会复用已用过的 seq
    await input.deps.store.put({
      id: auditHead.id,
      tenantId: input.ctx.tenantId,
      collection: auditHead.collection,
      data: { seq: lastSeq, hash: String(lastEvent!.data.hash ?? ''), updatedAt: nowIso(input.deps) },
      expectedVersion: head!.version,
    });
    return { repaired: 0, action: 'head-advanced' };
  }

  // head 超前：中间这些 seq 是"抢了没写成"的空洞，逐条补 recovered，保持链连续
  let prevHash = String(lastEvent!.data.hash ?? '');
  let repaired = 0;
  for (let seq = lastSeq + 1; seq <= headSeq; seq += 1) {
    const at = nowIso(input.deps);
    const payload = {
      seq,
      type: 'audit',
      action: 'recovered',
      actor: 'system:reconcile',
      deviceId: null,
      source: 'system',
      taskId: null,
      detail: { reason: 'reserved_but_not_written', note: '这个序号被占用但事件没写成功，由对账补记' },
      at,
      prevHash,
    };
    const hash = auditHash(payload);
    const id = newId(auditEvents.prefix);
    await input.deps.store.put({
      id,
      tenantId: input.ctx.tenantId,
      collection: auditEvents.collection,
      data: { eventId: id, ...payload, hash },
    });
    prevHash = hash;
    repaired += 1;
  }
  await input.deps.store.put({
    id: auditHead.id,
    tenantId: input.ctx.tenantId,
    collection: auditHead.collection,
    data: { seq: headSeq, hash: prevHash, updatedAt: nowIso(input.deps) },
    expectedVersion: head!.version,
  });
  return { repaired, action: 'gap-repaired' };
}

/** 给路由层用的审计入口（例如 A2A 走 task-port，不经过领域路由，但仍要留痕） */
export async function recordAudit(
  deps: { store: any; clock: any },
  ctx: { tenantId: string; principalId: string; deviceId?: string; channel?: string },
  entry: { type: string; action: string; taskId?: string; detail?: Record<string, unknown> },
): Promise<void> {
  await appendAudit({ deps, ctx } as unknown as HandlerInput, entry);
}

async function appendAuditUnsafe(
  input: HandlerInput,
  entry: { type: string; action: string; taskId?: string; detail?: Record<string, unknown> },
): Promise<void> {
  const reserved = await reserveAuditSeq(input, (seq, prevHash, at) => ({
    seq,
    type: entry.type,
    action: entry.action,
    actor: input.ctx.principalId,
    deviceId: input.ctx.deviceId ?? null,
    source: input.ctx.channel ?? 'api',
    taskId: entry.taskId ?? null,
    detail: entry.detail ?? null,
    at,
    prevHash,
  }));
  const id = newId(auditEvents.prefix);
  await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: auditEvents.collection,
    data: { eventId: id, ...reserved.payload, hash: reserved.hash },
  });
}

/** 校验整条链：返回第一条断链的位置 */
function verifyAuditChain(
  docs: Document[],
  startHash = 'genesis',
): { verified: boolean; brokenAt: number | null; count: number } {
  let prevHash = startHash;
  for (const doc of docs) {
    const data = doc.data as Record<string, unknown>;
    const payload = {
      seq: Number(data.seq),
      type: data.type,
      action: data.action,
      actor: data.actor,
      deviceId: data.deviceId ?? null,
      source: data.source,
      taskId: data.taskId ?? null,
      detail: data.detail ?? null,
      at: data.at,
      prevHash,
    };
    const expected = auditHash(payload);
    if (String(data.prevHash ?? '') !== prevHash || String(data.hash ?? '') !== expected) {
      return { verified: false, brokenAt: Number(data.seq), count: docs.length };
    }
    prevHash = String(data.hash);
  }
  return { verified: true, brokenAt: null, count: docs.length };
}

async function nextDiscussionSeq(input: HandlerInput, taskId: string): Promise<number> {
  const existing = await input.deps.store.list(input.ctx.tenantId, discussions.collection, {
    limit: 500,
    filter: { taskId },
  });
  let max = 0;
  for (const doc of existing.items) {
    const value = Number(doc.data.seq);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max + 1;
}

const appendTaskDiscussion: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await load(input, tasks.collection, taskId);
  const body = cleanBody(input.body);
  const text = requireString(body, 'body');
  if (text.length > DISCUSSION_MAX_LENGTH) {
    throw new RoamError('INVALID_ARGUMENT', `body 最多 ${DISCUSSION_MAX_LENGTH} 字`);
  }
  const kind = typeof body.kind === 'string' && body.kind.length > 0 ? body.kind : 'comment';
  if (!DISCUSSION_KINDS.has(kind)) {
    throw new RoamError('INVALID_ARGUMENT', `kind 必须是 ${[...DISCUSSION_KINDS].join(' / ')} 之一`);
  }
  const source = typeof body.source === 'string' && body.source.length > 0 ? body.source.slice(0, 40) : input.ctx.channel ?? 'api';
  const replyTo = typeof body.replyTo === 'string' && body.replyTo.length > 0 ? body.replyTo : undefined;
  let targetSeq: number | undefined;
  if (replyTo) {
    const target = await input.deps.store.get(input.ctx.tenantId, discussions.collection, replyTo);
    if (!target || String(target.data.taskId ?? '') !== taskId) {
      throw new RoamError('RESOURCE_NOT_FOUND', '要回复的那条讨论不存在（或不在这个任务下）');
    }
    targetSeq = Number(target.data.seq) || undefined;
  }
  const id = newId(discussions.prefix);
  const seq = await nextDiscussionSeq(input, taskId);
  const doc = await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: discussions.collection,
    data: {
      entryId: id,
      taskId,
      seq,
      kind,
      body: text,
      author: input.ctx.principalId,
      tenantId: input.ctx.tenantId,
      source,
      // 当时的任务版本与状态：事后回看能知道"这条评论是对着哪个版本说的"
      taskVersion: task.version,
      taskState: String(task.data.state ?? ''),
      createdAt: nowIso(input.deps),
      ...(input.ctx.deviceId ? { deviceId: input.ctx.deviceId } : {}),
      ...(replyTo ? { replyTo } : {}),
      // 父楼层可能以后被删/翻页看不到：把"回的是第几楼"一并存下来
      ...(replyTo && typeof targetSeq === 'number' ? { replyToSeq: targetSeq } : {}),
    },
  });
  await appendAudit(input, {
    type: 'discussion',
    action: kind,
    taskId,
    detail: { entryId: id, seq, source, replyTo: replyTo ?? null },
  });
  // 返回这条的更正关系：如果它是对某条的更正，而那条此前已被别条更正过，要明说
  const siblings = (await input.deps.store.list(input.ctx.tenantId, discussions.collection, {
    limit: 500,
    filter: { taskId },
  })).items.map(present) as Array<Record<string, unknown>>;
  const decorated = decorateCorrections(siblings);
  const mine = decorated.find((item) => item.entryId === id) ?? {};
  const target = replyTo ? decorated.find((item) => item.entryId === replyTo) : undefined;
  const alreadyCorrectedBy = Array.isArray(target?.correctedBy)
    ? (target.correctedBy as number[]).filter((value) => value !== seq)
    : [];
  return {
    status: 201,
    data: {
      ...mine,
      ...(alreadyCorrectedBy.length > 0
        ? { concurrentCorrections: { targetSeq: target?.seq ?? null, alsoCorrectedBy: alreadyCorrectedBy } }
        : {}),
    },
  };
};

const workspaceId = 'workspaceId';

const workspaceTemplates = { collection: 'workspace_template', prefix: 'tpl' };
const policies = { collection: 'policy', prefix: 'pol' };
const hosts = { collection: 'host', prefix: 'host' };
const sessions = { collection: 'session_projection', prefix: 'sess' };
const tasks = { collection: 'task', prefix: 'task' };
const interactions = { collection: 'interaction', prefix: 'intr' };
const media = { collection: 'media', prefix: 'med' };
const subscriptions = { collection: 'notification_subscription', prefix: 'sub' };
const reminders = { collection: 'notification_reminder', prefix: 'rem' };
const leases = { collection: 'credential_lease', prefix: 'lease' };
const devices = { collection: 'device', prefix: 'dev' };
const grants = { collection: 'acl_grant', prefix: 'grant' };
const bindings = { collection: 'resource_binding', prefix: 'bind' };
const uiSchemas = { collection: 'widget_schema', prefix: 'wid' };
const usages = { collection: 'resource_usage', prefix: 'use' };
const telemetry = { collection: 'runtime_telemetry', prefix: 'tel' };
const sideEffects = { collection: 'side_effect', prefix: 'sfx' };
const attempts = { collection: 'task_attempt', prefix: 'att' };
const discussions = { collection: 'task_discussion', prefix: 'tdis' };
const auditEvents = { collection: 'audit_event', prefix: 'aud' };
/** durable 工作流：一个大任务 = 若干子任务 + 检查点 */
const workflows = { collection: 'workflow', prefix: 'wf' };
/** 每个租户的审计链头：seq 与最后一条的 hash。跨进程分配 seq 靠对它做 CAS。 */
const auditHead = { collection: 'audit_head', id: 'head' };
const fileTransfers = { collection: 'host_file_transfer', prefix: 'xfer' };
const terminals = { collection: 'terminal', prefix: 'term' };
const cloneJobs = { collection: 'workspace_clone_job', prefix: 'clone' };
const exportJobs = { collection: 'workspace_export_job', prefix: 'exp' };
const importJobs = { collection: 'workspace_import_job', prefix: 'imp' };

/** 计算 workspace 子树，用 parentId 关系；环路检测 */
async function hierarchyOf(input: HandlerInput, rootId: string): Promise<{ id: string; name: string; children: unknown[] }> {
  const { store } = input.deps;
  const root = await load(input, 'workspace', rootId);
  const build = async (doc: Document, depth: number): Promise<Record<string, unknown>> => {
    if (depth > 16) throw new RoamError('WORKSPACE_CYCLE_DETECTED', '层级过深或存在环');
    const children = await store.list(input.ctx.tenantId, 'workspace', { limit: 200, filter: { parentId: doc.id } });
    return {
      id: doc.id,
      name: doc.data.name ?? null,
      state: doc.data.state ?? 'ACTIVE',
      children: await Promise.all(children.items.map((child) => build(child, depth + 1))),
    };
  };
  return (await build(root, 0)) as { id: string; name: string; children: unknown[] };
}

function jobHandler(collection: string, idParam = 'jobId'): Handler {
  return async (input) => present(await load(input, collection, param(input, idParam)));
}

function createJobHandler(collection: string, prefix: string, kind: string, status = 202): Handler {
  return async (input) => {
    const body = cleanBody(input.body);
    const doc = await input.deps.store.put({
      id: newId(prefix),
      tenantId: input.ctx.tenantId,
      collection,
      data: {
        ...body,
        kind,
        state: 'QUEUED',
        requestedBy: input.ctx.principalId,
        requestedAt: nowIso(input.deps),
      },
    });
    return { status, data: present(doc) };
  };
}

/** 交互响应：八步校验中的 1/2/3/4/5/7/8（策略在线判定由 Policy Adapter 承担，见 TODO） */
const respondToInteraction: Handler = async (input) => {
  const requestId = param(input, 'requestId');
  const doc = await load(input, interactions.collection, requestId);
  const body = input.body as Record<string, any>;

  const assignees: string[] = Array.isArray(doc.data.assigneePrincipalIds)
    ? (doc.data.assigneePrincipalIds as string[])
    : [];
  if (assignees.length > 0 && !assignees.includes(input.ctx.principalId)) {
    throw new RoamError('PERMISSION_DENIED', '当前 Principal 不是该请求的被指派处理人');
  }
  if (doc.data.state !== 'PENDING') {
    throw new RoamError('STATE_CONFLICT', `请求状态为 ${String(doc.data.state)}，不可再次响应`);
  }
  if (doc.data.expiresAt && Date.parse(String(doc.data.expiresAt)) <= input.deps.clock.nowMs()) {
    await input.deps.store.put({
      id: requestId,
      tenantId: input.ctx.tenantId,
      collection: interactions.collection,
      data: { ...doc.data, state: 'EXPIRED' },
    });
    throw new RoamError('REQUEST_EXPIRED', '交互请求已过期');
  }
  if (body.requestVersion !== undefined && body.requestVersion !== doc.data.requestVersion) {
    throw new RoamError('STATE_CONFLICT', '请求版本已变化', { expectedVersion: doc.data.requestVersion });
  }
  if (
    body.targetOperationDigest !== undefined &&
    doc.data.targetOperationDigest !== undefined &&
    body.targetOperationDigest !== doc.data.targetOperationDigest
  ) {
    throw new RoamError('STATE_CONFLICT', '目标操作摘要与当前待执行操作不一致，授权失效');
  }
  const nonce = typeof body.nonce === 'string' ? body.nonce : '';
  if (nonce.length === 0) throw new RoamError('INVALID_ARGUMENT', 'nonce 必填');
  const used: string[] = Array.isArray(doc.data.usedNonces) ? (doc.data.usedNonces as string[]) : [];
  if (used.includes(nonce)) throw new RoamError('STATE_CONFLICT', 'nonce 已被使用，拒绝重放');

  const decision = String(body.decision ?? '').toUpperCase();

  // 多级审批：交互上带 approvalPolicy 时，由审批引擎裁决，而不是"一人点头即通过"
  let nextState = decision === 'APPROVE' ? 'APPROVED' : decision === 'REJECT' ? 'REJECTED' : 'PENDING';
  let approvalState: ReturnType<typeof evaluateApproval> | null = null;
  if (doc.data.approvalPolicy && (decision === 'APPROVE' || decision === 'REJECT')) {
    const prior = Array.isArray(doc.data.approvalDecisions) ? (doc.data.approvalDecisions as any[]) : [];
    let request = {
      id: requestId,
      tenantId: input.ctx.tenantId,
      requesterId: String(doc.data.requesterId ?? doc.data.createdBy ?? ''),
      operation: String(doc.data.operation ?? 'unknown'),
      targetDigest: String(doc.data.targetOperationDigest ?? ''),
      policy: doc.data.approvalPolicy as any,
      createdAt: String(doc.createdAt),
      decisions: prior,
    };
    try {
      request = decideApproval(
        request,
        {
          principalId: input.ctx.principalId,
          role: String((body.role as string) ?? doc.data.approvalRole ?? ''),
          decision: decision === 'APPROVE' ? 'approve' : 'reject',
          nonce,
          at: nowIso(input.deps),
        },
        { now: input.deps.clock.now(), targetDigest: String(body.targetOperationDigest ?? doc.data.targetOperationDigest ?? '') },
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      const mapped =
        code === 'SELF_APPROVAL' || code === 'ROLE_NOT_ALLOWED' || code === 'DUPLICATE_APPROVER'
          ? 'POLICY_DENIED'
          : code === 'EXPIRED'
            ? 'REQUEST_EXPIRED'
            : code === 'NONCE_REPLAYED' || code === 'DIGEST_MISMATCH' || code === 'ALREADY_DECIDED'
              ? 'STATE_CONFLICT'
              : 'INVALID_ARGUMENT';
      throw new RoamError(mapped, (error as Error).message);
    }
    approvalState = evaluateApproval(request, input.deps.clock.now());
    nextState =
      approvalState.status === 'APPROVED'
        ? 'APPROVED'
        : approvalState.status === 'REJECTED'
          ? 'REJECTED'
          : 'PENDING';
    (doc.data as any).__approvalDecisions = request.decisions;
  }

  const decisionId = newId('dec');
  const updated = await input.deps.store.put({
    id: requestId,
    tenantId: input.ctx.tenantId,
    collection: interactions.collection,
    data: {
      ...doc.data,
      state: nextState,
      decidedBy: input.ctx.principalId,
      decisionId,
      usedNonces: [...used, nonce],
      ...(approvalState ? { approvalDecisions: (doc.data as any).__approvalDecisions, approvalState: approvalState.status, approvals: approvalState.approvals, remainingApprovals: approvalState.remaining } : {}),
      decidedAt: nowIso(input.deps),
    },
  });
  return {
    data: {
      ...present(updated),
      decisionId,
      effectiveAuthorizationRef: nextState === 'APPROVED' ? `authz_${decisionId}` : null,
    },
  };
};

const authorizeInteractionOperation: Handler = async (input) => {
  const requestId = param(input, 'requestId');
  const doc = await load(input, interactions.collection, requestId);
  if (doc.data.state !== 'APPROVED') {
    throw new RoamError('POLICY_DENIED', '交互未处于已批准状态，不能授权操作');
  }
  const digest = String((input.body as Record<string, unknown>)?.targetOperationDigest ?? '');
  if (digest && digest !== doc.data.targetOperationDigest) {
    throw new RoamError('POLICY_DENIED', '操作摘要不匹配，授权不适用');
  }
  return { data: { authorized: true, authorizationRef: `authz_${String(doc.data.decisionId ?? '')}` } };
};

/** 会话事件补拉：DSH 为唯一事实源，这里读的是投影 */
const getSessionEvents: Handler = async (input) => {
  const sessionId = param(input, 'sessionId');
  const session = await load(input, sessions.collection, sessionId);
  const afterSeq = Number(input.query.afterSeq ?? 0);
  const limit = Math.min(Number(input.query.limit ?? 200), 200);
  if (!Number.isFinite(afterSeq) || afterSeq < 0) {
    throw new RoamError('INVALID_ARGUMENT', 'afterSeq 必须是非负整数');
  }
  const oldest = Number(session.data.oldestAvailableSeq ?? 1);
  if (afterSeq < oldest - 1) {
    throw new RoamError('CURSOR_EXPIRED', '游标早于事件保留窗口，需要全量重同步', { oldestAvailableSeq: oldest });
  }
  const events = Array.isArray(session.data.events) ? (session.data.events as any[]) : [];
  const page = events.filter((e) => Number(e.seq) > afterSeq).slice(0, limit);
  const nextAfterSeq = page.length > 0 ? Number(page[page.length - 1].seq) : afterSeq;
  return {
    data: {
      sessionId,
      events: page,
      nextAfterSeq,
      hasMore: events.some((e) => Number(e.seq) > nextAfterSeq),
    },
  };
};

const submitSessionInput: Handler = async (input) => {
  const sessionId = param(input, 'sessionId');
  const session = await load(input, sessions.collection, sessionId);
  const body = input.body as Record<string, any>;
  if (typeof body.inputId !== 'string' || body.inputId.length === 0) {
    throw new RoamError('INVALID_ARGUMENT', 'inputId 必填');
  }
  if (typeof body.clientSequence !== 'number') {
    throw new RoamError('INVALID_ARGUMENT', 'clientSequence 必须是整数');
  }
  const projectionVersion = Number(session.data.sessionVersion ?? 0);
  if (typeof body.expectedSessionVersion === 'number' && body.expectedSessionVersion !== projectionVersion) {
    throw new RoamError('STATE_CONFLICT', 'Session 版本已变化，请重新读取后再提交', {
      expectedVersion: body.expectedSessionVersion,
      actualVersion: projectionVersion,
    });
  }
  const result = await input.deps.arbiter.submit({
    sessionId,
    inputId: body.inputId,
    deviceId: input.ctx.deviceId || 'unknown',
    principalId: input.ctx.principalId,
    clientSequence: body.clientSequence,
    payloadDigest: `sha256:${Buffer.from(JSON.stringify(body.content ?? {})).toString('hex').slice(0, 64)}`,
    tenantId: input.ctx.tenantId,
  });
  if (result.kind === 'version_conflict') {
    throw new RoamError('STATE_CONFLICT', 'Session 版本已变化，请重新读取后再提交', {
      expectedVersion: result.expected,
      actualVersion: result.actual,
    });
  }
  if (result.kind === 'digest_conflict') {
    throw new RoamError('IDEMPOTENCY_CONFLICT', '同一 inputId 提交了不同内容，已拒绝第二次', {
      inputId: body.inputId,
    });
  }
  if (result.kind === 'busy') {
    throw new RoamError('QUOTA_EXCEEDED', '会话输入正在串行处理，请退避重试', {
      retryAfterMs: result.retryAfterMs,
    });
  }
  return {
    status: result.kind === 'accepted' ? 202 : 200,
    data: {
      inputId: result.record.inputId,
      arbSeq: result.record.arbSeq,
      status: result.record.status,
      acceptedAt: result.record.receivedAt,
    },
  };
};

const retryTask: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  const task = await load(input, tasks.collection, taskId);
  const body = input.body as Record<string, unknown>;
  if (task.data.state !== 'FAILED') {
    throw new RoamError('STATE_CONFLICT', `只有 FAILED 任务可重试，当前 ${String(task.data.state)}`);
  }
  if (body.retryAllowlisted !== true || body.sideEffectsReconciled !== true) {
    throw new RoamError('POLICY_DENIED', '重试需要 retryAllowlisted=true 且 sideEffectsReconciled=true');
  }
  const attemptNo = Number(task.data.attempts ?? 0) + 1;
  await input.deps.store.put({
    id: newId('att'),
    tenantId: input.ctx.tenantId,
    collection: attempts.collection,
    data: { taskId, attemptNo, state: 'ACTIVE', startedAt: nowIso(input.deps) },
  });
  const updated = await input.deps.store.put({
    id: taskId,
    tenantId: input.ctx.tenantId,
    collection: tasks.collection,
    data: { ...task.data, state: 'QUEUED', attempts: attemptNo },
  });
  return { data: present(updated) };
};

const recordSideEffectIntent: Handler = async (input) => {
  const taskId = param(input, 'taskId');
  await load(input, tasks.collection, taskId);
  const body = cleanBody(input.body);
  requireString(body, 'operation');
  const doc = await input.deps.store.put({
    id: newId(sideEffects.prefix),
    tenantId: input.ctx.tenantId,
    collection: sideEffects.collection,
    data: { ...body, taskId, state: 'INTENT', recordedAt: nowIso(input.deps) },
  });
  return { status: 201, data: present(doc) };
};

const reconcileSideEffect: Handler = async (input) => {
  const sideEffectId = param(input, 'sideEffectId');
  const doc = await load(input, sideEffects.collection, sideEffectId);
  const verdict = String((input.body as Record<string, unknown>)?.verdict ?? '').toUpperCase();
  if (!['COMMITTED', 'NOT_STARTED', 'UNKNOWN'].includes(verdict)) {
    throw new RoamError('INVALID_ARGUMENT', 'verdict 必须是 COMMITTED / NOT_STARTED / UNKNOWN');
  }
  const updated = await input.deps.store.put({
    id: sideEffectId,
    tenantId: input.ctx.tenantId,
    collection: sideEffects.collection,
    data: { ...doc.data, state: verdict, reconciledAt: nowIso(input.deps) },
  });
  return { data: present(updated) };
};

const evaluateDeviceRisk: Handler = async (input) => {
  const deviceId = param(input, 'deviceId');
  const doc = await load(input, devices.collection, deviceId);
  const body = (input.body as Record<string, any>) ?? {};
  const signals = body.signals ?? {};

  // 设备证明走可插拔校验器：没配密钥就是 noop（一律未证明），绝不默认可信
  const attestationSecret = process.env.ROAM_DEVICE_ATTEST_SECRET;
  const verifier = attestationSecret ? hmacAttestationVerifier(attestationSecret) : noopAttestationVerifier;

  let attestation: AttestationVerdict;
  if (body.attestation) {
    attestation = await verifier.verify({
      deviceId,
      attestation: body.attestation,
      nowMs: input.deps.clock.nowMs(),
    });
  } else if (doc.data.attestedAt) {
    // 历史记录里已证明过：按已验证处理，但不重新跑校验
    attestation = { verified: true, method: String(doc.data.attestationMethod ?? 'recorded') };
  } else {
    attestation = await verifier.verify({ deviceId, attestation: { type: 'none', payload: '' }, nowMs: input.deps.clock.nowMs() });
  }

  const graded = gradeDeviceRisk({ signals, attestation });
  const updated = await input.deps.store.put({
    id: deviceId,
    tenantId: input.ctx.tenantId,
    collection: devices.collection,
    data: {
      ...doc.data,
      riskLevel: graded.riskLevel,
      riskReasons: graded.reasons,
      attestation: attestation.verified
        ? { verified: true, method: attestation.method }
        : { verified: false, code: attestation.code, message: attestation.message },
      ...(attestation.verified ? { attestedAt: nowIso(input.deps), attestationMethod: attestation.method } : {}),
      evaluatedAt: nowIso(input.deps),
    },
  });
  return {
    data: {
      deviceId,
      riskLevel: graded.riskLevel,
      signals: graded.reasons.filter((reason) => reason.startsWith('signal:')).map((reason) => reason.slice('signal:'.length)),
      attestation: attestation.verified
        ? { verified: true, method: attestation.method }
        : { verified: false, code: attestation.code },
      evaluatedAt: updated.data.evaluatedAt,
    },
  };
};

const issueCredentialLease: Handler = async (input) => {
  const body = cleanBody(input.body);
  const audience = requireString(body, 'audience');
  const ttlSeconds = Number(body.ttlSeconds ?? 900);
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 86400) {
    throw new RoamError('INVALID_ARGUMENT', 'ttlSeconds 必须在 1..86400');
  }
  const issuedAt = input.deps.clock.nowMs();
  const doc = await input.deps.store.put({
    id: newId(leases.prefix),
    tenantId: input.ctx.tenantId,
    collection: leases.collection,
    data: {
      ...body,
      audience,
      state: 'ISSUED',
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + ttlSeconds * 1000).toISOString(),
      // 秘密永不落库：只保存引用
      credentialRef: body.credentialRef ?? `vault://${audience}/${newId('cred')}`,
    },
  });
  return { status: 201, data: present(doc) };
};

const receiveBpmCallback: Handler = async (input) => {
  const body = cleanBody(input.body);
  const approvalId = requireString(body, 'approvalId');
  const verdict = String(body.verdict ?? '').toUpperCase();
  if (!['APPROVED', 'REJECTED', 'CANCELLED'].includes(verdict)) {
    throw new RoamError('INVALID_ARGUMENT', 'verdict 必须是 APPROVED / REJECTED / CANCELLED');
  }
  const id = `bpm_${approvalId}`;
  const existing = await input.deps.store.get(input.ctx.tenantId, 'bpm_approval', id);
  if (existing && existing.data.verdict === verdict) {
    return { data: present(existing) };
  }
  const doc = await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: 'bpm_approval',
    data: { ...existing?.data, ...body, approvalId, verdict, receivedAt: nowIso(input.deps) },
  });
  return { data: present(doc) };
};

const putWorkspaceLayout: Handler = async (input) => {
  const workspaceIdValue = param(input, workspaceId);
  const layoutId = param(input, 'layoutId');
  const id = `${workspaceIdValue}:${layoutId}`;
  const doc = await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: 'workspace_layout',
    data: { ...cleanBody(input.body), workspaceId: workspaceIdValue, layoutId },
  });
  return { data: present(doc) };
};

const getWorkspaceLayout: Handler = async (input) => {
  const id = `${param(input, workspaceId)}:${param(input, 'layoutId')}`;
  return { data: present(await load(input, 'workspace_layout', id)) };
};

const moveWorkspace: Handler = async (input) => {
  const workspaceIdValue = param(input, workspaceId);
  const doc = await load(input, 'workspace', workspaceIdValue);
  const parentId = (input.body as Record<string, unknown>)?.parentId ?? null;
  if (parentId === workspaceIdValue) throw new RoamError('WORKSPACE_CYCLE_DETECTED', '不能把工作区挂到自己下面');
  // 环检测：向上追溯新父节点，若遇到自己则拒绝
  let cursor: string | null = typeof parentId === 'string' ? parentId : null;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === workspaceIdValue) throw new RoamError('WORKSPACE_CYCLE_DETECTED', '移动会形成环');
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const parent = await input.deps.store.get(input.ctx.tenantId, 'workspace', cursor);
    cursor = parent && typeof parent.data.parentId === 'string' ? parent.data.parentId : null;
  }
  const updated = await input.deps.store.put({
    id: workspaceIdValue,
    tenantId: input.ctx.tenantId,
    collection: 'workspace',
    data: { ...doc.data, parentId },
  });
  return { data: present(updated) };
};

const applyWorkspaceTemplate: Handler = async (input) => {
  const templateId = param(input, 'templateId');
  const template = await load(input, workspaceTemplates.collection, templateId);
  const body = input.body as Record<string, any>;
  const workspaceName = typeof body.name === 'string' && body.name.trim().length > 0 ? body.name.trim() : 'Untitled workspace';
  const workspace = await input.deps.store.put({
    id: newId('ws'),
    tenantId: input.ctx.tenantId,
    collection: 'workspace',
    data: {
      name: workspaceName,
      state: 'ACTIVE',
      templateId,
      parentId: body.parentId ?? null,
      appliedFrom: present(template),
      createdBy: input.ctx.principalId,
    },
  });
  return { status: 201, data: present(workspace) };
};

const archiveWorkspace: Handler = async (input) => {
  const id = param(input, workspaceId);
  const doc = await load(input, 'workspace', id);
  const result = applyTransition(MACHINES.Workspace, String(doc.data.state ?? 'ACTIVE') as any, 'ARCHIVING' as any, {
    checkGuard: () => true,
  });
  if (!result.ok) throw new RoamError('STATE_CONFLICT', result.reason, { failure: result.code });
  const updated = await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: 'workspace',
    data: { ...doc.data, state: result.state },
  });
  return { data: present(updated) };
};

const restoreWorkspace: Handler = async (input) => {
  const id = param(input, workspaceId);
  const doc = await load(input, 'workspace', id);
  const result = applyTransition(MACHINES.Workspace, String(doc.data.state ?? 'ACTIVE') as any, 'RESTORING' as any, {
    checkGuard: () => true,
  });
  if (!result.ok) throw new RoamError('STATE_CONFLICT', result.reason, { failure: result.code });
  const updated = await input.deps.store.put({
    id,
    tenantId: input.ctx.tenantId,
    collection: 'workspace',
    data: { ...doc.data, state: result.state },
  });
  return { data: present(updated) };
};

const getWorkspaceLifecycle: Handler = async (input) => {
  const doc = await load(input, 'workspace', param(input, workspaceId));
  return { data: { id: doc.id, state: doc.data.state ?? 'ACTIVE', archivedAt: doc.data.archivedAt ?? null, version: doc.version } };
};

const getWorkspaceHierarchy: Handler = async (input) => ({
  data: await hierarchyOf(input, param(input, workspaceId)),
});

const getSessionUiState: Handler = async (input) => {
  const sessionId = param(input, 'sessionId');
  const doc = await input.deps.store.get(input.ctx.tenantId, 'session_ui_state', sessionId);
  return { data: doc ? present(doc) : { sessionId, layout: null, version: 0 } };
};

const patchSessionUiState: Handler = async (input) => {
  const sessionId = param(input, 'sessionId');
  const existing = await input.deps.store.get(input.ctx.tenantId, 'session_ui_state', sessionId);
  const doc = await input.deps.store.put({
    id: sessionId,
    tenantId: input.ctx.tenantId,
    collection: 'session_ui_state',
    data: { ...(existing?.data ?? {}), ...cleanBody(input.body), sessionId },
  });
  return { data: present(doc) };
};

const publishWidgetSchema: Handler = async (input) => {
  const schemaId = param(input, 'schemaId');
  const doc = await load(input, uiSchemas.collection, schemaId);
  const updated = await input.deps.store.put({
    id: schemaId,
    tenantId: input.ctx.tenantId,
    collection: uiSchemas.collection,
    data: { ...doc.data, published: true, publishedAt: nowIso(input.deps) },
  });
  return { data: present(updated) };
};

const publishPolicy: Handler = async (input) => {
  const policyId = param(input, 'policyId');
  const doc = await load(input, policies.collection, policyId);
  const updated = await input.deps.store.put({
    id: policyId,
    tenantId: input.ctx.tenantId,
    collection: policies.collection,
    data: { ...doc.data, published: true, publishedAt: nowIso(input.deps) },
  });
  return { data: present(updated) };
};

const rollbackPolicy: Handler = async (input) => {
  const policyId = param(input, 'policyId');
  const doc = await load(input, policies.collection, policyId);
  const versions = Array.isArray(doc.data.versions) ? (doc.data.versions as any[]) : [];
  const target = Number((input.body as Record<string, any>)?.toVersion ?? versions.length - 1);
  if (!versions[target]) throw new RoamError('RESOURCE_NOT_FOUND', `策略版本 ${target} 不存在`);
  const updated = await input.deps.store.put({
    id: policyId,
    tenantId: input.ctx.tenantId,
    collection: policies.collection,
    data: { ...doc.data, activeVersion: target, rolledBackAt: nowIso(input.deps) },
  });
  return { data: present(updated) };
};

const simulatePolicy: Handler = async (input) => {
  const policyId = param(input, 'policyId');
  const doc = await load(input, policies.collection, policyId);
  const body = input.body as Record<string, any>;
  // 规则优先用请求里给的（离线试算），没给就用已存策略里的规则
  const rawRules: any[] = Array.isArray(body.rules)
    ? body.rules
    : Array.isArray(doc.data.rules)
      ? (doc.data.rules as any[])
      : [];
  const request = (body.request ?? {}) as { action?: string; resource?: string; attributes?: Record<string, any> };

  // 归一化：契约里允许单数 action/resource 写法，判定引擎统一按数组处理
  const rules = rawRules.map((rule, index) => ({
    id: String(rule?.id ?? `rule-${index}`),
    effect: rule?.effect === 'deny' ? ('deny' as const) : ('allow' as const),
    actions: Array.isArray(rule?.actions) ? rule.actions : [String(rule?.action ?? '*')],
    resources: Array.isArray(rule?.resources) ? rule.resources : [String(rule?.resource ?? '*')],
    ...(rule?.conditions ? { conditions: rule.conditions } : {}),
  }));

  const decision = evaluatePolicy(rules, {
    action: String(request.action ?? ''),
    resource: String(request.resource ?? '*'),
    ...(request.attributes ? { attributes: request.attributes } : {}),
  });

  return {
    data: {
      policyId,
      decision: decision.decision,
      matchedRuleIds: decision.matchedRuleIds,
      matchedRule: rules.find((rule) => rule.id === decision.matchedRuleIds[0]) ?? null,
      reason: decision.reason,
      evaluatedAt: nowIso(input.deps),
    },
  };
};

const validatePolicy: Handler = async (input) => {
  const policyId = param(input, 'policyId');
  const doc = await load(input, policies.collection, policyId);
  const rules = Array.isArray(doc.data.rules) ? (doc.data.rules as any[]) : [];

  // 规则允许两种写法：单数 action/resource，或数组 actions/resources。
  // 校验必须和判定（simulatePolicy）同一口径，否则"能模拟不能校验"就是自相矛盾。
  const hasActions = (rule: any) =>
    (typeof rule?.action === 'string' && rule.action.length > 0) ||
    (Array.isArray(rule?.actions) && rule.actions.length > 0);
  const hasResources = (rule: any) =>
    (typeof rule?.resource === 'string' && rule.resource.length > 0) ||
    (Array.isArray(rule?.resources) && rule.resources.length > 0);

  const errors = rules
    .map((rule, index) => {
      const missing: string[] = [];
      if (!hasActions(rule)) missing.push('action');
      if (!hasResources(rule)) missing.push('resource');
      if (rule?.effect !== 'allow' && rule?.effect !== 'deny') missing.push('effect(allow|deny)');
      return missing.length > 0 ? { index, message: `规则缺少或非法：${missing.join(' / ')}` } : null;
    })
    .filter(Boolean);

  return { data: { policyId, valid: errors.length === 0, errors } };
};

const queryResourceUsage: Handler = async (input) => {
  const filter: Record<string, unknown> = {};
  for (const key of ['resourceId', 'workspaceId', 'period']) {
    if (input.query[key] !== undefined) filter[key] = input.query[key];
  }
  const result = await input.deps.store.list(input.ctx.tenantId, usages.collection, {
    limit: Number(input.query.limit ?? undefined) || undefined,
    cursor: input.query.cursor ?? undefined,
    filter,
  });
  return { data: { items: result.items.map(present), nextCursor: result.nextCursor ?? null } };
};

const queryRuntimeTelemetry: Handler = async (input) => {
  const runtimeId = param(input, 'runtimeId');
  const result = await input.deps.store.list(input.ctx.tenantId, telemetry.collection, {
    limit: Number(input.query.limit ?? 50) || 50,
    filter: { runtimeId },
    orderBy: 'createdAt',
    direction: 'desc',
  });
  return { data: { runtimeId, samples: result.items.map(present) } };
};

const listHostFiles: Handler = async (input) => {
  const hostId = param(input, 'hostId');
  const host = await load(input, hosts.collection, hostId);
  const entries = Array.isArray(host.data.files) ? (host.data.files as any[]) : [];
  const path = String(input.query.path ?? '/');
  return { data: { hostId, path, entries: entries.filter((e) => String(e.parent ?? '/') === path) } };
};

const downloadHostFile: Handler = async (input) => {
  const hostId = param(input, 'hostId');
  const fileId = param(input, 'fileId');
  const host = await load(input, hosts.collection, hostId);
  const files = Array.isArray(host.data.files) ? (host.data.files as any[]) : [];
  const file = files.find((f) => String(f.id) === fileId);
  if (!file) throw new RoamError('RESOURCE_NOT_FOUND', `文件 ${fileId} 不存在于主机 ${hostId}`);
  return {
    status: 302,
    data: { fileId, downloadUrl: file.url ?? `roam://hosts/${hostId}/files/${fileId}`, expiresInSeconds: 300 },
    headers: { location: file.url ?? `/hosts/${hostId}/files/${fileId}/blob` },
  };
};

const createRemoteTerminal: Handler = async (input) => {
  const hostId = param(input, 'hostId');
  const host = await load(input, hosts.collection, hostId);
  if (host.data.state === 'OFFLINE' || host.data.state === 'DISABLED') {
    throw new RoamError('POLICY_DENIED', `主机 ${hostId} 状态为 ${String(host.data.state)}，不能开终端`);
  }
  const doc = await input.deps.store.put({
    id: newId(terminals.prefix),
    tenantId: input.ctx.tenantId,
    collection: terminals.collection,
    data: {
      hostId,
      state: 'OPEN',
      shell: (input.body as Record<string, unknown>)?.shell ?? 'default',
      cols: (input.body as Record<string, unknown>)?.cols ?? 120,
      rows: (input.body as Record<string, unknown>)?.rows ?? 30,
      openedBy: input.ctx.principalId,
    },
  });
  return { status: 201, data: present(doc) };
};

const closeRemoteTerminal: Handler = async (input) => {
  const terminalId = param(input, 'terminalId');
  const doc = await load(input, terminals.collection, terminalId);
  const updated = await input.deps.store.put({
    id: terminalId,
    tenantId: input.ctx.tenantId,
    collection: terminals.collection,
    data: { ...doc.data, state: 'CLOSED', closedAt: nowIso(input.deps) },
  });
  return { data: present(updated) };
};

const createWorkspaceExport: Handler = createJobHandler(exportJobs.collection, exportJobs.prefix, 'EXPORT');
const createWorkspaceImport: Handler = createJobHandler(importJobs.collection, importJobs.prefix, 'IMPORT');
const cloneWorkspace: Handler = createJobHandler(cloneJobs.collection, cloneJobs.prefix, 'CLONE');

const publishResourceTypeSchemaVersion: Handler = async (input) => {
  const schemaId = param(input, 'schemaId');
  const doc = await load(input, 'resource_type_schema', schemaId);
  const versions = Array.isArray(doc.data.versions) ? (doc.data.versions as any[]) : [];
  const version = `v${versions.length + 1}`;
  const entry = { version, schema: cleanBody(input.body), publishedAt: nowIso(input.deps) };
  const updated = await input.deps.store.put({
    id: schemaId,
    tenantId: input.ctx.tenantId,
    collection: 'resource_type_schema',
    data: { ...doc.data, versions: [...versions, entry], latestVersion: version },
  });
  return { status: 201, data: { ...present(updated), publishedVersion: version } };
};

const getResourceTypeSchemaVersion: Handler = async (input) => {
  const doc = await load(input, 'resource_type_schema', param(input, 'schemaId'));
  const versions = Array.isArray(doc.data.versions) ? (doc.data.versions as any[]) : [];
  const found = versions.find((v) => String(v.version) === param(input, 'schemaVersion'));
  if (!found) throw new RoamError('RESOURCE_NOT_FOUND', '该 schema 版本不存在');
  return { data: found };
};

// ---------------------------------------------------------------- 路由表

const scope = (domain: string, action: 'read' | 'write'): string[] => [`${domain}.${action}`];

export interface RouteSpec {
  operationId: string;
  method: string;
  path: string;
  contract: string;
  scopes: string[];
  handler: Handler;
  public?: boolean;
}

/**
 * 每条任务有多少条公开留言。
 *
 * 为什么不存计数器：计数器和真实数据会走散（隐藏、删链接、并发写）。
 * 一次列出来分组，成本是 O(留言数)，换来的是"显示的数字永远是真的"。
 * 隐藏的评论不算——公开页看不到的，看板也不该拿它当热度。
 */
async function commentCountsOf(input: HandlerInput): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const listed = await input.deps.store.list(input.ctx.tenantId, shareComments.collection, { limit: 5000 });
  for (const doc of listed.items as Array<{ data: Record<string, unknown> }>) {
    const row = doc.data;
    if (row.hiddenAt) continue;
    const taskId = String(row.taskId ?? '');
    if (!taskId) continue;
    counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
  }
  return counts;
}

export function domainRoutes(): RouteSpec[] {
  const r = (operationId: string, method: string, path: string, contract: string, scopes: string[], handler: Handler): RouteSpec => ({
    operationId,
    method,
    path,
    contract,
    scopes,
    handler,
  });

  return [
    // API-WS-TEMPLATE
    r('createWorkspaceTemplate', 'POST', '/workspace-templates', 'API-WS-TEMPLATE', scope('workspace', 'write'),
      createHandler({ ...workspaceTemplates, required: ['name'], defaults: { state: 'DRAFT' } })),
    r('getWorkspaceTemplate', 'GET', '/workspace-templates/{templateId}', 'API-WS-TEMPLATE', scope('workspace', 'read'),
      getHandler(workspaceTemplates.collection, 'templateId')),
    r('listWorkspaceTemplates', 'GET', '/workspace-templates', 'API-WS-TEMPLATE', scope('workspace', 'read'),
      listHandler(workspaceTemplates.collection, { filterKeys: ['state'] })),
    r('applyWorkspaceTemplate', 'POST', '/workspace-templates/{templateId}/apply', 'API-WS-TEMPLATE', scope('workspace', 'write'),
      applyWorkspaceTemplate),

    // API-WS-ARCHIVE
    r('archiveWorkspace', 'POST', '/workspaces/{workspaceId}/archive', 'API-WS-ARCHIVE', scope('workspace', 'write'), archiveWorkspace),
    r('restoreWorkspace', 'POST', '/workspaces/{workspaceId}/restore', 'API-WS-ARCHIVE', scope('workspace', 'write'), restoreWorkspace),
    r('getWorkspaceLifecycle', 'GET', '/workspaces/{workspaceId}/lifecycle', 'API-WS-ARCHIVE', scope('workspace', 'read'), getWorkspaceLifecycle),

    // API-WS-HIERARCHY
    r('getWorkspaceHierarchy', 'GET', '/workspaces/{workspaceId}/hierarchy', 'API-WS-HIERARCHY', scope('workspace', 'read'), getWorkspaceHierarchy),
    r('moveWorkspace', 'PUT', '/workspaces/{workspaceId}/hierarchy', 'API-WS-HIERARCHY', scope('workspace', 'write'), moveWorkspace),

    // API-WS-CLONE
    r('cloneWorkspace', 'POST', '/workspaces/{workspaceId}/clone', 'API-WS-CLONE', scope('workspace', 'write'), cloneWorkspace),
    r('getWorkspaceCloneJob', 'GET', '/workspace-clone-jobs/{jobId}', 'API-WS-CLONE', scope('workspace', 'read'), jobHandler(cloneJobs.collection)),

    // API-WS-IMPORT-EXPORT
    r('createWorkspaceExport', 'POST', '/workspaces/{workspaceId}/exports', 'API-WS-IMPORT-EXPORT', scope('workspace', 'write'), createWorkspaceExport),
    r('createWorkspaceImport', 'POST', '/workspace-imports', 'API-WS-IMPORT-EXPORT', scope('workspace', 'write'), createWorkspaceImport),
    r('getWorkspaceExportJob', 'GET', '/workspace-export-jobs/{jobId}', 'API-WS-IMPORT-EXPORT', scope('workspace', 'read'), jobHandler(exportJobs.collection)),
    r('getWorkspaceImportJob', 'GET', '/workspace-import-jobs/{jobId}', 'API-WS-IMPORT-EXPORT', scope('workspace', 'read'), jobHandler(importJobs.collection)),

    // API-TH-SCHEMA
    r('registerResourceTypeSchema', 'POST', '/resource-type-schemas', 'API-TH-SCHEMA', scope('resource', 'write'),
      createHandler({ collection: 'resource_type_schema', prefix: 'rts', required: ['name'], defaults: { versions: [] } })),
    r('listResourceTypeSchemas', 'GET', '/resource-type-schemas', 'API-TH-SCHEMA', scope('resource', 'read'),
      listHandler('resource_type_schema')),
    r('publishResourceTypeSchemaVersion', 'POST', '/resource-type-schemas/{schemaId}/versions', 'API-TH-SCHEMA', scope('resource', 'write'),
      publishResourceTypeSchemaVersion),
    r('getResourceTypeSchemaVersion', 'GET', '/resource-type-schemas/{schemaId}/versions/{schemaVersion}', 'API-TH-SCHEMA', scope('resource', 'read'),
      getResourceTypeSchemaVersion),

    // API-TH-LIFECYCLE
    r('getResourceLifecycle', 'GET', '/resources/{resourceId}/lifecycle', 'API-TH-LIFECYCLE', scope('resource', 'read'),
      getHandler('resource', 'resourceId')),
    r('transitionResourceLifecycle', 'POST', '/resources/{resourceId}/lifecycle/transitions', 'API-TH-LIFECYCLE', scope('resource', 'write'),
      transitionHandler('resource', MACHINES.Resource as Machine<string>, 'resourceId')),

    // API-TH-BINDING
    r('attachWorkspaceResource', 'POST', '/workspaces/{workspaceId}/resource-bindings', 'API-TH-BINDING', scope('resource', 'write'),
      async (input) => {
        const workspaceIdValue = param(input, workspaceId);
        await load(input, 'workspace', workspaceIdValue);
        const body = cleanBody(input.body);
        requireString(body, 'resourceId');
        const doc = await input.deps.store.put({
          id: newId(bindings.prefix),
          tenantId: input.ctx.tenantId,
          collection: bindings.collection,
          data: { ...body, workspaceId: workspaceIdValue, state: 'ACTIVE', createdBy: input.ctx.principalId },
        });
        return { status: 201, data: present(doc) };
      }),
    r('listWorkspaceResourceBindings', 'GET', '/workspaces/{workspaceId}/resource-bindings', 'API-TH-BINDING', scope('resource', 'read'),
      async (input) => {
        const workspaceIdValue = param(input, workspaceId);
        const result = await input.deps.store.list(input.ctx.tenantId, bindings.collection, {
          limit: Number(input.query.limit ?? undefined) || undefined,
          filter: { workspaceId: workspaceIdValue },
        });
        return { data: { items: result.items.map(present), nextCursor: result.nextCursor ?? null } };
      }),
    r('detachWorkspaceResource', 'DELETE', '/workspaces/{workspaceId}/resource-bindings/{bindingId}', 'API-TH-BINDING', scope('resource', 'write'),
      deleteHandler(bindings.collection, 'bindingId')),
    r('resolveWorkspaceResource', 'POST', '/workspaces/{workspaceId}/resource-bindings/{bindingId}/resolve', 'API-TH-BINDING', scope('resource', 'read'),
      async (input) => {
        const doc = await load(input, bindings.collection, param(input, 'bindingId'));
        return { data: { bindingId: doc.id, resourceId: doc.data.resourceId, resolution: 'DIRECT', state: doc.data.state } };
      }),

    // API-TH-USAGE
    r('recordResourceUsage', 'POST', '/resource-usage', 'API-TH-USAGE', scope('resource', 'write'),
      createHandler({ ...usages, required: ['resourceId'] })),
    r('queryResourceUsage', 'GET', '/resource-usage', 'API-TH-USAGE', scope('resource', 'read'), queryResourceUsage),

    // API-RB-ACL
    r('grantResourceAccess', 'POST', '/resources/{resourceId}/acl/grants', 'API-RB-ACL', scope('acl', 'write'),
      async (input) => {
        const resourceIdValue = param(input, 'resourceId');
        await load(input, 'resource', resourceIdValue);
        const body = cleanBody(input.body);
        requireString(body, 'principalId');
        const doc = await input.deps.store.put({
          id: newId(grants.prefix),
          tenantId: input.ctx.tenantId,
          collection: grants.collection,
          data: { ...body, resourceId: resourceIdValue, state: 'ACTIVE', grantedBy: input.ctx.principalId },
        });
        return { status: 201, data: present(doc) };
      }),
    r('listResourceAclGrants', 'GET', '/resources/{resourceId}/acl/grants', 'API-RB-ACL', scope('acl', 'read'),
      async (input) => {
        const result = await input.deps.store.list(input.ctx.tenantId, grants.collection, {
          limit: Number(input.query.limit ?? undefined) || undefined,
          filter: { resourceId: param(input, 'resourceId') },
        });
        return { data: { items: result.items.map(present), nextCursor: result.nextCursor ?? null } };
      }),
    r('updateResourceAclGrant', 'PATCH', '/resources/{resourceId}/acl/grants/{grantId}', 'API-RB-ACL', scope('acl', 'write'),
      patchHandler(grants.collection, 'grantId')),
    r('revokeResourceAccess', 'DELETE', '/resources/{resourceId}/acl/grants/{grantId}', 'API-RB-ACL', scope('acl', 'write'),
      deleteHandler(grants.collection, 'grantId')),

    // API-SS-001 / SS-003
    r('getSessionEvents', 'GET', '/sessions/{sessionId}/events', 'API-SS-001', scope('session', 'read'), getSessionEvents),
    r('submitSessionInput', 'POST', '/sessions/{sessionId}/input', 'API-SS-003', scope('session', 'write'), submitSessionInput),

    // API-TS-QUERY —— 跨机共享任务板的读面。
    // 任务只能由 A2A 或插件创建（没有 REST 建任务入口），但"另一台机器要看同一批任务"
    // 必须有 REST 读面：面板不是 A2A 客户端。

    r('listTasks', 'GET', '/tasks', 'API-TS-QUERY', scope('task', 'read'),
      async (input) => {
        // 看板被打开时顺带回收过期租约：4 秒一次的轮询就是天然的回收节拍
        const requeued = await sweepExpiredLeases(input);
        const result = await listHandler(tasks.collection, {
          filterKeys: ['state', 'parentTaskId', 'owner', 'approval', 'assignee'],
        })(input);
        const counts = await commentCountsOf(input);
        const data = result.data as Record<string, unknown>;
        const items = Array.isArray(data.items) ? data.items : [];
        const nowMs = input.deps.clock.now().getTime();
        const withCounts = items.map((item) => {
          const row = item as Record<string, unknown>;
          return { ...row, commentCount: counts.get(String(row.taskId ?? '')) ?? 0, thread: threadView(row, nowMs) };
        });
        const decorated = { ...result, data: { ...data, items: withCounts } };
        if (requeued === 0) return decorated;
        // 回收条数放在 data 里，不塞 meta——meta 由运行时统一生成，handler 不该改它
        return { ...decorated, data: { ...(decorated.data as Record<string, unknown>), requeued } };
      }),
    r('getTask', 'GET', '/tasks/{taskId}', 'API-TS-QUERY', scope('task', 'read'),
      async (input) => {
        const result = await getHandler(tasks.collection, 'taskId')(input);
        const data = result.data as Record<string, unknown>;
        const row = (data.item ?? data) as Record<string, unknown>;
        return { ...result, data: { ...row, thread: threadView(row, input.deps.clock.now().getTime()) } };
      }),

    // 线程更新：一行进度、步骤、打勾、ready/waiting、消掉/恢复
    r('noteThread', 'POST', '/tasks/{taskId}/thread', 'API-TS-LIFECYCLE', scope('task', 'write'), noteThread),

    // 生成物与自定义视图：widget 用 sandbox 打开，视图上限 12
    r('listArtifacts', 'GET', '/projects/{projectId}/artifacts', 'API-PL-PROJECT', scope('task', 'read'), listArtifacts),
    r('createArtifact', 'POST', '/projects/{projectId}/artifacts', 'API-PL-PROJECT', scope('task', 'write'), createArtifact),
    r('getArtifact', 'GET', '/projects/{projectId}/artifacts/{artifactId}', 'API-PL-PROJECT', scope('task', 'read'), getArtifact),
    r('updateArtifact', 'PATCH', '/projects/{projectId}/artifacts/{artifactId}', 'API-PL-PROJECT', scope('task', 'write'), updateArtifact),
    r('listArtifactViews', 'GET', '/projects/{projectId}/artifact-views', 'API-PL-PROJECT', scope('task', 'read'), listArtifactViews),

    // 机器：项目可以勾多台，线程只在勾选的机器上跑；至少留一台
    r('listProjectMachines', 'GET', '/projects/{projectId}/machines', 'API-PL-PROJECT', scope('task', 'read'), listProjectMachines),
    r('addProjectMachine', 'POST', '/projects/{projectId}/machines', 'API-PL-PROJECT', scope('task', 'write'), addProjectMachine),
    r('updateProjectMachine', 'PATCH', '/projects/{projectId}/machines/{machineId}', 'API-PL-PROJECT', scope('task', 'write'), updateProjectMachine),

    // 线程模型策略：same / orchestrator / allowlist，在写入口拦
    r('getProjectThreadModel', 'GET', '/projects/{projectId}/thread-model', 'API-PL-PROJECT', scope('task', 'read'), getProjectThreadModel),
    r('setProjectThreadModel', 'PUT', '/projects/{projectId}/thread-model', 'API-PL-PROJECT', scope('task', 'write'), setProjectThreadModel),

    // Pull requests：只收结论/冲突/评审条数，绝不搬运评论正文
    r('listPullRequests', 'GET', '/projects/{projectId}/pull-requests', 'API-PL-PROJECT', scope('task', 'read'), listPullRequests),
    // 项目默认设置：建项目时复制，之后各走各的
    r('getTenantDefaults', 'GET', '/tenant/defaults', 'API-PL-CONFIG', scope('task', 'read'), getTenantDefaults),
    r('setTenantDefaults', 'PUT', '/tenant/defaults', 'API-PL-CONFIG', scope('task', 'write'), setTenantDefaults),

    r('linkPullRequest', 'POST', '/projects/{projectId}/pull-requests', 'API-PL-PROJECT', scope('task', 'write'), linkPullRequest),
    r('pollPullRequest', 'POST', '/projects/{projectId}/pull-requests/{prId}/poll', 'API-PL-PROJECT', scope('task', 'write'), pollPullRequest),
    r('unlinkPullRequest', 'DELETE', '/projects/{projectId}/pull-requests/{prId}', 'API-PL-PROJECT', scope('task', 'write'), unlinkPullRequest),
    r('addArtifactView', 'POST', '/projects/{projectId}/artifact-views', 'API-PL-PROJECT', scope('task', 'write'), addArtifactView),
    r('removeArtifactView', 'DELETE', '/projects/{projectId}/artifact-views/{viewId}', 'API-PL-PROJECT', scope('task', 'write'), removeArtifactView),

    // ---------------------------------------------------------------- durable 工作流
    // 一个大任务拆成多个子任务，按依赖推进；跨人必须授权；推进幂等、可恢复。
    r('createWorkflow', 'POST', '/workflows', 'API-DURABLE', scope('task', 'write'),
      async (input) => {
        const body = cleanBody(input.body);
        requireString(body, 'title');
        const rawSteps = Array.isArray(body.steps) ? body.steps : [];
        if (rawSteps.length === 0) throw new RoamError('INVALID_ARGUMENT', 'steps 至少要有一个步骤');

        const steps: Array<{ stepId: string; name: string; dependsOn: string[]; assignee?: string; goal?: string }> = [];
        const seen = new Set<string>();
        for (const [index, raw] of rawSteps.entries()) {
          const item = (raw ?? {}) as Record<string, unknown>;
          const stepId = typeof item.stepId === 'string' && item.stepId.trim() ? item.stepId.trim() : `step${index + 1}`;
          if (seen.has(stepId)) throw new RoamError('INVALID_ARGUMENT', `步骤 id 重复：${stepId}`);
          seen.add(stepId);
          const dependsOn = Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : [];
          steps.push({
            stepId,
            name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : stepId,
            dependsOn,
            ...(typeof item.assignee === 'string' && item.assignee.trim() ? { assignee: item.assignee.trim() } : {}),
            ...(typeof item.goal === 'string' && item.goal.trim() ? { goal: item.goal.trim() } : {}),
          });
        }
        // 依赖必须存在，且不能成环（拓扑检查在这里做一次，运行时就不用再猜）
        for (const step of steps) {
          for (const dependency of step.dependsOn) {
            if (!seen.has(dependency)) throw new RoamError('INVALID_ARGUMENT', `${step.stepId} 依赖了不存在的步骤 ${dependency}`);
            if (dependency === step.stepId) throw new RoamError('INVALID_ARGUMENT', `${step.stepId} 不能依赖自己`);
          }
        }
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const byId = new Map(steps.map((step) => [step.stepId, step]));
        const walk = (stepId: string): void => {
          if (visited.has(stepId)) return;
          if (visiting.has(stepId)) throw new RoamError('INVALID_ARGUMENT', `步骤依赖成环：${stepId}`);
          visiting.add(stepId);
          for (const dependency of byId.get(stepId)?.dependsOn ?? []) walk(dependency);
          visiting.delete(stepId);
          visited.add(stepId);
        };
        for (const step of steps) walk(step.stepId);

        // 大任务本身也是一条任务：看板上要看得见，子任务挂在它下面
        const parentId = newId(tasks.prefix);
        const now = nowIso(input.deps);
        await input.deps.store.put({
          id: parentId,
          tenantId: input.ctx.tenantId,
          collection: tasks.collection,
          data: {
            taskId: parentId,
            title: String(body.title),
            ...(typeof body.goal === 'string' && body.goal.length > 0 ? { goal: body.goal } : {}),
            priority: priorityOf(body.priority),
            state: 'RUNNING',
            version: 1,
            tenantId: input.ctx.tenantId,
            contextId: `ctx_${newId('wf')}`,
            createdBy: input.ctx.principalId,
            owner: input.ctx.principalId,
            approval: 'none',
            source: input.ctx.channel ?? 'api',
            kind: 'workflow-parent',
            ...(input.ctx.deviceId ? { createdDeviceId: input.ctx.deviceId } : {}),
          },
        });

        const id = newId(workflows.prefix);
        const doc: WorkflowDoc & { parentTaskId: string } = {
          workflowId: id,
          parentTaskId: parentId,
          title: String(body.title),
          ...(typeof body.goal === 'string' && body.goal.length > 0 ? { goal: body.goal } : {}),
          state: 'RUNNING',
          policy: body.policy === 'failFast' || body.policy === 'any' ? body.policy : 'allSettled',
          authorization: {
            owner: input.ctx.principalId,
            allowed: Array.isArray((body.authorization as Record<string, unknown>)?.allowed)
              ? ((body.authorization as Record<string, unknown>).allowed as unknown[]).map(String)
              : Array.isArray(body.allowed)
                ? (body.allowed as unknown[]).map(String)
                : [],
            requireApproval: Boolean(
              (body.authorization as Record<string, unknown>)?.requireApproval ?? body.requireApproval ?? false,
            ),
            approvals: {},
          },
          restartLimit: Number.isFinite(Number(body.restartLimit)) ? Math.max(0, Number(body.restartLimit)) : 3,
          steps,
          stepStates: Object.fromEntries(steps.map((step) => [step.stepId, { status: 'PENDING', attempts: 0, restarts: 0 }])),
          createdAt: now,
          updatedAt: now,
        };
        const saved = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: workflows.collection,
          data: doc as unknown as Record<string, unknown>,
        });
        await appendAudit(input, { type: 'workflow', action: 'created', taskId: parentId, detail: { workflowId: id, steps: steps.length } });
        return { status: 201, data: present(saved) };
      }),

    r('getWorkflow', 'GET', '/workflows/{workflowId}', 'API-DURABLE', scope('task', 'read'),
      async (input) => ({ data: present(await load(input, workflows.collection, param(input, 'workflowId'))) })),

    r('listWorkflows', 'GET', '/workflows', 'API-DURABLE', scope('task', 'read'),
      listHandler(workflows.collection, { filterKeys: ['state'] })),

    r('tickWorkflow', 'POST', '/workflows/{workflowId}/tick', 'API-DURABLE', scope('task', 'write'),
      async (input) => {
        const id = param(input, 'workflowId');
        const doc = await load(input, workflows.collection, id);
        const workflow = doc.data as unknown as WorkflowDoc;
        // 任务的当前状态：引擎只读，不自己改任务
        const taskStates: Record<string, { state: string; updatedAt?: string }> = {};
        for (const state of Object.values(workflow.stepStates ?? {})) {
          if (!state.taskId) continue;
          const task = await input.deps.store.get(input.ctx.tenantId, tasks.collection, state.taskId);
          if (task) taskStates[state.taskId] = { state: String(task.data.state ?? 'QUEUED'), updatedAt: task.updatedAt };
        }
        const result = advanceWorkflow(workflow, { now: nowIso(input.deps), taskStates });
        const stepStates = result.stepStates;

        // 建任务（幂等：已有 taskId 的步骤不会走到这里）
        for (const item of result.create) {
          const childId = newId(tasks.prefix);
          await input.deps.store.put({
            id: childId,
            tenantId: input.ctx.tenantId,
            collection: tasks.collection,
            data: {
              taskId: childId,
              title: item.title,
              ...(item.goal ? { goal: item.goal } : {}),
              priority: 'normal',
              state: 'QUEUED',
              version: 1,
              tenantId: input.ctx.tenantId,
              contextId: `ctx_${newId('wf')}`,
              createdBy: input.ctx.principalId,
              owner: item.assignee,
              assignee: item.assignee,
              approval: 'none',
              source: input.ctx.channel ?? 'api',
              parentTaskId: (workflow as unknown as { parentTaskId?: string }).parentTaskId,
              workflowId: id,
              workflowStep: item.stepId,
            },
          });
          stepStates[item.stepId] = { ...stepStates[item.stepId], taskId: childId, status: 'RUNNING', attempts: (stepStates[item.stepId].attempts ?? 0) + 1, startedAt: nowIso(input.deps) };
        }
        // markRunning 但已有任务的步骤：只把状态推进到 RUNNING
        for (const stepId of result.markRunning) {
          if (stepStates[stepId].status === 'READY') {
            stepStates[stepId] = { ...stepStates[stepId], status: 'RUNNING', startedAt: stepStates[stepId].startedAt ?? nowIso(input.deps) };
          }
        }

        const next: Record<string, unknown> = {
          ...(doc.data as Record<string, unknown>),
          stepStates,
          updatedAt: nowIso(input.deps),
          ...(result.workflowState ? { state: result.workflowState } : {}),
        };
        const saved = await input.deps.store.put({ id, tenantId: input.ctx.tenantId, collection: workflows.collection, data: next });
        if (result.transitions.length > 0 || result.create.length > 0) {
          await appendAudit(input, {
            type: 'workflow',
            action: 'tick',
            taskId: (workflow as unknown as { parentTaskId?: string }).parentTaskId,
            detail: { workflowId: id, transitions: result.transitions, created: result.create.map((item) => item.stepId) },
          });
        }
        return { data: { ...present(saved), applied: result.transitions, created: result.create.map((item) => item.stepId) } };
      }),

    r('decideWorkflowStep', 'POST', '/workflows/{workflowId}/approve', 'API-DURABLE', scope('task', 'write'),
      async (input) => {
        const id = param(input, 'workflowId');
        const doc = await load(input, workflows.collection, id);
        const workflow = doc.data as unknown as WorkflowDoc;
        if (input.ctx.principalId !== workflow.authorization.owner) {
          throw new RoamError('PERMISSION_DENIED', '只有工作流所有者可以审批');
        }
        const body = cleanBody(input.body);
        requireString(body, 'principal');
        const principal = String(body.principal);
        const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
        const approvals = { ...workflow.authorization.approvals, [principal]: { decision, by: input.ctx.principalId, at: nowIso(input.deps), ...(typeof body.note === 'string' ? { note: body.note } : {}) } };
        const saved = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: workflows.collection,
          data: { ...(doc.data as Record<string, unknown>), authorization: { ...workflow.authorization, approvals }, updatedAt: nowIso(input.deps) },
        });
        await appendAudit(input, { type: 'workflow', action: 'approval', taskId: (workflow as unknown as { parentTaskId?: string }).parentTaskId, detail: { workflowId: id, principal, decision } });
        return { data: present(saved) };
      }),

    r('abortWorkflow', 'POST', '/workflows/{workflowId}/abort', 'API-DURABLE', scope('task', 'write'),
      async (input) => {
        const id = param(input, 'workflowId');
        const doc = await load(input, workflows.collection, id);
        const workflow = doc.data as unknown as WorkflowDoc;
        if (input.ctx.principalId !== workflow.authorization.owner) {
          throw new RoamError('PERMISSION_DENIED', '只有工作流所有者可以中止');
        }
        // 中止要连子任务一起收：否则父任务停了、子任务还在板上跑
        let cancelled = 0;
        for (const state of Object.values(workflow.stepStates ?? {})) {
          if (!state.taskId) continue;
          const task = await input.deps.store.get(input.ctx.tenantId, tasks.collection, state.taskId);
          if (!task) continue;
          const taskState = String(task.data.state ?? '');
          if (taskState === 'COMPLETED' || taskState === 'CANCELLED' || taskState === 'FAILED') continue;
          await input.deps.store.put({
            id: task.id,
            tenantId: input.ctx.tenantId,
            collection: tasks.collection,
            data: { ...(task.data as Record<string, unknown>), state: 'CANCELLED', version: Number(task.data.version ?? 1) + 1 },
          });
          cancelled += 1;
        }
        const parentId = (workflow as unknown as { parentTaskId?: string }).parentTaskId;
        if (parentId) {
          const parent = await input.deps.store.get(input.ctx.tenantId, tasks.collection, parentId);
          if (parent) {
            await input.deps.store.put({
              id: parent.id,
              tenantId: input.ctx.tenantId,
              collection: tasks.collection,
              data: { ...(parent.data as Record<string, unknown>), state: 'CANCELLED', version: Number(parent.data.version ?? 1) + 1 },
            });
          }
        }
        const saved = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: workflows.collection,
          data: { ...(doc.data as Record<string, unknown>), state: 'ABORTED', updatedAt: nowIso(input.deps) },
        });
        await appendAudit(input, { type: 'workflow', action: 'aborted', taskId: parentId, detail: { workflowId: id, cancelled } });
        return { data: { ...present(saved), cancelledTasks: cancelled } };
      }),

    // API-TS-BOARD —— 任务板的写面：建任务、按状态机推进。
    // 为什么需要：只读板子是"看板"，不是"任务板"——演示时要能当场新建、当场推进，
    // 否则观众只能看不能动。状态转换仍走 taskMachine，非法转换照旧被拒。
    r('createTask', 'POST', '/tasks', 'API-TS-BOARD', scope('task', 'write'),
      async (input) => {
        const body = cleanBody(input.body);
        requireString(body, 'title');
        // 任务在库里既要 id 也要 data.taskId：A2A 建的任务两个都有，
        // 面板与 GetTask 都按 taskId 认，缺了就会看到"空 id 的卡片"。
        const id = newId(tasks.prefix);
        // 任务可以挂到项目下：必须是该项目成员，否则"项目任务"就变成谁都能往里塞
        const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
        if (projectId.length > 0) {
          const role = await projectRoleOf(input, projectId, input.ctx.principalId);
          if (!role) throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员，不能往项目里建任务`, { projectId });
        }
        // 机器护栏：没勾的机器不能启线程（护栏在写入口，不靠提示词劝）
        const machineId = typeof body.machineId === 'string' ? body.machineId.trim() : '';
        if (projectId.length > 0 && machineId.length > 0) await assertMachineAllowed(input, projectId, machineId);
        // 线程模型策略：子线程不能绕过项目设置自己挑模型
        const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
        if (projectId.length > 0 && requestedModel.length > 0) await assertModelAllowed(input, projectId, requestedModel, typeof body.parentModel === 'string' ? body.parentModel : '');
        const parentTaskId = typeof body.parentTaskId === 'string' ? body.parentTaskId.trim() : '';
        if (parentTaskId.length > 0) await assertParentAcceptable(input, parentTaskId, id);
        const doc = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: tasks.collection,
          data: {
            title: String(body.title),
            ...(typeof body.goal === 'string' && body.goal.length > 0 ? { goal: body.goal } : {}),
            priority: priorityOf(body.priority),
            state: 'QUEUED',
            version: 1,
            taskId: id,
            ...(projectId.length > 0 ? { projectId } : {}),
            ...(machineId.length > 0 ? { machineId } : {}),
            ...(requestedModel.length > 0 ? { model: requestedModel } : {}),
            tenantId: input.ctx.tenantId,
            contextId:
              typeof body.contextId === 'string' && body.contextId.length > 0
                ? body.contextId
                : `ctx_${newId('board')}`,
            createdBy: input.ctx.principalId,
            // 来源必须落库：清理测试痕迹时只认这个字段，没有来源的一律当"来路不明"，永不删除
            source: input.ctx.channel ?? 'api',
            ...(body.source === undefined ? {} : { source: String(body.source) }),
            ...(input.ctx.deviceId ? { createdDeviceId: input.ctx.deviceId } : {}),
            // 归属人：同一 principal 的多台设备算同一个人，设备只记录"在哪台机器上发生"
            owner: input.ctx.principalId,
            approval: 'none',
            ...(parentTaskId.length > 0 ? { parentTaskId } : {}),
            ...(input.ctx.deviceId ? { deviceId: input.ctx.deviceId } : {}),
          },
        });
        await appendAudit(input, {
          type: 'task',
          action: 'created',
          taskId: id,
          detail: { state: 'QUEUED', parentTaskId: parentTaskId || null, title: String(body.title).slice(0, 120) },
        });
        return { status: 201, data: present(doc) };
      }),
    r('transitionTask', 'POST', '/tasks/{taskId}/transition', 'API-TS-BOARD', scope('task', 'write'),
      transitionHandler(tasks.collection, MACHINES.RootTask as Machine<string>, 'taskId')),

    // 认领：把"停在待办没人管"这件事收口。
    // 谁先认领谁做，认领即 QUEUED → RUNNING；两个人同时点，靠 version 乐观锁只让一个成功。
    r('claimTask', 'POST', '/tasks/{taskId}/claim', 'API-TS-BOARD', scope('task', 'write'),
      async (input) => {
        const taskId = param(input, 'taskId');
        const doc = await load(input, tasks.collection, taskId);
        return { data: present(await claimOne(input, doc)) };
      }),
    /**
     * 跨用户交接的审批。
     *
     * decision=request：非所有者发起"我想接这个任务"，写入 approval=pending。
     * decision=approve|reject：只有所有者能决定，写 approval=approved|rejected。
     * 认领时只认 approval=approved，所以"谁手快谁拿走"这条路被堵住了。
     */
    r('decideTaskApproval', 'POST', '/tasks/{taskId}/approval', 'API-TS-BOARD', scope('task', 'write'),
      async (input) => {
        const taskId = param(input, 'taskId');
        const body = cleanBody(input.body);
        const decision = String(body.decision ?? '').trim();
        const doc = await load(input, tasks.collection, taskId);
        const me = input.ctx.principalId;
        const owner = ownerOf(doc);
        const note = typeof body.note === 'string' ? body.note.slice(0, 500) : undefined;
        const now = nowIso(input.deps);

        if (decision === 'request') {
          if (owner.length > 0 && me === owner) {
            throw new RoamError('INVALID_ARGUMENT', '任务本来就是你的，不需要申请');
          }
          if (String(doc.data.state) !== 'QUEUED') {
            throw new RoamError('STATE_CONFLICT', `只有 QUEUED 的任务可以申请接手，当前 ${String(doc.data.state)}`);
          }
          if (approvalOf(doc) === 'approved') {
            throw new RoamError('STATE_CONFLICT', '已经批准过了，直接认领即可');
          }
          const updated = await input.deps.store.put({
            id: doc.id,
            tenantId: input.ctx.tenantId,
            collection: tasks.collection,
            expectedVersion: doc.version,
            data: {
              ...doc.data,
              approval: 'pending',
              requestedBy: me,
              requestedTo: owner,
              requestedAt: now,
              ...(input.ctx.deviceId ? { requestedDeviceId: input.ctx.deviceId } : {}),
              ...(note ? { requestNote: note } : {}),
            },
          });
          await appendAudit(input, {
            type: 'approval',
            action: 'requested',
            taskId,
            detail: { owner, note: note ?? null },
          });
          return { data: present(updated) };
        }

        if (decision === 'approve' || decision === 'reject') {
          if (owner.length > 0 && me !== owner) {
            throw new RoamError('PERMISSION_DENIED', `只有任务所有者 ${owner} 可以审批`);
          }
          if (approvalOf(doc) !== 'pending') {
            throw new RoamError('STATE_CONFLICT', `当前没有待审批的申请（approval=${approvalOf(doc)}）`);
          }
          const updated = await input.deps.store.put({
            id: doc.id,
            tenantId: input.ctx.tenantId,
            collection: tasks.collection,
            expectedVersion: doc.version,
            data: {
              ...doc.data,
              approval: decision === 'approve' ? 'approved' : 'rejected',
              approvedBy: me,
              approvedAt: now,
              ...(note ? { approvalNote: note } : {}),
            },
          });
          await appendAudit(input, {
            type: 'approval',
            action: decision === 'approve' ? 'approved' : 'rejected',
            taskId,
            detail: { owner, note: note ?? null },
          });
          return { data: present(updated) };
        }

        throw new RoamError('INVALID_ARGUMENT', 'decision 必须是 request / approve / reject');
      }),
    r('claimNextTask', 'POST', '/tasks/claim-next', 'API-TS-BOARD', scope('task', 'write'),
      async (input) => {
        // 先回收过期租约：不然"崩掉的那次认领"会把任务永久占住，后来者永远认领不到
        const requeued = await sweepExpiredLeases(input);
        // 只在自己租户里找最老的待认领任务；没有就 404，让调用方知道"现在没活"
        const result = await input.deps.store.list(input.ctx.tenantId, tasks.collection, {
          limit: 50,
          filter: { state: 'QUEUED' },
        });
        const candidates = result.items.sort((a, b) =>
          String(a.data.createdAt ?? '') < String(b.data.createdAt ?? '') ? -1 : 1,
        );
        for (const candidate of candidates) {
          if (typeof candidate.data.assignee === 'string' && candidate.data.assignee.length > 0) continue;
          // 别人名下且未获批的任务不自动摊派，避免"抢活"
          const candidateOwner = ownerOf(candidate);
          if (candidateOwner.length > 0 && candidateOwner !== input.ctx.principalId) {
            if (approvalOf(candidate) !== 'approved') continue;
          }
          try {
            return { data: { ...present(await claimOne(input, candidate)), requeued } };
          } catch (error) {
            // 被别人抢先：继续找下一个
            if (error instanceof RoamError && (error.code === 'STATE_CONFLICT' || error.code === 'POLICY_DENIED')) continue;
            throw error;
          }
        }
        throw new RoamError('RESOURCE_NOT_FOUND', `当前没有待认领的任务（本次回收了 ${requeued} 条过期租约）`);
      }),

    // API-TS-DEADLINE
    r('setTaskDeadline', 'PUT', '/tasks/{taskId}/deadline', 'API-TS-DEADLINE', scope('task', 'write'),
      async (input) => {
        const taskId = param(input, 'taskId');
        await load(input, tasks.collection, taskId);
        const body = cleanBody(input.body);
        const dueAt = requireString(body, 'dueAt');
        if (Number.isNaN(Date.parse(dueAt))) throw new RoamError('INVALID_ARGUMENT', 'dueAt 必须是 ISO 时间');
        const doc = await input.deps.store.put({
          id: taskId,
          tenantId: input.ctx.tenantId,
          collection: 'task_deadline',
          data: { ...body, taskId, dueAt, state: 'SCHEDULED' },
        });
        return { data: present(doc) };
      }),
    r('getTaskDeadline', 'GET', '/tasks/{taskId}/deadline', 'API-TS-DEADLINE', scope('task', 'read'),
      async (input) => ({ data: present(await load(input, 'task_deadline', param(input, 'taskId'))) })),
    r('cancelTaskDeadline', 'DELETE', '/tasks/{taskId}/deadline', 'API-TS-DEADLINE', scope('task', 'write'),
      async (input) => {
        const taskId = param(input, 'taskId');
        const doc = await load(input, 'task_deadline', taskId);
        const updated = await input.deps.store.put({
          id: taskId,
          tenantId: input.ctx.tenantId,
          collection: 'task_deadline',
          data: { ...doc.data, state: 'CANCELLED', cancelledAt: nowIso(input.deps) },
        });
        return { data: present(updated) };
      }),

    // 审计：谁在什么时候、通过哪个渠道、对哪个任务做了什么；带链校验
    r('listAuditEvents', 'GET', '/audit', 'API-TS-BOARD', scope('task', 'read'),
      async (input) => {
        const limit = Number(input.query.limit ?? undefined) || 200;
        const taskId = typeof input.query.taskId === 'string' && input.query.taskId.length > 0 ? input.query.taskId : undefined;
        // 先自愈（补齐"抢了 seq 没写成"的空洞），再校验，避免把可修的洞报成篡改
        const repair = await reconcileAudit(input);
        let all = await listAudit(input);
        // 超过保留期就先归档最老的，再从检查点往后校验
        const trim = await trimAndArchive(input, all);
        if (trim.trimmed > 0) all = await listAudit(input);
        const checkpoint = await readAuditCheckpoint(input);
        const wantArchiveCheck = ['true', '1', 'yes'].includes(String(input.query.verifyArchive ?? '').toLowerCase());
        const archiveIntegrity = wantArchiveCheck ? await verifyArchive(input) : undefined;
        const check = verifyAuditChain(all, checkpoint ? checkpoint.hash : 'genesis');
        const items = (taskId ? all.filter((doc) => String(doc.data.taskId ?? '') === taskId) : all).slice(-limit);
        return {
          data: {
            items: items.map((doc) => present(doc)),
            count: items.length,
            total: all.length,
            verified: check.verified,
            brokenAt: check.brokenAt,
            // 从哪一条起可校验：归档过的链只能从检查点往后验，这里如实说
            verifiedFrom: checkpoint ? checkpoint.seq + 1 : 1,
            ...(checkpoint
              ? {
                  archived: {
                    upToSeq: checkpoint.seq,
                    prunedUpTo: Number((await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id))?.data.prunedUpTo ?? 0) || 0,
                    prunedSegments: Number((await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id))?.data.prunedSegments ?? 0) || 0,
                    file: String((await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id))?.data.archiveFile ?? ''),
                    sha256: String((await input.deps.store.get(input.ctx.tenantId, auditCheckpoint.collection, auditCheckpoint.id))?.data.archiveSha256 ?? ''),
                  },
                }
              : {}),
            ...(trim.trimmed > 0 ? { retention: { trimmed: trim.trimmed, limit: auditRetentionLimit() } } : {}),
            ...(archiveIntegrity ? { archiveIntegrity } : {}),
            ...(repair.repaired > 0 || repair.action !== 'aligned'
              ? { reconciliation: { action: repair.action, repaired: repair.repaired } }
              : {}),
          },
        };
      }),

    // 任务讨论：只追加，任何人都能补一条，但改不了别人的
    r('appendTaskDiscussion', 'POST', '/tasks/{taskId}/discussion', 'API-TS-BOARD', scope('task', 'write'), appendTaskDiscussion),
    r('listTaskDiscussion', 'GET', '/tasks/{taskId}/discussion', 'API-TS-BOARD', scope('task', 'read'),
      async (input) => {
        const taskId = param(input, 'taskId');
        await load(input, tasks.collection, taskId);
        const result = await input.deps.store.list(input.ctx.tenantId, discussions.collection, {
          limit: Number(input.query.limit ?? undefined) || 200,
          filter: { taskId },
        });
        const items = result.items
          .slice()
          .sort((a, b) => {
            const left = Number(a.data.seq) || 0;
            const right = Number(b.data.seq) || 0;
            if (left !== right) return left - right;
            return String(a.id) < String(b.id) ? -1 : 1;
          })
          .map(present);
        const decorated = decorateCorrections(items as Array<Record<string, unknown>>);
        const correctionCount = decorated.filter((item) => item.correctsSeq !== undefined).length;
        const contested = decorated.filter((item) => Array.isArray(item.correctedBy) && item.correctedBy.length > 1).length;
        return {
          data: {
            items: decorated,
            taskId,
            count: decorated.length,
            correctionCount,
            // 被多个更正同时指着的条目数：客户端据此提示"存在多个更正版本"
            contested,
          },
        };
      }),

    // API-PL-CONFIG：项目配置文档 + preset 包导出（D2）
    r('getProjectConfig', 'GET', '/projects/{projectId}/config', 'API-PL-CONFIG', scope('task', 'read'), getProjectConfig),
    r('updateProjectConfig', 'PUT', '/projects/{projectId}/config', 'API-PL-CONFIG', scope('task', 'write'), updateProjectConfig),

    // 项目上下文（Contexе）：instructions 只有人能改，memory 谁都能改，pins 只登记不复制
    r('getProjectContext', 'GET', '/projects/{projectId}/context', 'API-PL-CONFIG', scope('task', 'read'), getProjectContext),
    r('listProjectMemory', 'GET', '/projects/{projectId}/memory', 'API-PL-CONFIG', scope('task', 'read'), listProjectMemory),
    r('addProjectMemory', 'POST', '/projects/{projectId}/memory', 'API-PL-CONFIG', scope('task', 'write'), addProjectMemory),
    r('editProjectMemory', 'PATCH', '/projects/{projectId}/memory/{memoryId}', 'API-PL-CONFIG', scope('task', 'write'), editProjectMemory),
    r('deleteProjectMemory', 'DELETE', '/projects/{projectId}/memory/{memoryId}', 'API-PL-CONFIG', scope('task', 'write'), deleteProjectMemory),
    r('listProjectPins', 'GET', '/projects/{projectId}/pins', 'API-PL-CONFIG', scope('task', 'read'), listProjectPins),
    r('addProjectPin', 'POST', '/projects/{projectId}/pins', 'API-PL-CONFIG', scope('task', 'write'), addProjectPin),
    r('removeProjectPin', 'DELETE', '/projects/{projectId}/pins/{pinId}', 'API-PL-CONFIG', scope('task', 'write'), removeProjectPin),
    r('exportPresetPackage', 'GET', '/projects/{projectId}/preset-package', 'API-PL-CONFIG', scope('task', 'read'), exportPresetPackage),

    // API-PL-HANDOFF：接力包 + 分享链接（D6）
    r('exportHandoffPackage', 'GET', '/tasks/{taskId}/handoff-package', 'API-PL-HANDOFF', scope('task', 'read'), exportHandoffPackage),
    r('createShareLink', 'POST', '/tasks/{taskId}/share-links', 'API-PL-HANDOFF', scope('task', 'write'), createShareLink),
    r('revokeShareLink', 'POST', '/share-links/{shareId}/revoke', 'API-PL-HANDOFF', scope('task', 'write'), revokeShareLink),
  r('hideShareComment', 'POST', '/share-links/{shareId}/comments/{commentId}/hide', 'API-PL-HANDOFF', scope('task', 'write'), hideShareComment),

    // API-PL-USAGE：成本归集（只收 token 计数，不收内容）
    r('recordUsage', 'POST', '/usage/records', 'API-PL-USAGE', scope('task', 'write'), recordUsage),
    r('getUsageSummary', 'GET', '/usage/summary', 'API-PL-USAGE', scope('task', 'read'), getUsageSummary),
    r('exportUsage', 'GET', '/usage/export', 'API-PL-USAGE', scope('task', 'read'), exportUsage),
    r('setUsageQuota', 'POST', '/usage/quota', 'API-PL-USAGE', scope('task', 'write'), setUsageQuota),

    // API-PL-FEED：三路动态 + 未读汇总 + 水印
    r('listFeed', 'GET', '/feed', 'API-PL-FEED', scope('task', 'read'), listFeed),
    r('getFeedUnread', 'GET', '/feed/unread', 'API-PL-FEED', scope('task', 'read'), getFeedUnread),
    r('markFeedRead', 'POST', '/feed/read', 'API-PL-FEED', scope('task', 'write'), markFeedRead),

    // API-PL-PLAN：任务计划项（待办 / 处理人 / 起止 / 状态）
    r('createPlanItem', 'POST', '/tasks/{taskId}/plan-items', 'API-PL-PLAN', scope('task', 'write'), createPlanItem),
    r('listTaskPlanItems', 'GET', '/tasks/{taskId}/plan-items', 'API-PL-PLAN', scope('task', 'read'), listTaskPlanItems),
    r('listProjectPlanItems', 'GET', '/projects/{projectId}/plan-items', 'API-PL-PLAN', scope('task', 'read'), listProjectPlanItems),
    r('updatePlanItemStatus', 'POST', '/plan-items/{planItemId}/status', 'API-PL-PLAN', scope('task', 'write'), updatePlanItemStatus),
    r('updatePlanItem', 'POST', '/plan-items/{planItemId}', 'API-PL-PLAN', scope('task', 'write'), updatePlanItem),
    r('deletePlanItem', 'POST', '/plan-items/{planItemId}/delete', 'API-PL-PLAN', scope('task', 'write'), deletePlanItem),

    // API-PL-ASSET：项目资产库（配额 + 版本）
    r('createAsset', 'POST', '/projects/{projectId}/assets', 'API-PL-ASSET', scope('task', 'write'), createAsset),
    r('listAssets', 'GET', '/projects/{projectId}/assets', 'API-PL-ASSET', scope('task', 'read'), listAssets),
    r('getAsset', 'GET', '/projects/{projectId}/assets/{assetId}', 'API-PL-ASSET', scope('task', 'read'), getAsset),
    r('addAssetVersion', 'POST', '/projects/{projectId}/assets/{assetId}/versions', 'API-PL-ASSET', scope('task', 'write'), addAssetVersion),
    r('deleteAsset', 'POST', '/projects/{projectId}/assets/{assetId}/delete', 'API-PL-ASSET', scope('task', 'write'), deleteAsset),
    r('getProjectUsage', 'GET', '/projects/{projectId}/usage', 'API-PL-ASSET', scope('task', 'read'), getProjectUsage),
  // 项目里谁花了多少 token（D10：这个项目花了多少、谁花的）
  r('getProjectTokenUsage', 'GET', '/projects/{projectId}/token-usage', 'API-PL-USAGE', scope('task', 'read'), getProjectTokenUsage),
  // 项目里最近的预算拦截（D10：解释「为什么这次没跑成」）
  r('listProjectBudgetBlocks', 'GET', '/projects/{projectId}/budget-blocks', 'API-PL-USAGE', scope('task', 'read'), listProjectBudgetBlocks),
  r('getProjectUsageTrend', 'GET', '/projects/{projectId}/usage-trend', 'API-PL-USAGE', scope('task', 'read'), getProjectUsageTrend),

  // API-PL-NOTIFY：按人的站内通知（D8：关掉页面也知道发生了什么）
  r('listNotifications', 'GET', '/notifications', 'API-PL-NOTIFY', scope('task', 'read'), listNotifications),
  r('readNotification', 'POST', '/notifications/{notifyId}/read', 'API-PL-NOTIFY', scope('task', 'write'), readNotification),
  r('readAllNotifications', 'POST', '/notifications/read-all', 'API-PL-NOTIFY', scope('task', 'write'), readAllNotifications),
  // API-PL-NOTIFY：出站推送（钉钉/企微/自建 webhook）
  r('listPushChannels', 'GET', '/projects/{projectId}/push-channels', 'API-PL-NOTIFY', scope('task', 'read'), listPushChannels),
  r('createPushChannel', 'POST', '/projects/{projectId}/push-channels', 'API-PL-NOTIFY', scope('task', 'write'), createPushChannel),
  r('testPushChannel', 'POST', '/projects/{projectId}/push-channels/{channelId}/test', 'API-PL-NOTIFY', scope('task', 'write'), testPushChannel),
  r('listPushDeliveries', 'GET', '/projects/{projectId}/push-deliveries', 'API-PL-NOTIFY', scope('task', 'read'), listPushDeliveries),

    // API-PL-PROJECT：项目容器 + 成员与邀请 + 角色（D1/D3/D4）
    r('createProject', 'POST', '/projects', 'API-PL-PROJECT', scope('task', 'write'), createProject),
    r('listProjectSpaces', 'GET', '/project-spaces', 'API-PL-PROJECT', scope('task', 'read'), listProjectSpaces as never),
  r('createProjectSpace', 'POST', '/project-spaces', 'API-PL-PROJECT', scope('task', 'write'), createProjectSpace as never),
  r('addProjectMemberDirect', 'POST', '/projects/{projectId}/members', 'API-PL-PROJECT', scope('task', 'write'), addProjectMemberDirect as never),
  r('listProjects', 'GET', '/projects', 'API-PL-PROJECT', scope('task', 'read'), listProjects),
    r('getProject', 'GET', '/projects/{projectId}', 'API-PL-PROJECT', scope('task', 'read'), getProject),
    r('listProjectMembers', 'GET', '/projects/{projectId}/members', 'API-PL-PROJECT', scope('task', 'read'), listProjectMembers),
    r('listProjectInvites', 'GET', '/projects/{projectId}/invites', 'API-PL-PROJECT', scope('task', 'read'), listProjectInvites as never),
  r('createProjectInvite', 'POST', '/projects/{projectId}/invites', 'API-PL-PROJECT', scope('task', 'write'), createProjectInvite),
    r('applyProjectInviteByToken', 'POST', '/project-invites/apply', 'API-PL-PROJECT', scope('task', 'write'), applyProjectInviteByToken as never),
  r('applyProjectInvite', 'POST', '/project-invites/{inviteId}/apply', 'API-PL-PROJECT', scope('task', 'write'), applyProjectInvite),
    r('decideProjectInvite', 'POST', '/project-invites/{inviteId}/decide', 'API-PL-PROJECT', scope('task', 'write'), decideProjectInvite),
    r('changeMemberRole', 'POST', '/projects/{projectId}/members/{principalId}/role', 'API-PL-PROJECT', scope('task', 'write'), changeMemberRole),
    r('removeMember', 'POST', '/projects/{projectId}/members/{principalId}/remove', 'API-PL-PROJECT', scope('task', 'write'), removeMember),
    r('listProjectActivity', 'GET', '/projects/{projectId}/activity', 'API-PL-PROJECT', scope('task', 'read'), listProjectActivity),

    // API-TS-CONTINUITY：执行过程（事件流）+ 产物 + 断点
    r('appendTaskEvents', 'POST', '/tasks/{taskId}/events', 'API-TS-CONTINUITY', scope('task', 'write'), appendTaskEvents),
    r('listTaskEvents', 'GET', '/tasks/{taskId}/events', 'API-TS-CONTINUITY', scope('task', 'read'), listTaskEvents),
    r('uploadTaskArtifact', 'POST', '/tasks/{taskId}/artifacts', 'API-TS-CONTINUITY', scope('task', 'write'), uploadTaskArtifact),
    r('listTaskArtifacts', 'GET', '/tasks/{taskId}/artifacts', 'API-TS-CONTINUITY', scope('task', 'read'), listTaskArtifacts),
    r('downloadTaskArtifact', 'GET', '/tasks/{taskId}/artifacts/{artifactId}', 'API-TS-CONTINUITY', scope('task', 'read'), downloadTaskArtifact),
    r('putTaskCheckpoint', 'POST', '/tasks/{taskId}/checkpoint', 'API-TS-CONTINUITY', scope('task', 'write'), putTaskCheckpoint),

    // API-TS-RETRY
    r('retryTask', 'POST', '/tasks/{taskId}/retry', 'API-TS-RETRY', scope('task', 'write'), retryTask),
    r('listTaskAttempts', 'GET', '/tasks/{taskId}/attempts', 'API-TS-RETRY', scope('task', 'read'),
      async (input) => {
        const result = await input.deps.store.list(input.ctx.tenantId, attempts.collection, {
          limit: 100,
          filter: { taskId: param(input, 'taskId') },
        });
        return { data: { items: result.items.map(present) } };
      }),

    // API-TS-SIDEEFFECT
    r('recordSideEffectIntent', 'POST', '/tasks/{taskId}/side-effects', 'API-TS-SIDEEFFECT', scope('task', 'write'), recordSideEffectIntent),
    r('getSideEffect', 'GET', '/tasks/{taskId}/side-effects/{sideEffectId}', 'API-TS-SIDEEFFECT', scope('task', 'read'),
      getHandler(sideEffects.collection, 'sideEffectId')),
    r('reconcileSideEffect', 'POST', '/tasks/{taskId}/side-effects/{sideEffectId}/reconcile', 'API-TS-SIDEEFFECT', scope('task', 'write'),
      reconcileSideEffect),

    // API-MB-003 / MB-004
    r('respondToInteraction', 'POST', '/interactions/{requestId}/respond', 'API-MB-003', scope('interaction', 'write'), respondToInteraction),
    r('authorizeInteractionOperation', 'POST', '/interactions/{requestId}/authorize', 'API-MB-004', scope('interaction', 'write'), authorizeInteractionOperation),

    // API-MOBILE-MEDIA
    r('createMediaUploadSession', 'POST', '/media/upload-sessions', 'API-MOBILE-MEDIA', scope('media', 'write'),
      createHandler({ ...media, status: 201, defaults: { state: 'CREATED', uploadedChunks: [] } })),
    r('putMediaChunk', 'PUT', '/media/upload-sessions/{uploadSessionId}/chunks/{chunkIndex}', 'API-MOBILE-MEDIA', scope('media', 'write'),
      async (input) => {
        const id = param(input, 'uploadSessionId');
        const doc = await load(input, media.collection, id);
        if (doc.data.state !== 'CREATED' && doc.data.state !== 'UPLOADING') {
          throw new RoamError('STATE_CONFLICT', `上传会话状态为 ${String(doc.data.state)}，不接受分片`);
        }
        const chunks = new Set<string>(Array.isArray(doc.data.uploadedChunks) ? (doc.data.uploadedChunks as string[]) : []);
        chunks.add(param(input, 'chunkIndex'));
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: media.collection,
          data: { ...doc.data, state: 'UPLOADING', uploadedChunks: [...chunks] },
        });
        return { status: 204, data: { id, uploadedChunks: (updated.data.uploadedChunks as string[]).length } };
      }),
    r('completeMediaUpload', 'POST', '/media/upload-sessions/{uploadSessionId}/complete', 'API-MOBILE-MEDIA', scope('media', 'write'),
      async (input) => {
        const id = param(input, 'uploadSessionId');
        const doc = await load(input, media.collection, id);

        // 分片没传齐就不许进扫描：否则"完成"变成一句空话，扫描器会拿到残缺文件
        const total = Number(doc.data.totalChunks ?? 0);
        const uploaded = Array.isArray(doc.data.uploadedChunks) ? (doc.data.uploadedChunks as unknown[]).length : 0;
        if (total > 0 && uploaded < total) {
          throw new RoamError('STATE_CONFLICT', `还有 ${total - uploaded} 个分片未上传（${uploaded}/${total}）`);
        }
        if (doc.data.state === 'EXPIRED' || doc.data.state === 'CANCELLED') {
          throw new RoamError('STATE_CONFLICT', `上传会话已结束：${String(doc.data.state)}`);
        }

        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: media.collection,
          data: { ...doc.data, state: 'SCANNING', completedAt: nowIso(input.deps) },
        });
        return { data: { mediaId: id, state: updated.data.state, scanExpected: true, chunks: uploaded } };
      }),
    r('cancelMediaUpload', 'DELETE', '/media/upload-sessions/{uploadSessionId}', 'API-MOBILE-MEDIA', scope('media', 'write'),
      async (input) => {
        const id = param(input, 'uploadSessionId');
        const doc = await load(input, media.collection, id);
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: media.collection,
          data: { ...doc.data, state: 'EXPIRED', cancelledAt: nowIso(input.deps) },
        });
        return { data: { mediaId: id, state: updated.data.state } };
      }),
    r('getMediaStatus', 'GET', '/media/{mediaId}', 'API-MOBILE-MEDIA', scope('media', 'read'), getHandler(media.collection, 'mediaId')),
    r('previewMedia', 'GET', '/media/{mediaId}/preview', 'API-MOBILE-MEDIA', scope('media', 'read'),
      async (input) => {
        const doc = await load(input, media.collection, param(input, 'mediaId'));
        if (doc.data.state !== 'AVAILABLE') {
          throw new RoamError('POLICY_DENIED', '媒体尚未通过扫描，不可预览', { state: doc.data.state });
        }
        return { data: { mediaId: doc.id, previewUrl: `roam://media/${doc.id}/preview`, expiresInSeconds: 300 } };
      }),

    // API-NT-SUBSCRIPTION
    r('createNotificationSubscription', 'POST', '/notification-subscriptions', 'API-NT-SUBSCRIPTION', scope('notification', 'write'),
      createHandler({ ...subscriptions, status: 201, defaults: { state: 'ACTIVE', principalId: '' }, decorate: (_b, i) => ({ principalId: i.ctx.principalId }) })),
    r('listNotificationSubscriptions', 'GET', '/notification-subscriptions', 'API-NT-SUBSCRIPTION', scope('notification', 'read'),
      listHandler(subscriptions.collection, { filterKeys: ['state'] })),
    r('updateNotificationSubscription', 'PATCH', '/notification-subscriptions/{subscriptionId}', 'API-NT-SUBSCRIPTION', scope('notification', 'write'),
      patchHandler(subscriptions.collection, 'subscriptionId')),
    r('deleteNotificationSubscription', 'DELETE', '/notification-subscriptions/{subscriptionId}', 'API-NT-SUBSCRIPTION', scope('notification', 'write'),
      deleteHandler(subscriptions.collection, 'subscriptionId')),
    r('scheduleNotificationReminder', 'POST', '/notification-reminders', 'API-NT-SUBSCRIPTION', scope('notification', 'write'),
      createHandler({ ...reminders, required: ['dueAt'], status: 201, defaults: { state: 'SCHEDULED' } })),
    r('getNotificationReminder', 'GET', '/notification-reminders/{reminderId}', 'API-NT-SUBSCRIPTION', scope('notification', 'read'),
      getHandler(reminders.collection, 'reminderId')),
    r('cancelNotificationReminder', 'DELETE', '/notification-reminders/{reminderId}', 'API-NT-SUBSCRIPTION', scope('notification', 'write'),
      async (input) => {
        const id = param(input, 'reminderId');
        const doc = await load(input, reminders.collection, id);
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: reminders.collection,
          data: { ...doc.data, state: 'CANCELLED', cancelledAt: nowIso(input.deps) },
        });
        return { data: present(updated) };
      }),

    // API-SG-CREDENTIAL
    r('issueCredentialLease', 'POST', '/credential-broker/leases', 'API-SG-CREDENTIAL', scope('security', 'write'), issueCredentialLease),
    r('refreshCredentialLease', 'POST', '/credential-broker/leases/{leaseId}/refresh', 'API-SG-CREDENTIAL', scope('security', 'write'),
      async (input) => {
        const id = param(input, 'leaseId');
        const doc = await load(input, leases.collection, id);
        if (doc.data.state === 'REVOKED') throw new RoamError('POLICY_DENIED', '租约已撤销，不能续期');
        const ttl = Number((input.body as Record<string, any>)?.ttlSeconds ?? 900);
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: leases.collection,
          data: {
            ...doc.data,
            state: 'ACTIVE',
            expiresAt: new Date(input.deps.clock.nowMs() + ttl * 1000).toISOString(),
            refreshedAt: nowIso(input.deps),
          },
        });
        return { data: present(updated) };
      }),
    r('revokeCredentialLease', 'DELETE', '/credential-broker/leases/{leaseId}', 'API-SG-CREDENTIAL', scope('security', 'write'),
      async (input) => {
        const id = param(input, 'leaseId');
        const doc = await load(input, leases.collection, id);
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: leases.collection,
          data: { ...doc.data, state: 'REVOKED', revokedAt: nowIso(input.deps) },
        });
        return { data: present(updated) };
      }),

    // API-SG-DEVICE
    r('registerDevice', 'POST', '/devices/registrations', 'API-SG-DEVICE', scope('security', 'write'),
      createHandler({ ...devices, required: ['platform'], status: 201, defaults: { state: 'PENDING_ATTESTATION', riskLevel: 'UNKNOWN' } })),
    r('listPrincipalDevices', 'GET', '/devices', 'API-SG-DEVICE', scope('security', 'read'),
      listHandler(devices.collection, { filterKeys: ['state'] })),
    r('revokeDevice', 'POST', '/devices/{deviceId}/revoke', 'API-SG-DEVICE', scope('security', 'write'),
      async (input) => {
        const id = param(input, 'deviceId');
        const doc = await load(input, devices.collection, id);
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: devices.collection,
          data: { ...doc.data, state: 'REVOKED', revokedAt: nowIso(input.deps) },
        });
        return { data: present(updated) };
      }),
    r('evaluateDeviceRisk', 'POST', '/devices/{deviceId}/risk-evaluations', 'API-SG-DEVICE', scope('security', 'write'), evaluateDeviceRisk),

    // API-SG-POLICY-ADMIN
    r('createPolicy', 'POST', '/policies', 'API-SG-POLICY-ADMIN', scope('security', 'write'),
      createHandler({ ...policies, required: ['name'], status: 201, defaults: { versions: [], activeVersion: 0 } })),
    r('listPolicyVersions', 'GET', '/policies/{policyId}/versions', 'API-SG-POLICY-ADMIN', scope('security', 'read'),
      async (input) => {
        const doc = await load(input, policies.collection, param(input, 'policyId'));
        return { data: { policyId: doc.id, versions: doc.data.versions ?? [], activeVersion: doc.data.activeVersion ?? 0 } };
      }),
    r('publishPolicy', 'POST', '/policies/{policyId}/publish', 'API-SG-POLICY-ADMIN', scope('security', 'write'), publishPolicy),
    r('rollbackPolicy', 'POST', '/policies/{policyId}/rollback', 'API-SG-POLICY-ADMIN', scope('security', 'write'), rollbackPolicy),
    r('simulatePolicy', 'POST', '/policies/{policyId}/simulate', 'API-SG-POLICY-ADMIN', scope('security', 'write'), simulatePolicy),
    r('validatePolicy', 'POST', '/policies/{policyId}/validate', 'API-SG-POLICY-ADMIN', scope('security', 'read'), validatePolicy),

    // API-RM-FS
    r('listHostFiles', 'GET', '/hosts/{hostId}/files', 'API-RM-FS', scope('host', 'read'), listHostFiles),
    r('downloadHostFile', 'GET', '/hosts/{hostId}/files/{fileId}/download', 'API-RM-FS', scope('host', 'read'), downloadHostFile),
    r('createHostFileTransfer', 'POST', '/hosts/{hostId}/file-transfers', 'API-RM-FS', scope('host', 'write'),
      async (input) => {
        const hostId = param(input, 'hostId');
        await load(input, hosts.collection, hostId);
        const doc = await input.deps.store.put({
          id: newId(fileTransfers.prefix),
          tenantId: input.ctx.tenantId,
          collection: fileTransfers.collection,
          data: { ...cleanBody(input.body), hostId, state: 'CREATED', chunks: [] },
        });
        return { status: 201, data: present(doc) };
      }),
    r('putHostFileChunk', 'PUT', '/hosts/{hostId}/file-transfers/{transferId}/chunks/{chunkIndex}', 'API-RM-FS', scope('host', 'write'),
      async (input) => {
        const id = param(input, 'transferId');
        const doc = await load(input, fileTransfers.collection, id);
        const chunks = new Set<string>(Array.isArray(doc.data.chunks) ? (doc.data.chunks as string[]) : []);
        chunks.add(param(input, 'chunkIndex'));
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: fileTransfers.collection,
          data: { ...doc.data, state: 'TRANSFERRING', chunks: [...chunks] },
        });
        return { status: 204, data: { transferId: id, chunks: (updated.data.chunks as string[]).length } };
      }),
    r('completeHostFileTransfer', 'POST', '/hosts/{hostId}/file-transfers/{transferId}/complete', 'API-RM-FS', scope('host', 'write'),
      async (input) => {
        const id = param(input, 'transferId');
        const doc = await load(input, fileTransfers.collection, id);
        const updated = await input.deps.store.put({
          id,
          tenantId: input.ctx.tenantId,
          collection: fileTransfers.collection,
          data: { ...doc.data, state: 'COMPLETED', completedAt: nowIso(input.deps) },
        });
        return { data: present(updated) };
      }),

    // API-RM-PTY
    r('createRemoteTerminal', 'POST', '/hosts/{hostId}/terminals', 'API-RM-PTY', scope('host', 'write'), createRemoteTerminal),
    r('closeRemoteTerminal', 'DELETE', '/terminals/{terminalId}', 'API-RM-PTY', scope('host', 'write'), closeRemoteTerminal),

    // API-RM-TELEMETRY
    r('queryRuntimeTelemetry', 'GET', '/runtimes/{runtimeId}/telemetry', 'API-RM-TELEMETRY', scope('host', 'read'), queryRuntimeTelemetry),

    // API-PL-UI
    r('registerWidgetSchema', 'POST', '/ui/widget-schemas', 'API-PL-UI', scope('ui', 'write'),
      createHandler({ ...uiSchemas, required: ['name'], status: 201, defaults: { published: false } })),
    r('getWidgetSchema', 'GET', '/ui/widget-schemas/{schemaId}', 'API-PL-UI', scope('ui', 'read'),
      getHandler(uiSchemas.collection, 'schemaId')),
    r('publishWidgetSchema', 'POST', '/ui/widget-schemas/{schemaId}/publish', 'API-PL-UI', scope('ui', 'write'), publishWidgetSchema),
    r('getSessionUiState', 'GET', '/sessions/{sessionId}/ui-state', 'API-PL-UI', scope('ui', 'read'), getSessionUiState),
    r('patchSessionUiState', 'PATCH', '/sessions/{sessionId}/ui-state', 'API-PL-UI', scope('ui', 'write'), patchSessionUiState),
    r('getWorkspaceLayout', 'GET', '/workspaces/{workspaceId}/layouts/{layoutId}', 'API-PL-UI', scope('ui', 'read'), getWorkspaceLayout),
    r('putWorkspaceLayout', 'PUT', '/workspaces/{workspaceId}/layouts/{layoutId}', 'API-PL-UI', scope('ui', 'write'), putWorkspaceLayout),

    // API-BPM-ADAPTER
    r('receiveBpmCallback', 'POST', '/integrations/bpm/callback', 'API-BPM-ADAPTER', scope('integration', 'write'), receiveBpmCallback),
  ];
}

/** 供测试与文档使用：把 RouteSpec 转成运行时 Route */
export function toRuntimeRoute(spec: RouteSpec): Route {
  return {
    operationId: spec.operationId,
    method: spec.method,
    path: spec.path,
    contract: spec.contract,
    scopes: spec.scopes,
    public: spec.public,
    handler: spec.handler,
  };
}
