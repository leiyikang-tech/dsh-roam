/**
 * 项目默认设置：建项目时把租户默认值**复制**进去，之后各走各的。
 *
 * 对应 pi-roam-projects 的 project defaults。关键决定是"复制"而不是"继承"：
 *   继承看着省事，但改一次租户默认值会把所有老项目悄悄改掉——
 *   那是别人正在跑的东西，不该被一次设置变更偷袭。
 *
 * 复制之后要能回答"这个项目当初抄了什么"：所以返回 `appliedDefaults`，
 * 并在项目上记 `defaultsFrom`（哪个版本、什么时候抄的）。
 */

import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';

export const tenantDefaults = { collection: 'tenant_defaults', prefix: 'tdf' };

const DEFAULTS_ID = 'defaults';

export interface TenantDefaultValues {
  instruction: string;
  threadModel: { mode: string; models: string[]; orchestratorModel: string };
  machineIds: string[];
  budgetMonthlyTokens: number;
  allowShareComments: boolean;
}

export const EMPTY_DEFAULTS: TenantDefaultValues = {
  instruction: '',
  threadModel: { mode: 'same', models: [], orchestratorModel: '' },
  machineIds: [],
  budgetMonthlyTokens: 0,
  allowShareComments: false,
};

const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');

export function readDefaults(data: Record<string, unknown> | null | undefined): TenantDefaultValues {
  if (!data) return { ...EMPTY_DEFAULTS, threadModel: { ...EMPTY_DEFAULTS.threadModel } };
  const tm = (data.threadModel ?? {}) as Record<string, unknown>;
  return {
    instruction: typeof data.instruction === 'string' ? data.instruction.slice(0, 8000) : '',
    threadModel: {
      mode: ['same', 'orchestrator', 'allowlist'].includes(String(tm.mode)) ? String(tm.mode) : 'same',
      models: Array.isArray(tm.models) ? (tm.models as unknown[]).map(String).slice(0, 20) : [],
      orchestratorModel: typeof tm.orchestratorModel === 'string' ? tm.orchestratorModel.slice(0, 80) : '',
    },
    machineIds: Array.isArray(data.machineIds) ? (data.machineIds as unknown[]).map(String).slice(0, 20) : [],
    budgetMonthlyTokens: Number(data.budgetMonthlyTokens) > 0 ? Math.floor(Number(data.budgetMonthlyTokens)) : 0,
    allowShareComments: data.allowShareComments === true,
  };
}

async function docOf(input: HandlerInput): Promise<{ version: number; data: Record<string, unknown> } | null> {
  const doc = await input.deps.store.get(input.ctx.tenantId, tenantDefaults.collection, DEFAULTS_ID);
  if (!doc) return null;
  return { version: doc.version, data: doc.data as Record<string, unknown> };
}

/** 只有租户管理员能读写默认设置：它会影响之后所有人建的项目 */
function requireTenantAdmin(input: HandlerInput): void {
  const scopes = String(input.ctx.scopes ?? '');
  const isAdmin = scopes.split(/[\s,]+/).some((scope) => scope === 'admin' || scope === 'tenant.admin' || scope === 'task.admin');
  if (!isAdmin) throw new RoamError('POLICY_DENIED', '只有租户管理员能改项目默认设置', { required: 'admin' });
}

export const getTenantDefaults: Handler = async (input) => {
  const doc = await docOf(input);
  const values = readDefaults(doc?.data);
  return {
    data: {
      ...values,
      version: doc?.version ?? 0,
      updatedAt: doc ? String(doc.data.updatedAt ?? '') : null,
      hint: '这些值只在建项目那一刻复制；改这里不会影响已有项目',
    },
  };
};

export const setTenantDefaults: Handler = async (input) => {
  requireTenantAdmin(input);
  const body = (input.body ?? {}) as Record<string, unknown>;
  const doc = await docOf(input);
  const current = readDefaults(doc?.data);

  const next: TenantDefaultValues = {
    instruction: typeof body.instruction === 'string' ? body.instruction.slice(0, 8000) : current.instruction,
    threadModel: body.threadModel === undefined ? current.threadModel : readDefaults({ threadModel: body.threadModel }).threadModel,
    machineIds:
      body.machineIds === undefined
        ? current.machineIds
        : Array.isArray(body.machineIds)
          ? (body.machineIds as unknown[]).map(String).map((id) => id.trim()).filter(Boolean).slice(0, 20)
          : current.machineIds,
    budgetMonthlyTokens:
      body.budgetMonthlyTokens === undefined ? current.budgetMonthlyTokens : Math.max(0, Math.floor(Number(body.budgetMonthlyTokens) || 0)),
    allowShareComments: body.allowShareComments === undefined ? current.allowShareComments : body.allowShareComments === true,
  };

  if (next.threadModel.mode === 'allowlist' && next.threadModel.models.length === 0) {
    throw new RoamError('INVALID_ARGUMENT', 'allowlist 模式下白名单不能为空，否则新建项目谁也跑不了');
  }

  const expected = body.expectedVersion;
  if (expected !== undefined && Number(expected) !== (doc?.version ?? 0)) {
    throw new RoamError('VERSION_CONFLICT', '默认设置已经被改过，刷新后再改', { currentVersion: doc?.version ?? 0 });
  }

  const saved = await input.deps.store.put({
    id: DEFAULTS_ID,
    tenantId: input.ctx.tenantId,
    collection: tenantDefaults.collection,
    ...(doc ? { expectedVersion: doc.version } : {}),
    data: { ...next, updatedAt: input.deps.clock.now().toISOString() },
  });
  return { data: { ...readDefaults(saved.data as Record<string, unknown>), version: saved.version } };
};

/**
 * 建项目时调用：把默认值复制进去，返回"抄了哪些"。
 *
 * 只抄有内容的项：空的指令不该在项目上留一个空字符串，那会让人以为"设置过"。
 */
export async function applyTenantDefaults(
  input: HandlerInput,
  project: Record<string, unknown>,
): Promise<{ project: Record<string, unknown>; applied: string[] }> {
  const doc = await docOf(input);
  const values = readDefaults(doc?.data);
  const applied: string[] = [];
  const next: Record<string, unknown> = { ...project };

  // 建项目时显式写的东西优先：默认值只补"没写"的位置
  if (values.instruction.length > 0 && String(project.instruction ?? '').length === 0) {
    next.instruction = values.instruction;
    applied.push('instruction');
  }
  if (
    (values.threadModel.mode !== 'same' || values.threadModel.models.length > 0 || values.threadModel.orchestratorModel) &&
    project.threadModel === undefined
  ) {
    next.threadModel = { ...values.threadModel };
    applied.push('threadModel');
  }
  if (values.machineIds.length > 0 && project.machineIds === undefined) {
    next.machineIds = [...values.machineIds];
    applied.push('machineIds');
  }
  if (values.budgetMonthlyTokens > 0 && project.budgetMonthlyTokens === undefined) {
    next.budgetMonthlyTokens = values.budgetMonthlyTokens;
    applied.push('budgetMonthlyTokens');
  }
  if (values.allowShareComments && project.allowShareComments === undefined) {
    next.allowShareComments = true;
    applied.push('allowShareComments');
  }

  if (applied.length > 0) {
    next.defaultsFrom = { version: doc?.version ?? 0, at: input.deps.clock.now().toISOString() };
  }
  return { project: next, applied };
}
