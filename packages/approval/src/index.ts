/**
 * 审批引擎：多级、多人、带职责分离与时效的授权裁决。
 *
 * 设计目标（护城河）：
 *  1. 四眼原则：发起人不能自己批（allowRequester=false 时）
 *  2. 法定人数：N 人中需 M 人同意，且**同一人重复批准只算一次**
 *  3. 职责校验：批准人必须持有策略要求的角色
 *  4. 摘要绑定：批准绑定 targetDigest，执行时摘要变了即失效
 *  5. 时效与升级：过期即拒；临近过期可升级给更高角色
 *  6. 防重放：每个决定带 nonce，用过即废
 *  7. 一票否决：任一 reject 立即终止，不再收集
 *
 * 纯函数式：输入请求 + 决定，输出状态，不碰存储与网络。
 */

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'ESCALATED';

export interface ApprovalPolicy {
  /** 需要多少个不同的人同意 */
  requiredApprovals: number;
  /** 允许批准的角色；空数组表示不限 */
  approverRoles?: string[];
  /** 发起人能否批准自己的请求 */
  allowRequester?: boolean;
  /** 有效期（秒） */
  expiresInSeconds: number;
  /** 剩余时间低于该值即标记升级（秒），可选 */
  escalateAfterSeconds?: number;
}

export interface ApprovalDecision {
  principalId: string;
  role?: string;
  decision: 'approve' | 'reject';
  nonce: string;
  at: string;
  reason?: string;
}

export interface ApprovalRequest {
  id: string;
  tenantId: string;
  requesterId: string;
  /** 被授权的操作标识，例如 workspace.export */
  operation: string;
  /** 目标操作摘要：批准的是"这件事"，不是"这个操作类型" */
  targetDigest: string;
  policy: ApprovalPolicy;
  createdAt: string;
  decisions: ApprovalDecision[];
}

export interface ApprovalState {
  status: ApprovalStatus;
  approvals: number;
  rejections: number;
  remaining: number;
  expiresAt: string;
  /** 已批准的人（去重后） */
  approvers: string[];
}

export type ApprovalErrorCode =
  | 'SELF_APPROVAL'
  | 'DUPLICATE_APPROVER'
  | 'ROLE_NOT_ALLOWED'
  | 'EXPIRED'
  | 'NONCE_REPLAYED'
  | 'DIGEST_MISMATCH'
  | 'ALREADY_DECIDED';

export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode;

  constructor(code: ApprovalErrorCode, message: string) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
  }
}

export function expiresAtOf(request: ApprovalRequest): string {
  return new Date(Date.parse(request.createdAt) + request.policy.expiresInSeconds * 1000).toISOString();
}

/** 只读评估：看当前到了哪一步，不改状态 */
export function evaluate(request: ApprovalRequest, now: Date = new Date()): ApprovalState {
  const approvers = [
    ...new Set(
      request.decisions.filter((decision) => decision.decision === 'approve').map((decision) => decision.principalId),
    ),
  ];
  const rejections = request.decisions.filter((decision) => decision.decision === 'reject').length;
  const expiresAt = expiresAtOf(request);

  let status: ApprovalStatus;
  if (rejections > 0) status = 'REJECTED';
  else if (approvers.length >= request.policy.requiredApprovals) status = 'APPROVED';
  else if (now.getTime() >= Date.parse(expiresAt)) status = 'EXPIRED';
  else {
    const remainingMs = Date.parse(expiresAt) - now.getTime();
    const escalateMs = (request.policy.escalateAfterSeconds ?? 0) * 1000;
    status = escalateMs > 0 && remainingMs <= escalateMs ? 'ESCALATED' : 'PENDING';
  }

  return {
    status,
    approvals: approvers.length,
    rejections,
    remaining: Math.max(0, request.policy.requiredApprovals - approvers.length),
    expiresAt,
    approvers,
  };
}

export interface DecideContext {
  now?: Date;
  /** 调用方声明的目标摘要，必须与请求一致 */
  targetDigest?: string;
}

/** 记录一个决定；不合规即抛错，不产生部分写入 */
export function decide(request: ApprovalRequest, decision: ApprovalDecision, context: DecideContext = {}): ApprovalRequest {
  const now = context.now ?? new Date();
  const state = evaluate(request, now);

  if (state.status === 'EXPIRED') throw new ApprovalError('EXPIRED', '审批已过期');
  if (state.status === 'APPROVED' || state.status === 'REJECTED') {
    throw new ApprovalError('ALREADY_DECIDED', `审批已有结论：${state.status}`);
  }
  if (context.targetDigest !== undefined && context.targetDigest !== request.targetDigest) {
    throw new ApprovalError('DIGEST_MISMATCH', '目标操作摘要不一致，批准不适用');
  }
  if (decision.decision === 'approve' && decision.principalId === request.requesterId && !request.policy.allowRequester) {
    throw new ApprovalError('SELF_APPROVAL', '发起人不能批准自己的请求（四眼原则）');
  }
  const roles = request.policy.approverRoles ?? [];
  if (roles.length > 0 && !roles.includes(decision.role ?? '')) {
    throw new ApprovalError('ROLE_NOT_ALLOWED', `角色 ${decision.role ?? '(未声明)'} 不在允许列表 ${roles.join(',')}`);
  }
  if (request.decisions.some((existing) => existing.nonce === decision.nonce)) {
    throw new ApprovalError('NONCE_REPLAYED', 'nonce 已被使用');
  }
  if (
    decision.decision === 'approve' &&
    request.decisions.some((existing) => existing.decision === 'approve' && existing.principalId === decision.principalId)
  ) {
    throw new ApprovalError('DUPLICATE_APPROVER', '同一人不能重复计数');
  }

  return { ...request, decisions: [...request.decisions, { ...decision, at: decision.at || now.toISOString() }] };
}

/** 生成执行凭据的引用：只有 APPROVED 才给 */
export function authorizationRefOf(request: ApprovalRequest, now: Date = new Date()): string | null {
  const state = evaluate(request, now);
  if (state.status !== 'APPROVED') return null;
  return `authz_${request.id}_${request.targetDigest.slice(0, 12)}`;
}
