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

export const usageRecords = { collection: 'usage_record', prefix: 'usg' };
export const usageQuotas = { collection: 'usage_quota', prefix: 'uq' };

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

/** 设配额（租户级月度 token 上限）。归集只管记账，不阻断执行 */
export const setUsageQuota: Handler = async (input) => {
  const scopes = input.ctx.scopes ?? [];
  if (!scopes.includes('usage.read.all')) {
    throw new RoamError('PERMISSION_DENIED', '只有带 usage.read.all 的账号能改配额');
  }
  const body = (input.body ?? {}) as Record<string, unknown>;
  const monthlyTokens = Number(body.monthlyTokens);
  if (!Number.isInteger(monthlyTokens) || monthlyTokens < 0) {
    throw new RoamError('INVALID_ARGUMENT', 'monthlyTokens 必须是非负整数');
  }
  const existing = await input.deps.store.list(input.ctx.tenantId, usageQuotas.collection, { limit: 1 });
  const doc = existing.items[0];
  const at = nowIso(input);
  if (doc) {
    await input.deps.store.put({
      id: doc.id,
      tenantId: input.ctx.tenantId,
      collection: usageQuotas.collection,
      expectedVersion: doc.version,
      data: { ...(doc.data as Record<string, unknown>), monthlyTokens, updatedAt: at, updatedBy: input.ctx.principalId },
    });
  } else {
    const id = newId(usageQuotas.prefix);
    await input.deps.store.put({
      id,
      tenantId: input.ctx.tenantId,
      collection: usageQuotas.collection,
      data: { quotaId: id, monthlyTokens, updatedAt: at, updatedBy: input.ctx.principalId },
    });
  }
  return { data: { monthlyTokens, updatedAt: at } };
};
