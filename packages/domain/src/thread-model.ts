/**
 * Thread models：一个项目里"子线程能用什么模型"的三档策略。
 *
 * 对应 pi-roam-projects 的 thread models：
 *   - `same`：跟父线程同一个模型（默认，最省心）；
 *   - `orchestrator`：由编排者决定，子线程**不能自己挑**；
 *   - `allowlist`：只能从白名单里选。
 *
 * 为什么需要它：模型选择直接决定花多少钱、跑多快。
 * "agent 自己挑一个最贵的模型"是真实存在的失败模式，所以要在写入口拦。
 *
 * 默认是 `same` 而不是 `allowlist`：没有配置的项目不该被新规则挡住。
 */

import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectRoleOf, projects } from './project.ts';

export type ThreadModelMode = 'same' | 'orchestrator' | 'allowlist';

const MODES: ThreadModelMode[] = ['same', 'orchestrator', 'allowlist'];
const MAX_MODELS = 20;

const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');

export function threadModelOf(data: Record<string, unknown>): { mode: ThreadModelMode; models: string[]; orchestratorModel: string } {
  const raw = (data.threadModel ?? {}) as Record<string, unknown>;
  const mode = MODES.includes(raw.mode as ThreadModelMode) ? (raw.mode as ThreadModelMode) : 'same';
  const models = Array.isArray(raw.models) ? (raw.models as unknown[]).map((item) => String(item)).filter(Boolean) : [];
  return { mode, models: models.slice(0, MAX_MODELS), orchestratorModel: String(raw.orchestratorModel ?? '') };
}

async function projectOr404(input: HandlerInput, projectId: string): Promise<{ doc: { id: string; version: number; data: Record<string, unknown> } }> {
  const doc = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!doc) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  return { doc: { id: doc.id, version: doc.version, data: doc.data as Record<string, unknown> } };
}

export const getProjectThreadModel: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const role = await projectRoleOf(input, projectId, input.ctx.principalId);
  if (!role) throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员`, { projectId });
  const { doc } = await projectOr404(input, projectId);
  const config = threadModelOf(doc.data);
  return {
    data: {
      projectId,
      ...config,
      // 给 agent 看的一句话：它该按什么规则挑模型
      hint:
        config.mode === 'same'
          ? '跟父线程用同一个模型；不要自己换'
          : config.mode === 'orchestrator'
            ? `只有编排者能决定模型${config.orchestratorModel ? `（当前：${config.orchestratorModel}）` : ''}；子线程不要自己挑`
            : `只能从白名单里选：${config.models.join(' / ') || '（空）'}`,
    },
  };
};

export const setProjectThreadModel: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  // 改策略是项目设置：要能改配置的人（owner/admin）
  const role = await projectRoleOf(input, projectId, input.ctx.principalId);
  if (!role || !['owner', 'admin'].includes(String(role))) {
    throw new RoamError('POLICY_DENIED', '只有项目 owner / admin 能改线程模型策略', { projectId });
  }

  const { doc } = await projectOr404(input, projectId);
  const body = (input.body ?? {}) as Record<string, unknown>;
  const mode = String(body.mode ?? '');
  if (!MODES.includes(mode as ThreadModelMode)) {
    throw new RoamError('INVALID_ARGUMENT', `mode 只能是 ${MODES.join(' / ')}`);
  }
  const models = Array.isArray(body.models) ? (body.models as unknown[]).map((item) => String(item).trim()).filter(Boolean) : [];
  if (models.length > MAX_MODELS) throw new RoamError('INVALID_ARGUMENT', `白名单最多 ${MAX_MODELS} 个模型`);
  if (mode === 'allowlist' && models.length === 0) {
    throw new RoamError('INVALID_ARGUMENT', 'allowlist 模式下白名单不能为空，否则谁都跑不了');
  }

  const expected = body.expectedVersion;
  if (expected !== undefined && Number(expected) !== doc.version) {
    throw new RoamError('VERSION_CONFLICT', '这个项目的设置已经被改过，刷新后再改', { currentVersion: doc.version });
  }

  const next = {
    ...doc.data,
    threadModel: {
      mode,
      models: models.slice(0, MAX_MODELS),
      orchestratorModel: typeof body.orchestratorModel === 'string' ? body.orchestratorModel.slice(0, 80) : threadModelOf(doc.data).orchestratorModel,
    },
  };
  const saved = await input.deps.store.put({
    id: projectId,
    tenantId: input.ctx.tenantId,
    collection: projects.collection,
    expectedVersion: doc.version,
    data: next,
  });
  return { data: { projectId, ...threadModelOf(saved.data as Record<string, unknown>), version: saved.version } };
};

/**
 * 建线程时的模型校验。
 *
 * 三条规则，全部在写入口执行：
 *   same        → 指定了模型就必须等于父线程模型（或由服务端继承，不指定）
 *   orchestrator→ 子线程不许指定模型；只有编排者的选择生效
 *   allowlist   → 必须在白名单里
 */
export async function assertModelAllowed(input: HandlerInput, projectId: string, requestedModel: string, parentModel: string): Promise<void> {
  const { doc } = await projectOr404(input, projectId);
  const config = threadModelOf(doc.data);
  const wanted = requestedModel.trim();

  if (config.mode === 'same') {
    const base = parentModel.trim();
    if (wanted.length === 0 || base.length === 0 || wanted === base) return;
    throw new RoamError('POLICY_DENIED', `这个项目的线程必须跟父线程用同一个模型（${base}），不能换成 ${wanted}`, {
      projectId,
      mode: config.mode,
      expected: base,
    });
  }

  if (config.mode === 'orchestrator') {
    if (wanted.length === 0) return; // 不指定 = 由编排者决定，允许
    const decided = config.orchestratorModel;
    if (decided.length === 0 || wanted === decided) return;
    throw new RoamError('POLICY_DENIED', `模型由编排者决定${decided ? `（${decided}）` : ''}，子线程不能自己挑 ${wanted}`, {
      projectId,
      mode: config.mode,
      expected: decided || null,
    });
  }

  // allowlist
  if (config.models.includes(wanted)) return;
  throw new RoamError('POLICY_DENIED', `模型 ${wanted || '(未指定)'} 不在白名单里（可用：${config.models.join(' / ')}）`, {
    projectId,
    mode: config.mode,
    allowed: config.models,
  });
}
