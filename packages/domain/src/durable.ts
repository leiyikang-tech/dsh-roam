/**
 * Durable 工作流：一个大任务拆成多个任务，靠"授权 + 检查点 + 重放"协同完成。
 *
 * 参考 @earendil-works/pi-durable 的思路，但落在本仓库已有的东西上：
 *   - 每一步是一个**真任务**（task 文档），不是新的执行单元 → 认领/租约/审计/看板全都复用
 *   - 每个工作流有**检查点**（stepStates），任何时刻重启都能从检查点继续
 *   - 推进是**幂等**的：tick 可以重复调，重复调不会重复建任务、不会重复推进
 *   - 崩溃循环有上限（restartLimit），一直崩的步骤会被判失败而不是无限重试
 *   - 跨人协作必须**授权**：步骤负责人不在白名单里，或要求审批而未批 → 卡在 WAITING_APPROVAL
 *
 * 与 pi-durable 的差别（如实写）：
 *   - 没有做"进程内 task runtime"：推进由 API 的定时 tick 驱动，进程死了由重启后的 tick 接上
 *   - 没有 signal 的复杂键语义，只保留"审批通过/驳回"这一种外部信号
 *   - 没有把 tool 调用纳入检查点：每一步的副作用边界就是"那个任务的完成/失败"
 */

export type WorkflowState = 'RUNNING' | 'WAITING_APPROVAL' | COMPLETED_STATE | 'FAILED' | 'ABORTED';
type COMPLETED_STATE = 'COMPLETED';

export type StepStatus = 'PENDING' | 'READY' | 'RUNNING' | 'DONE' | 'FAILED' | 'BLOCKED' | 'SKIPPED';
export type WorkflowPolicy = 'allSettled' | 'failFast' | 'any';

export interface WorkflowStepSpec {
  stepId: string;
  name: string;
  /** 依赖的步骤；全部 DONE 才能开工 */
  dependsOn: string[];
  /** 谁来做：principalId；不填就是工作流所有者 */
  assignee?: string;
  /** 这一步要达成的目标，会写进任务的 goal */
  goal?: string;
}

export interface StepState {
  status: StepStatus;
  taskId?: string;
  attempts: number;
  /** 被崩溃打断的次数 */
  restarts: number;
  startedAt?: string;
  endedAt?: string;
  blockedReason?: string;
  outcome?: string;
}

export interface WorkflowAuthorization {
  owner: string;
  /** 允许承接步骤的人 */
  allowed: string[];
  /** 跨人时必须先审批 */
  requireApproval: boolean;
  /** 审批结果：approved / rejected */
  approvals: Record<string, { decision: 'approved' | 'rejected'; by: string; at: string; note?: string }>;
}

export interface WorkflowDoc {
  workflowId: string;
  title: string;
  goal?: string;
  state: WorkflowState;
  policy: WorkflowPolicy;
  authorization: WorkflowAuthorization;
  restartLimit: number;
  steps: WorkflowStepSpec[];
  stepStates: Record<string, StepState>;
  createdAt: string;
  updatedAt: string;
}

/** 任务状态 → 步骤结局 */
export function outcomeOfTask(taskState: string): StepStatus | null {
  if (taskState === 'COMPLETED') return 'DONE';
  if (taskState === 'FAILED') return 'FAILED';
  if (taskState === 'CANCELLED') return 'SKIPPED';
  return null;
}

/** 这个步骤现在能不能开工（依赖都结束了） */
export function dependenciesMet(step: WorkflowStepSpec, stepStates: Record<string, StepState>): boolean {
  return step.dependsOn.every((dependency) => stepStates[dependency]?.status === 'DONE');
}

/** 依赖里已经判定失败 → 这一步不可能开工 */
export function dependencyFailed(step: WorkflowStepSpec, stepStates: Record<string, StepState>): boolean {
  return step.dependsOn.some((dependency) => {
    const status = stepStates[dependency]?.status;
    return status === 'FAILED' || status === 'SKIPPED';
  });
}

export interface AuthzDecision {
  allowed: boolean;
  reason: 'owner' | 'allowlisted' | 'approval-required' | 'approval-rejected' | 'not-allowed';
}

/**
 * 这一步该不该由这个人在"现在"执行。
 *
 * 规则（宁严不松）：
 *   1. 所有者自己做：放行
 *   2. 在白名单里且不需要审批：放行
 *   3. 在白名单里、需要审批：看过审批结果（驳回则拒绝）
 *   4. 不在白名单：拒绝——不是"等审批"，是根本不允许
 */
export function authorizeStep(workflow: WorkflowDoc, step: WorkflowStepSpec): AuthzDecision {
  const assignee = step.assignee?.trim() || workflow.authorization.owner;
  if (assignee === workflow.authorization.owner) return { allowed: true, reason: 'owner' };
  if (!workflow.authorization.allowed.includes(assignee)) return { allowed: false, reason: 'not-allowed' };
  if (!workflow.authorization.requireApproval) return { allowed: true, reason: 'allowlisted' };
  const decision = workflow.authorization.approvals[assignee];
  if (!decision) return { allowed: false, reason: 'approval-required' };
  return decision.decision === 'approved'
    ? { allowed: true, reason: 'allowlisted' }
    : { allowed: false, reason: 'approval-rejected' };
}

export interface AdvanceOptions {
  now: string;
  /** 崩溃后多久算"这一步被中断了"（秒）；默认 300，与认领租约一致 */
  leaseSeconds?: number;
  /** 任务的当前状态：stepId → task 文档的 state / updatedAt */
  taskStates: Record<string, { state: string; updatedAt?: string }>;
}

export interface AdvanceResult {
  /** 要新建的任务（引擎不直接建，交给调用方，便于单测与幂等） */
  create: Array<{ stepId: string; assignee: string; title: string; goal?: string }>;
  /** 要标记为 RUNNING 的步骤（附带刚建的任务号由调用方回填） */
  markRunning: string[];
  /** 状态变化：stepId → 新状态 */
  transitions: Array<{ stepId: string; from: StepStatus; to: StepStatus; reason: string }>;
  /** 工作流新状态；undefined 表示不变 */
  workflowState?: WorkflowState;
  /** 崩溃被打断的步骤（restarts 已 +1） */
  restarted: Array<{ stepId: string; restarts: number; exhausted: boolean }>;
  /** 算完之后的检查点：调用方直接落库 */
  stepStates: Record<string, StepState>;
}

/**
 * 推进一次（纯函数：只算，不写）。
 *
 * 幂等性靠这条：所有判断都基于传入的检查点，返回的是"要做什么"。
 * 调用方按返回值写库，重复执行同样的输入得到同样的输出。
 */
export function advance(workflow: WorkflowDoc, options: AdvanceOptions): AdvanceResult {
  const leaseMs = (options.leaseSeconds ?? 300) * 1000;
  const nowMs = Date.parse(options.now);
  const stepStates: Record<string, StepState> = JSON.parse(JSON.stringify(workflow.stepStates));
  const result: AdvanceResult = { create: [], markRunning: [], transitions: [], restarted: [], stepStates };

  const transition = (stepId: string, to: StepStatus, reason: string): void => {
    const from = stepStates[stepId].status;
    if (from === to) return;
    stepStates[stepId].status = to;
    result.transitions.push({ stepId, from, to, reason });
  };

  // 1) RUNNING 的步骤：看任务到哪了；任务没了/租约过期 → 判为被崩溃打断
  for (const step of workflow.steps) {
    const state = stepStates[step.stepId];
    if (state.status !== 'RUNNING') continue;
    const task = state.taskId ? options.taskStates[state.taskId] : undefined;
    if (task) {
      const outcome = outcomeOfTask(task.state);
      if (outcome) {
        state.endedAt = options.now;
        state.outcome = task.state;
        transition(step.stepId, outcome, `任务 ${task.state}`);
        continue;
      }
      const updated = task.updatedAt ? Date.parse(task.updatedAt) : nowMs;
      if (nowMs - updated > leaseMs) {
        state.restarts += 1;
        const exhausted = state.restarts > workflow.restartLimit;
        result.restarted.push({ stepId: step.stepId, restarts: state.restarts, exhausted });
        if (exhausted) {
          state.endedAt = options.now;
          const reason = `被中断 ${state.restarts} 次，超过上限 ${workflow.restartLimit}`;
          state.outcome = reason;
          transition(step.stepId, 'FAILED', reason);
        } else {
          transition(step.stepId, 'READY', '租约过期，重新排');
        }
      }
      continue;
    }
    // 任务号丢了（数据被清或还没回填）：同样算被打断
    state.restarts += 1;
    const exhausted = state.restarts > workflow.restartLimit;
    result.restarted.push({ stepId: step.stepId, restarts: state.restarts, exhausted });
    if (exhausted) {
      state.endedAt = options.now;
      const reason = `任务丢失 ${state.restarts} 次，超过上限 ${workflow.restartLimit}`;
      state.outcome = reason;
      transition(step.stepId, 'FAILED', reason);
    } else {
      transition(step.stepId, 'READY', '任务丢失，重新排');
    }
  }

  // 2) 依赖已失败 → 后面的步骤直接跳过（不再排）
  for (const step of workflow.steps) {
    const state = stepStates[step.stepId];
    if (state.status !== 'PENDING' && state.status !== 'READY' && state.status !== 'BLOCKED') continue;
    if (dependencyFailed(step, stepStates)) {
      transition(step.stepId, 'SKIPPED', '上游失败或被跳过');
    }
  }

  // 3) 可开工的步骤：授权通过 → READY；否则 BLOCKED 等人批
  for (const step of workflow.steps) {
    const state = stepStates[step.stepId];
    if (state.status !== 'PENDING' && state.status !== 'BLOCKED') continue;
    if (!dependenciesMet(step, stepStates)) continue;
    const decision = authorizeStep(workflow, step);
    if (decision.allowed) {
      state.blockedReason = undefined;
      transition(step.stepId, 'READY', `授权通过（${decision.reason}）`);
    } else {
      state.blockedReason = decision.reason;
      transition(step.stepId, 'BLOCKED', `等授权：${decision.reason}`);
    }
  }

  // 4) READY → 建任务（调用方落库后回填 taskId 并 markRunning）
  for (const step of workflow.steps) {
    const state = stepStates[step.stepId];
    if (state.status !== 'READY') continue;
    if (state.taskId && options.taskStates[state.taskId]) {
      // 已经有任务了（上一次 tick 建过，只是没回填成功）：直接复用，不重复建
      result.markRunning.push(step.stepId);
      continue;
    }
    const assignee = step.assignee?.trim() || workflow.authorization.owner;
    result.create.push({ stepId: step.stepId, assignee, title: `${workflow.title} · ${step.name}`, ...(step.goal ? { goal: step.goal } : {}) });
    result.markRunning.push(step.stepId);
  }

  // 5) 工作流整体状态
  const statuses = workflow.steps.map((step) => stepStates[step.stepId].status);
  const done = statuses.filter((status) => status === 'DONE').length;
  const failed = statuses.filter((status) => status === 'FAILED').length;
  const terminal = statuses.every((status) => status === 'DONE' || status === 'FAILED' || status === 'SKIPPED');
  const blocked = statuses.filter((status) => status === 'BLOCKED').length;

  let workflowState: WorkflowState | undefined;
  if (workflow.policy === 'any' && done > 0) workflowState = 'COMPLETED';
  else if (terminal && done === workflow.steps.length) workflowState = 'COMPLETED';
  else if (workflow.policy === 'failFast' && failed > 0) workflowState = 'FAILED';
  else if (terminal && failed > 0) workflowState = 'FAILED';
  else if (terminal) workflowState = 'COMPLETED';
  else if (blocked > 0 && statuses.every((status) => status === 'BLOCKED' || status === 'DONE' || status === 'SKIPPED')) {
    workflowState = 'WAITING_APPROVAL';
  } else if (workflow.state === 'WAITING_APPROVAL' && blocked === 0) {
    workflowState = 'RUNNING';
  }

  if (workflowState !== undefined && workflowState !== workflow.state) result.workflowState = workflowState;
  return result;
}
