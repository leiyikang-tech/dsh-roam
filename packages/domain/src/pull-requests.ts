/**
 * Pull requests：只在"真的需要人看"的时候唤醒线程。
 *
 * 对应 pi-roam-projects 的 PR 监视。它的规则是从踩坑里长出来的，我们照抄结论：
 *
 *   1. 定时轮询（Pi 是 2 分钟一次），但**绝大多数轮询不该叫醒任何人**；
 *   2. 只有三种事值得唤醒：检查失败、有冲突、有新评审；
 *   3. 唤醒**有次数上限**（检查 5 次 / 评审 20 次）——同一个坏检查刷 30 遍没有信息量；
 *   4. **绝不搬运评论正文**：权限边界在 PR 那边，把评论内容抄进我们的库等于绕过去；
 *   5. 连续约 2 小时读不到 PR（没权限/PR 没了）就**停下来**，不要一直敲。
 *
 * 判断逻辑抽成纯函数 `wakeDecision`：这是整个功能里唯一"有判断"的地方，
 * 它错了后面全错，所以它必须能脱离 HTTP 被单测。
 */

import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';
import { notify } from './notifications.ts';

export const pullRequests = { collection: 'pull_request', prefix: 'prq' };

const MAX_CHECK_WAKES = 5;
const MAX_REVIEW_WAKES = 20;
const POLL_SECONDS = 120;
const STALL_AFTER_MS = 2 * 60 * 60 * 1000;

const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const newId = (prefix: string): string => `${prefix}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`;

export type WakeReason = 'check_failed' | 'conflict' | 'new_review' | null;

export interface PollFacts {
  /** 上一次看到的 head sha（同一个 sha 的同一结论不重复唤醒） */
  lastWakeSha: string;
  lastCheckConclusion: string;
  /** 这一轮看到的事实 */
  headSha: string;
  checkConclusion: string;
  conflict: boolean;
  /** 本轮新增的评审条数（只数数量，不存正文） */
  newReviews: number;
  checkWakes: number;
  reviewWakes: number;
  /** 线程已经消掉就不要叫醒 */
  resolved: boolean;
  /** 读不到 PR 的起始时刻（ISO），没读过就是空 */
  unreadableSince: string;
  nowMs: number;
}

export interface WakeResult {
  wake: boolean;
  reason: WakeReason;
  /** 给任务线程写的一句话（只有真的唤醒才有） */
  line: string;
  /** 为什么没唤醒；唤醒时为空 */
  skip: 'resolved' | 'unchanged' | 'check_capped' | 'review_capped' | 'stalled' | null;
  /** 2 小时读不到就停 */
  stalled: boolean;
}

/**
 * 纯函数：给定事实，决定要不要叫醒、为什么。
 *
 * 顺序很重要：先看"该不该"（消掉/读不到），再看"有没有新信息"（sha 变没变），
 * 最后才看"额度用完没"。反过来会把"额度用完"记成"没有新信息"，日志就骗人了。
 */
export function wakeDecision(facts: PollFacts): WakeResult {
  const unreadableMs = facts.unreadableSince ? facts.nowMs - Date.parse(facts.unreadableSince) : 0;
  const stalled = Boolean(facts.unreadableSince) && unreadableMs >= STALL_AFTER_MS;

  if (facts.resolved) return { wake: false, reason: null, line: '', skip: 'resolved', stalled };
  if (stalled) return { wake: false, reason: null, line: '', skip: 'stalled', stalled: true };

  const checkChanged = facts.headSha !== facts.lastWakeSha || facts.checkConclusion !== facts.lastCheckConclusion;

  if (facts.checkConclusion === 'failure') {
    if (!checkChanged) return { wake: false, reason: null, line: '', skip: 'unchanged', stalled };
    if (facts.checkWakes >= MAX_CHECK_WAKES) return { wake: false, reason: null, line: '', skip: 'check_capped', stalled };
    return {
      wake: true,
      reason: 'check_failed',
      line: `PR 检查失败（${facts.headSha.slice(0, 7)}），需要你看一眼`,
      skip: null,
      stalled,
    };
  }

  if (facts.conflict) {
    if (!checkChanged) return { wake: false, reason: null, line: '', skip: 'unchanged', stalled };
    if (facts.checkWakes >= MAX_CHECK_WAKES) return { wake: false, reason: null, line: '', skip: 'check_capped', stalled };
    return {
      wake: true,
      reason: 'conflict',
      line: `PR 有冲突（${facts.headSha.slice(0, 7)}），需要你先解决`,
      skip: null,
      stalled,
    };
  }

  if (facts.newReviews > 0) {
    if (facts.reviewWakes >= MAX_REVIEW_WAKES) return { wake: false, reason: null, line: '', skip: 'review_capped', stalled };
    return {
      wake: true,
      reason: 'new_review',
      line: `PR 有 ${facts.newReviews} 条新评审`,
      skip: null,
      stalled,
    };
  }

  return { wake: false, reason: null, line: '', skip: 'unchanged', stalled };
}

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
  const listed = await input.deps.store.list(input.ctx.tenantId, pullRequests.collection, { limit: 300 });
  return listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId) === projectId && !row.deletedAt);
}

/** 列表视图：把"要不要唤醒/额度还剩多少/停了没"都算好 */
function viewOf(row: Record<string, unknown>, nowMs: number): Record<string, unknown> {
  const unreadableSince = String(row.unreadableSince ?? '');
  const stalled = Boolean(unreadableSince) && nowMs - Date.parse(unreadableSince) >= STALL_AFTER_MS;
  const lastPolledAt = String(row.lastPolledAt ?? '');
  const dueInSeconds = lastPolledAt
    ? Math.max(0, POLL_SECONDS - Math.round((nowMs - Date.parse(lastPolledAt)) / 1000))
    : 0;
  return {
    prId: String(row.prId ?? ''),
    repo: String(row.repo ?? ''),
    number: Number(row.number ?? 0),
    url: String(row.url ?? ''),
    title: String(row.title ?? ''),
    taskId: row.taskId ? String(row.taskId) : null,
    state: stalled ? 'stalled' : String(row.state ?? 'open'),
    lastCheckConclusion: String(row.lastCheckConclusion ?? 'unknown'),
    conflict: Boolean(row.conflict),
    checkWakes: Number(row.checkWakes ?? 0),
    reviewWakes: Number(row.reviewWakes ?? 0),
    checkWakesLeft: Math.max(0, MAX_CHECK_WAKES - Number(row.checkWakes ?? 0)),
    reviewWakesLeft: Math.max(0, MAX_REVIEW_WAKES - Number(row.reviewWakes ?? 0)),
    pollSeconds: POLL_SECONDS,
    dueInSeconds,
    lastPolledAt: lastPolledAt || null,
    mutedReason: stalled ? '读不到 PR 超过 2 小时，已停止唤醒' : null,
  };
}

export const listPullRequests: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);
  const nowMs = input.deps.clock.now().getTime();
  const rows = await rowsOf(input, projectId);
  return { data: { projectId, items: rows.map((row) => viewOf(row, nowMs)), pollSeconds: POLL_SECONDS } };
};

export const linkPullRequest: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  await requireMember(input, projectId);

  const body = (input.body ?? {}) as Record<string, unknown>;
  const repo = String(body.repo ?? '').trim();
  const number = Number(body.number);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new RoamError('INVALID_ARGUMENT', 'repo 要写成 owner/name');
  if (!Number.isInteger(number) || number <= 0) throw new RoamError('INVALID_ARGUMENT', 'number 必须是正整数');

  const rows = await rowsOf(input, projectId);
  const existing = rows.find((row) => String(row.repo) === repo && Number(row.number) === number);
  if (existing) return { status: 200, data: { prId: String(existing.prId), duplicated: true } };

  const prId = newId(pullRequests.prefix);
  await input.deps.store.put({
    id: prId,
    tenantId: input.ctx.tenantId,
    collection: pullRequests.collection,
    data: {
      prId,
      projectId,
      repo,
      number,
      url: String(body.url ?? `https://github.com/${repo}/pull/${number}`),
      title: String(body.title ?? '').slice(0, 200),
      taskId: body.taskId ? String(body.taskId) : null,
      state: 'open',
      lastCheckConclusion: 'unknown',
      lastWakeSha: '',
      lastCheckConclusionSeen: '',
      conflict: false,
      reviewSeen: 0,
      checkWakes: 0,
      reviewWakes: 0,
      unreadableSince: '',
      addedBy: input.ctx.principalId,
      createdAt: nowIso(input),
    },
  });
  return { status: 201, data: { prId, repo, number } };
};

/**
 * 记录一次轮询结果。**故意不接受评论正文**：只收结论、冲突、评审条数。
 *
 * 如果有人把评论内容塞进 body，我们既不存也不回显（有单测守着）。
 */
export const pollPullRequest: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const prId = param(input, 'prId');
  await requireMember(input, projectId);

  const doc = await input.deps.store.get(input.ctx.tenantId, pullRequests.collection, prId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `PR ${prId} 不存在`);
  const row = doc.data as Record<string, unknown>;
  if (String(row.projectId) !== projectId || row.deletedAt) {
    throw new RoamError('RESOURCE_NOT_FOUND', `PR ${prId} 不属于项目 ${projectId}`);
  }

  const body = (input.body ?? {}) as Record<string, unknown>;
  const nowMs = input.deps.clock.now().getTime();
  const unreadable = body.unreadable === true;

  // 读不到：记下起始时间，到 2 小时就停（不继续敲）
  const unreadableSince = unreadable
    ? String(row.unreadableSince ?? '') || nowIso(input)
    : '';

  // 关联任务的线程：已消掉的不叫醒
  let resolved = false;
  let taskDoc: { id: string; version: number; data: Record<string, unknown> } | null = null;
  if (row.taskId) {
    const task = await input.deps.store.get(input.ctx.tenantId, 'task', String(row.taskId));
    if (task) {
      taskDoc = { id: task.id, version: task.version, data: task.data as Record<string, unknown> };
      resolved = Boolean(taskDoc.data.resolvedAt);
    }
  }

  const reviewSeen = Number(row.reviewSeen ?? 0);
  const reviewNow = Number(body.reviewCount ?? reviewSeen);
  const decision = wakeDecision({
    lastWakeSha: String(row.lastWakeSha ?? ''),
    lastCheckConclusion: String(row.lastCheckConclusionSeen ?? ''),
    headSha: String(body.headSha ?? ''),
    checkConclusion: String(body.checkConclusion ?? 'unknown'),
    conflict: body.conflict === true,
    newReviews: Math.max(0, reviewNow - reviewSeen),
    checkWakes: Number(row.checkWakes ?? 0),
    reviewWakes: Number(row.reviewWakes ?? 0),
    resolved,
    unreadableSince,
    nowMs,
  });

  const next: Record<string, unknown> = {
    ...row,
    state: unreadable ? 'unreadable' : String(body.state ?? row.state ?? 'open'),
    lastCheckConclusion: String(body.checkConclusion ?? 'unknown'),
    conflict: body.conflict === true,
    reviewSeen: reviewNow,
    unreadableSince,
    lastPolledAt: nowIso(input),
  };

  if (decision.wake) {
    next.lastWakeSha = String(body.headSha ?? '');
    next.lastCheckConclusionSeen = String(body.checkConclusion ?? 'unknown');
    if (decision.reason === 'new_review') {
      next.reviewWakes = Number(row.reviewWakes ?? 0) + 1;
    } else {
      next.checkWakes = Number(row.checkWakes ?? 0) + 1;
    }
  }

  const saved = await input.deps.store.put({
    id: prId,
    tenantId: input.ctx.tenantId,
    collection: pullRequests.collection,
    expectedVersion: doc.version,
    data: next,
  });

  // 真的唤醒：写到关联任务的线程上 + 给负责人一条通知；**不带任何评论正文**
  if (decision.wake && taskDoc) {
    const taskData = taskDoc.data;
    await input.deps.store.put({
      id: taskDoc.id,
      tenantId: input.ctx.tenantId,
      collection: 'task',
      expectedVersion: taskDoc.version,
      data: { ...taskData, line: decision.line.slice(0, 140), lastNewsAt: nowIso(input) },
    });
    const owner = String(taskData.owner ?? taskData.createdBy ?? '');
    if (owner) {
      await notify(input, {
        principalId: owner,
        kind: 'share.comment',
        title: `PR #${row.number}：${decision.line}`,
        projectId,
        taskId: taskDoc.id,
        link: `/board`,
      });
    }
  }

  return {
    data: {
      prId,
      wake: decision.wake,
      reason: decision.reason,
      skip: decision.skip,
      stalled: decision.stalled,
      checkWakes: Number(saved.data.checkWakes ?? 0),
      reviewWakes: Number(saved.data.reviewWakes ?? 0),
      ...viewOf(saved.data as Record<string, unknown>, nowMs),
    },
  };
};

export const unlinkPullRequest: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const prId = param(input, 'prId');
  await requireMember(input, projectId);

  const doc = await input.deps.store.get(input.ctx.tenantId, pullRequests.collection, prId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `PR ${prId} 不存在`);
  const row = doc.data as Record<string, unknown>;
  if (String(row.projectId) !== projectId) throw new RoamError('RESOURCE_NOT_FOUND', `PR ${prId} 不属于项目 ${projectId}`);

  await input.deps.store.put({
    id: prId,
    tenantId: input.ctx.tenantId,
    collection: pullRequests.collection,
    expectedVersion: doc.version,
    data: { ...row, deletedAt: nowIso(input) },
  });
  return { data: { prId, unlinked: true } };
};
