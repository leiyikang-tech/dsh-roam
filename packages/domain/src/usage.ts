/**
 * 成本归集（D10）：只收 token 计数，不收任何提问或回答内容。
 *
 * 这条边界是用户定的，也是这一块能做的前提——一旦开始上传内容，
 * 归集系统就变成了一个内容留存系统，那是另一个合规问题。
 *
 * 所以写入接口**只接受白名单字段**，出现 `prompt`、`content`、`messages` 之类一律拒，
 * 而不是"忽略它悄悄存下"。
 *
 * 聚合口径：
 *   · 按人、按模型、按天、按任务、按项目；
 *   · 项目归属走 任务 → 项目 这条线（任务没挂项目就归不到项目，如实显示为"未归属"）；
 *   · 配额是"租户级月度 token 上限"，超了不阻断执行，只在汇总里标 `overQuota`。
 *     阻断属于策略层的事，归集只负责把话说清楚。
 */

import { randomUUID } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { notify } from './notifications.ts';

export const usageRecords = { collection: 'usage_record', prefix: 'usg' };
export const usageQuotas = { collection: 'usage_quota', prefix: 'uq' };
/** 被预算拦下的记录：让「为什么没跑成」能在界面上被解释，而不是只留一串 422 */
export const budgetBlocks = { collection: 'budget_block', prefix: 'blk' };
/** 预算预警：每个项目每月每档只提醒一次，所以要把"提醒过了"记下来 */
export const budgetWarnings = { collection: 'budget_warning', prefix: 'bwn' };
/** 花掉 80% 就先喊一声——等超了才拦，人已经在坑里了 */
const WARN_RATIO = 0.8;

/** 只允许这些字段；出现别的就拒——尤其不能有内容字段 */
const ALLOWED_FIELDS = new Set([
  'taskId',
  'sessionId',
  'model',
  'inputTokens',
  'outputTokens',
  'cachedTokens',
  'source',
  'at',
]);
/** 明确禁止的内容字段：出现就报错并点名，而不是静默丢弃 */
const FORBIDDEN_FIELDS = ['prompt', 'content', 'messages', 'text', 'body', 'transcript', 'completion'];

const MAX_TOKENS_PER_RECORD = 10_000_000;
const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();
const newId = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const q = (input: HandlerInput, name: string): string => String((input.query as Record<string, unknown>)[name] ?? '').trim();

function tokensOf(value: unknown, field: string): number {
  if (value === undefined || value === null) return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) throw new RoamError('INVALID_ARGUMENT', `${field} 必须是非负整数`);
  if (!Number.isInteger(num)) throw new RoamError('INVALID_ARGUMENT', `${field} 必须是整数`);
  if (num > MAX_TOKENS_PER_RECORD) throw new RoamError('INVALID_ARGUMENT', `${field} 单条上限 ${MAX_TOKENS_PER_RECORD}`);
  return num;
}

function monthOf(iso: string): string {
  return iso.slice(0, 7);
}

async function quotaFor(input: HandlerInput): Promise<number> {
  const found = await input.deps.store.list(input.ctx.tenantId, usageQuotas.collection, { limit: 1 });
  const doc = found.items[0];
  if (doc) return Number((doc.data as Record<string, unknown>).monthlyTokens ?? 0);
  const env = Number(process.env.ROAM_USAGE_QUOTA_TOKENS ?? '');
  return Number.isFinite(env) && env > 0 ? env : 0;
}

/** 任务 → 项目：归集要能回答"这个项目烧了多少 token" */
async function projectOfTask(input: HandlerInput, taskId: string): Promise<string | null> {
  const doc = await input.deps.store.get(input.ctx.tenantId, 'task', taskId);
  if (!doc) return null;
  const projectId = (doc.data as Record<string, unknown>).projectId;
  return projectId ? String(projectId) : null;
}

export const recordUsage: Handler = async (input) => {
  const body = (input.body ?? {}) as Record<string, unknown>;

  for (const field of Object.keys(body)) {
    if (FORBIDDEN_FIELDS.includes(field)) {
      throw new RoamError('INVALID_ARGUMENT', `不接受内容字段 ${field}：这里只收 token 计数，不收提问/回答内容`, {
        field,
        allowed: [...ALLOWED_FIELDS],
      });
    }
    if (!ALLOWED_FIELDS.has(field)) {
      throw new RoamError('INVALID_ARGUMENT', `未知字段 ${field}`, { field, allowed: [...ALLOWED_FIELDS] });
    }
  }

  const inputTokens = tokensOf(body.inputTokens, 'inputTokens');
  const outputTokens = tokensOf(body.outputTokens, 'outputTokens');
  const cachedTokens = tokensOf(body.cachedTokens, 'cachedTokens');
  if (inputTokens + outputTokens === 0) {
    throw new RoamError('INVALID_ARGUMENT', 'inputTokens + outputTokens 不能都是 0');
  }

  const at = typeof body.at === 'string' && body.at.trim() ? new Date(String(body.at)).toISOString() : nowIso(input);
  const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : null;
  const projectId = taskId ? await projectOfTask(input, taskId) : null;

  const usageId = newId(usageRecords.prefix);
  const doc = await input.deps.store.put({
    id: usageId,
    tenantId: input.ctx.tenantId,
    collection: usageRecords.collection,
    data: {
      usageId,
      // 只信调用方自己的身份：不许替别人记账
      principalId: input.ctx.principalId,
      deviceId: input.ctx.deviceId ?? null,
      taskId,
      projectId,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId.slice(0, 120) : null,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 80) : 'unknown',
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
      source: typeof body.source === 'string' ? body.source.slice(0, 40) : (input.ctx.channel ?? 'api'),
      at,
      month: monthOf(at),
    },
  });
  // 预警是副作用：算出 80% 就提醒一次，提醒失败不能影响记账本身
  await maybeWarnBudget(input, projectId).catch(() => undefined);
  return {
    status: 201,
    data: { usageId, totalTokens: inputTokens + outputTokens, projectId, at, version: doc.version },
  };
};

type Aggregate = { key: string; inputTokens: number; outputTokens: number; cachedTokens: number; totalTokens: number; records: number };

function bump(map: Map<string, Aggregate>, key: string, row: Record<string, unknown>): void {
  const current = map.get(key) ?? { key, inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, records: 0 };
  current.inputTokens += Number(row.inputTokens ?? 0);
  current.outputTokens += Number(row.outputTokens ?? 0);
  current.cachedTokens += Number(row.cachedTokens ?? 0);
  current.totalTokens += Number(row.totalTokens ?? 0);
  current.records += 1;
  map.set(key, current);
}

/**
 * 汇总。默认只看自己的用量；带 `usage.read.all` 作用域的人能看全租户。
 * 这不是"多此一举"——成本数据比任务标题敏感，默认最小可见面。
 */

/**
 * 项目里谁花了多少 token。
 *
 * 之前只有 /usage/summary?groupBy=project（整个项目一个数）——回答不了
 * "这个项目花了多少、是谁花的"。而 D10 要的正是这个。
 *
 * 口径：没有 usage.read.all 的人只看得到自己的行；有的话看全项目。
 */
async function budgetSummaryFor(input: HandlerInput): Promise<{ enforce: boolean; monthlyTokens: number; perTaskTokens: number; monthlyQuota: number; spentThisMonth: number }> {
  const budget = await budgetOf(input);
  const monthlyQuota = await quotaFor(input);
  const listed = await input.deps.store.list(input.ctx.tenantId, usageRecords.collection, { limit: 5000 });
  const month = nowIso(input).slice(0, 7);
  const spentThisMonth = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.month) === month)
    .reduce((sum, row) => sum + Number(row.totalTokens ?? 0), 0);
  return { enforce: budget.enforce, monthlyTokens: budget.monthlyTokens, perTaskTokens: budget.perTaskTokens, monthlyQuota, spentThisMonth };
}


/**
 * 花到 80% 就先提醒一次。
 *
 * 为什么不等超了再拦：超了再拦，任务已经跑完、钱已经花了，人只能挨着。
 * 提前一档提醒，人才有机会降模型/拆任务。
 *
 * 每个项目每月只提醒一次——不然每笔用量都提醒一遍，等于没提醒。
 */
async function maybeWarnBudget(input: HandlerInput, projectId: string | null): Promise<void> {
  if (!projectId) return;
  const summary = await budgetSummaryFor(input);
  const quota = summary.monthlyQuota;
  if (!quota || quota <= 0) return;
  const ratio = summary.spentThisMonth / quota;
  if (ratio < WARN_RATIO || ratio >= 1) return;

  const month = nowIso(input).slice(0, 7);
  const listed = await input.deps.store.list(input.ctx.tenantId, budgetWarnings.collection, { limit: 500 });
  const already = listed.items.some((doc) => {
    const data = doc.data as Record<string, unknown>;
    return String(data.projectId) === projectId && String(data.month) === month;
  });
  if (already) return;

  const warningId = newId(budgetWarnings.prefix);
  await input.deps.store.put({
    id: warningId,
    tenantId: input.ctx.tenantId,
    collection: budgetWarnings.collection,
    data: { warningId, projectId, month, ratio: Math.round(ratio * 1000) / 10, spent: summary.spentThisMonth, quota, at: nowIso(input) },
  });

  // 提醒项目的 admin：他们才是能改预算/叫人降速的人
  const members = await input.deps.store.list(input.ctx.tenantId, 'project_member', { limit: 200 });
  for (const doc of members.items) {
    const data = doc.data as Record<string, unknown>;
    if (String(data.projectId) !== projectId || String(data.role) !== 'admin') continue;
    await notify(input, {
      principalId: String(data.principalId),
      kind: 'budget.warn',
      title: `预算已用 ${Math.round(ratio * 100)}%（${summary.spentThisMonth} / ${quota} tokens），再过一档就会刹车`,
      projectId,
    });
  }
}

/** 记一条「被预算拦下」：只写计数与口径，不写任何内容 */
async function recordBlock(
  input: HandlerInput,
  block: { scope: 'tenant-month' | 'task'; limit: number; used: number; taskId: string | null },
): Promise<void> {
  let projectId: string | null = null;
  if (block.taskId) {
    const task = await input.deps.store.get(input.ctx.tenantId, 'task', block.taskId);
    projectId = task ? String((task.data as Record<string, unknown>).projectId ?? '') || null : null;
  }
  const blockId = newId(budgetBlocks.prefix);
  await input.deps.store.put({
    id: blockId,
    tenantId: input.ctx.tenantId,
    collection: budgetBlocks.collection,
    data: {
      blockId,
      scope: block.scope,
      limit: block.limit,
      used: block.used,
      remaining: Math.max(block.limit - block.used, 0),
      taskId: block.taskId,
      projectId,
      principalId: input.ctx.principalId,
      at: nowIso(input),
    },
  });
}

async function countBlocksFor(input: HandlerInput, projectId: string): Promise<number> {
  const listed = await input.deps.store.list(input.ctx.tenantId, budgetBlocks.collection, { limit: 500 });
  return listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => row.projectId === projectId || row.scope === 'tenant-month').length;
}

/** 项目里最近的预算拦截：界面要能回答「为什么这次没跑成」 */
export const listProjectBudgetBlocks: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const listed = await input.deps.store.list(input.ctx.tenantId, budgetBlocks.collection, { limit: 200 });
  const items = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    // 租户级拦截跟单条任务无关，但会挡住这个项目里的活，所以一并列出并标明口径
    .filter((row) => row.projectId === projectId || row.scope === 'tenant-month')
    .sort((left, right) => String(right.at).localeCompare(String(left.at)))
    .slice(0, 20)
    .map((row) => ({
      blockId: String(row.blockId ?? ''),
      scope: String(row.scope ?? ''),
      limit: Number(row.limit ?? 0),
      used: Number(row.used ?? 0),
      remaining: Number(row.remaining ?? 0),
      taskId: row.taskId ? String(row.taskId) : null,
      principalId: String(row.principalId ?? ''),
      at: String(row.at ?? ''),
    }));
  return { data: { projectId, items, count: items.length } };
};

export const getProjectTokenUsage: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const scopes = input.ctx.scopes ?? [];
  const seeAll = scopes.includes('usage.read.all');
  const listed = await input.deps.store.list(input.ctx.tenantId, usageRecords.collection, { limit: 5000 });
  const rows = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId ?? '') === projectId)
    .filter((row) => (seeAll ? true : String(row.principalId) === input.ctx.principalId));

  const byPrincipalMap = new Map<string, { principalId: string; totalTokens: number; inputTokens: number; outputTokens: number; records: number }>();
  const byTaskMap = new Map<string, { taskId: string; totalTokens: number }>();
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const row of rows) {
    const principalId = String(row.principalId ?? '未知');
    const total = Number(row.totalTokens ?? 0);
    totalTokens += total;
    inputTokens += Number(row.inputTokens ?? 0);
    outputTokens += Number(row.outputTokens ?? 0);
    const entry = byPrincipalMap.get(principalId) ?? { principalId, totalTokens: 0, inputTokens: 0, outputTokens: 0, records: 0 };
    entry.totalTokens += total;
    entry.inputTokens += Number(row.inputTokens ?? 0);
    entry.outputTokens += Number(row.outputTokens ?? 0);
    entry.records += 1;
    byPrincipalMap.set(principalId, entry);

    const taskKey = String(row.taskId ?? '未关联任务');
    const taskEntry = byTaskMap.get(taskKey) ?? { taskId: taskKey, totalTokens: 0 };
    taskEntry.totalTokens += total;
    byTaskMap.set(taskKey, taskEntry);
  }

  const byPrincipal = [...byPrincipalMap.values()]
    .sort((left, right) => right.totalTokens - left.totalTokens)
    .map((entry) => ({ ...entry, share: totalTokens > 0 ? Math.round((entry.totalTokens / totalTokens) * 1000) / 10 : 0 }));
  const byTask = [...byTaskMap.values()].sort((left, right) => right.totalTokens - left.totalTokens);

  return {
    data: {
      projectId,
      scope: seeAll ? 'project' : 'mine',
      totalTokens,
      inputTokens,
      outputTokens,
      records: rows.length,
      byPrincipal,
      byTask,
      budget: await budgetSummaryFor(input),
      // 能不能在页面上改预算：和改配额接口同一条权限，避免「看得见按钮、点了 403」
      canManageBudget: (input.ctx.scopes ?? []).includes('usage.read.all'),
      blocked: await countBlocksFor(input, projectId),
    },
  };
};

/**
 * 按天看趋势：当期快照看不出"这个月是不是在加速"，只有按天摊开才看得出。
 *
 * 只回最近 N 天（默认 14），没数据的日期补 0——图上缺格会让人误读成"那天没人用"。
 */
export const getProjectUsageTrend: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const days = Math.min(Math.max(Number(input.query.days ?? 14) || 14, 1), 90);
  const seeAll = (input.ctx.scopes ?? []).includes('usage.read.all');
  const listed = await input.deps.store.list(input.ctx.tenantId, usageRecords.collection, { limit: 5000 });
  const rows = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => String(row.projectId ?? '') === projectId)
    .filter((row) => (seeAll ? true : String(row.principalId) === input.ctx.principalId));

  const today = new Date(input.deps.clock.now().toISOString().slice(0, 10));
  const buckets = new Map<string, { date: string; totalTokens: number; records: number; people: Set<string> }>();
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(today.getTime() - offset * 86_400_000).toISOString().slice(0, 10);
    buckets.set(day, { date: day, totalTokens: 0, records: 0, people: new Set<string>() });
  }

  let outsideWindow = 0;
  for (const row of rows) {
    const at = String(row.at ?? row.recordedAt ?? '').slice(0, 10);
    const bucket = buckets.get(at);
    if (!bucket) { outsideWindow += 1; continue; }
    bucket.totalTokens += Number(row.totalTokens ?? 0);
    bucket.records += 1;
    bucket.people.add(String(row.principalId ?? '未知'));
  }

  const items = [...buckets.values()].map((bucket) => ({
    date: bucket.date,
    totalTokens: bucket.totalTokens,
    records: bucket.records,
    people: bucket.people.size,
  }));
  const totalTokens = items.reduce((sum, item) => sum + item.totalTokens, 0);
  const peak = items.reduce((best, item) => (item.totalTokens > best.totalTokens ? item : best), items[0] ?? { date: '', totalTokens: 0 });
  const activeDays = items.filter((item) => item.totalTokens > 0).length;

  return {
    data: {
      projectId,
      scope: seeAll ? 'project' : 'mine',
      days,
      items,
      totalTokens,
      averagePerActiveDay: activeDays > 0 ? Math.round(totalTokens / activeDays) : 0,
      peakDay: peak.date,
      peakTokens: peak.totalTokens,
      // 窗口外的记录数：让人知道"这个总数不是全部历史"
      outsideWindow,
    },
  };
};

export const getUsageSummary: Handler = async (input) => {
  const from = q(input, 'from');
  const to = q(input, 'to');
  const groupBy = (q(input, 'groupBy') || 'principal').toLowerCase();
  const allowedGroups = ['principal', 'model', 'day', 'task', 'project'];
  if (!allowedGroups.includes(groupBy)) {
    throw new RoamError('INVALID_ARGUMENT', `groupBy 只能是 ${allowedGroups.join(' / ')}`);
  }
  const scopes = input.ctx.scopes ?? [];
  const seeAll = scopes.includes('usage.read.all');

  const listed = await input.deps.store.list(input.ctx.tenantId, usageRecords.collection, { limit: 5000 });
  const rows = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => (seeAll ? true : String(row.principalId) === input.ctx.principalId))
    .filter((row) => (from ? String(row.at) >= from : true))
    .filter((row) => (to ? String(row.at) <= to : true));

  const map = new Map<string, Aggregate>();
  for (const row of rows) {
    const key =
      groupBy === 'principal'
        ? String(row.principalId)
        : groupBy === 'model'
          ? String(row.model)
          : groupBy === 'day'
            ? String(row.at).slice(0, 10)
            : groupBy === 'task'
              ? String(row.taskId ?? '未关联任务')
              : String(row.projectId ?? '未归属项目');
    bump(map, key, row);
  }

  const groups = [...map.values()].sort((left, right) => right.totalTokens - left.totalTokens);
  const totals = groups.reduce(
    (acc, group) => ({
      inputTokens: acc.inputTokens + group.inputTokens,
      outputTokens: acc.outputTokens + group.outputTokens,
      cachedTokens: acc.cachedTokens + group.cachedTokens,
      totalTokens: acc.totalTokens + group.totalTokens,
    }),
    { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 },
  );

  const quota = await quotaFor(input);
  const month = nowIso(input).slice(0, 7);
  const thisMonth = rows.filter((row) => String(row.month) === month).reduce((sum, row) => sum + Number(row.totalTokens ?? 0), 0);

  return {
    data: {
      groupBy,
      scope: seeAll ? 'tenant' : 'self',
      groups,
      totals,
      records: rows.length,
      budget: {
    enforce: (await budgetOf(input)).enforce,
    monthlyTokens: (await budgetOf(input)).monthlyTokens,
    perTaskTokens: (await budgetOf(input)).perTaskTokens,
  },
  quota: {
        monthlyTokens: quota,
        usedThisMonth: thisMonth,
        overQuota: quota > 0 && thisMonth > quota,
        remaining: quota > 0 ? Math.max(quota - thisMonth, 0) : null,
      },
    },
  };
};

/** 导出：JSONL 或 CSV，只含计数与归属，不含任何内容 */
export const exportUsage: Handler = async (input) => {
  const format = (q(input, 'format') || 'jsonl').toLowerCase();
  if (!['jsonl', 'csv'].includes(format)) throw new RoamError('INVALID_ARGUMENT', 'format 只能是 jsonl / csv');
  const from = q(input, 'from');
  const to = q(input, 'to');
  const scopes = input.ctx.scopes ?? [];
  const seeAll = scopes.includes('usage.read.all');

  const listed = await input.deps.store.list(input.ctx.tenantId, usageRecords.collection, { limit: 5000 });
  const rows = listed.items
    .map((doc) => doc.data as Record<string, unknown>)
    .filter((row) => (seeAll ? true : String(row.principalId) === input.ctx.principalId))
    .filter((row) => (from ? String(row.at) >= from : true))
    .filter((row) => (to ? String(row.at) <= to : true))
    .sort((left, right) => String(left.at).localeCompare(String(right.at)));

  const columns = ['at', 'principalId', 'model', 'taskId', 'projectId', 'inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens', 'source'];
  if (format === 'csv') {
    const header = columns.join(',');
    const lines = rows.map((row) => columns.map((col) => {
      const value = row[col];
      const text = value === null || value === undefined ? '' : String(value);
      return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    }).join(','));
    return { data: { format, rows: rows.length, content: [header, ...lines].join('\n') } };
  }
  const content = rows.map((row) => JSON.stringify(Object.fromEntries(columns.map((col) => [col, row[col] ?? null])))).join('\n');
  return { data: { format, rows: rows.length, content } };
};

/**
 * 设预算（租户级月度上限 + 单任务上限 + 是否硬刹车）。
 *
 * 这里的分工要说清：
 *   · 记账永远做（recordUsage），否则你根本不知道超了多少；
 *   · `enforce: true` 才会在**认领新活**时拦下来（422 BUDGET_EXCEEDED）；
 *   · 已经在跑的任务不会被强制掐断——中途杀掉一个跑到一半的 Agent，
 *     比让它跑完更贵，也更难解释。
 */
export const setUsageQuota: Handler = async (input) => {
  const scopes = input.ctx.scopes ?? [];
  if (!scopes.includes('usage.read.all')) {
    throw new RoamError('PERMISSION_DENIED', '只有带 usage.read.all 的账号能改配额');
  }
  const body = (input.body ?? {}) as Record<string, unknown>;
  const monthlyTokens = body.monthlyTokens === undefined ? undefined : Number(body.monthlyTokens);
  if (monthlyTokens !== undefined && (!Number.isInteger(monthlyTokens) || monthlyTokens < 0)) {
    throw new RoamError('INVALID_ARGUMENT', 'monthlyTokens 必须是非负整数');
  }
  const perTaskTokens = body.perTaskTokens === undefined ? undefined : Number(body.perTaskTokens);
  if (perTaskTokens !== undefined && (!Number.isInteger(perTaskTokens) || perTaskTokens < 0)) {
    throw new RoamError('INVALID_ARGUMENT', 'perTaskTokens 必须是非负整数');
  }
  const enforce = body.enforce === undefined ? undefined : body.enforce === true;
  const existing = await input.deps.store.list(input.ctx.tenantId, usageQuotas.collection, { limit: 1 });
  const doc = existing.items[0];
  const at = nowIso(input);
  if (doc) {
    await input.deps.store.put({
      id: doc.id,
      tenantId: input.ctx.tenantId,
      collection: usageQuotas.collection,
      expectedVersion: doc.version,
      data: {
        ...(doc.data as Record<string, unknown>),
        ...(monthlyTokens === undefined ? {} : { monthlyTokens }),
        ...(perTaskTokens === undefined ? {} : { perTaskTokens }),
        ...(enforce === undefined ? {} : { enforce }),
        updatedAt: at,
        updatedBy: input.ctx.principalId,
      },
    });
  } else {
    const id = newId(usageQuotas.prefix);
    await input.deps.store.put({
      id,
      tenantId: input.ctx.tenantId,
      collection: usageQuotas.collection,
      data: {
        quotaId: id,
        monthlyTokens: monthlyTokens ?? 0,
        perTaskTokens: perTaskTokens ?? 0,
        enforce: enforce ?? false,
        updatedAt: at,
        updatedBy: input.ctx.principalId,
      },
    });
  }
  return { data: { monthlyTokens: monthlyTokens ?? 0, perTaskTokens: perTaskTokens ?? 0, enforce: enforce ?? false, updatedAt: at } };
};

type BudgetState = { enforce: boolean; monthlyTokens: number; perTaskTokens: number };

async function budgetOf(input: HandlerInput): Promise<BudgetState> {
  const found = await input.deps.store.list(input.ctx.tenantId, usageQuotas.collection, { limit: 1 });
  const data = (found.items[0]?.data ?? {}) as Record<string, unknown>;
  const envMonthly = Number(process.env.ROAM_USAGE_QUOTA_TOKENS ?? '') || 0;
  return {
    enforce: data.enforce === true,
    monthlyTokens: Number(data.monthlyTokens ?? 0) || envMonthly,
    perTaskTokens: Number(data.perTaskTokens ?? 0) || 0,
  };
}

function monthSpendOf(records: Array<Record<string, unknown>>, now: Date): number {
  const month = now.toISOString().slice(0, 7);
  let total = 0;
  for (const record of records) {
    const at = String(record.at ?? record.createdAt ?? '');
    if (!at.startsWith(month)) continue;
    total += Number(record.totalTokens ?? Number(record.inputTokens ?? 0) + Number(record.outputTokens ?? 0));
  }
  return total;
}

/**
 * 认领新活之前的预算闸门。
 * 返回 null 表示放行；否则抛出 422，并把"哪个口径、上限多少、已经用了多少"一起带回去——
 * 只说"超预算了"没法让人判断是加大预算还是少派活。
 */
export async function assertBudgetAllows(input: HandlerInput, taskId?: string): Promise<void> {
  const budget = await budgetOf(input);
  if (!budget.enforce) return;
  const listed = await input.deps.store.list(input.ctx.tenantId, usageRecords.collection, { limit: 5000 });
  const records = listed.items.map((item) => item.data as Record<string, unknown>);
  const now = input.deps.clock.now();

  if (budget.monthlyTokens > 0) {
    const used = monthSpendOf(records, now);
    if (used >= budget.monthlyTokens) {
      await recordBlock(input, { scope: 'tenant-month', limit: budget.monthlyTokens, used, taskId: taskId ?? null });
      throw new RoamError('POLICY_DENIED', `本月预算已用完（${used}/${budget.monthlyTokens} tokens），不再开新活`, {
        scope: 'tenant-month',
        limit: budget.monthlyTokens,
        used,
        hint: '调高 monthlyTokens，或把 enforce 关掉再跑',
      });
    }
  }

  if (budget.perTaskTokens > 0 && taskId) {
    const used = records
      .filter((record) => String(record.taskId ?? '') === taskId)
      .reduce((sum, record) => sum + Number(record.totalTokens ?? Number(record.inputTokens ?? 0) + Number(record.outputTokens ?? 0)), 0);
    if (used >= budget.perTaskTokens) {
      await recordBlock(input, { scope: 'task', limit: budget.perTaskTokens, used, taskId: taskId ?? null });
      throw new RoamError('POLICY_DENIED', `这条任务已用满预算（${used}/${budget.perTaskTokens} tokens），不再重开`, {
        scope: 'task',
        taskId,
        limit: budget.perTaskTokens,
        used,
        hint: '换一条任务，或调高 perTaskTokens',
      });
    }
  }
}
