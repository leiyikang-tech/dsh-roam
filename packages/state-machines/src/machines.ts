/**
 * 12 个核心状态机定义（Sprint 0）
 * 依据：设计说明书 7.5 状态机总表；5.4 Host/Runtime；5.5 Task；5.6 Interaction；5.9 Resource；5.11 Media。
 * 规则：终态不可逆；每个转换必须有命令名；有条件的转换带 guard（fail-closed）。
 */
import type { Machine } from './types.ts';

export type WorkspaceState = 'ACTIVE' | 'ARCHIVING' | 'ARCHIVED' | 'RESTORING' | 'PURGED';
export const workspaceMachine: Machine<WorkspaceState> = {
  name: 'Workspace',
  states: ['ACTIVE', 'ARCHIVING', 'ARCHIVED', 'RESTORING', 'PURGED'],
  initial: ['ACTIVE'],
  terminal: ['PURGED'],
  invariants: ['归档前必须检查活动 Task/Session 关联', 'PURGE 受保留期与审计策略约束'],
  transitions: [
    { from: 'ACTIVE', to: 'ARCHIVING', on: 'archive.requested', ref: '5.8.3' },
    { from: 'ARCHIVING', to: 'ARCHIVED', on: 'archive.completed', ref: '5.8.3' },
    { from: 'ARCHIVING', to: 'ACTIVE', on: 'archive.failed', kind: 'compensation', ref: '7.4' },
    { from: 'ARCHIVED', to: 'RESTORING', on: 'restore.requested', ref: '5.8.3' },
    { from: 'RESTORING', to: 'ACTIVE', on: 'restore.completed', ref: '5.8.3' },
    { from: 'ARCHIVED', to: 'PURGED', on: 'purge.requested', guard: 'retentionElapsedAndNoActiveRefs', ref: '5.8.3' },
  ],
};

export type ResourceState = 'DRAFT' | 'PUBLISHED' | 'ACTIVE' | 'SUSPENDED' | 'DEPRECATED' | 'REVOKED';
export const resourceMachine: Machine<ResourceState> = {
  name: 'Resource',
  states: ['DRAFT', 'PUBLISHED', 'ACTIVE', 'SUSPENDED', 'DEPRECATED', 'REVOKED'],
  initial: ['DRAFT'],
  terminal: ['REVOKED'],
  invariants: ['已发布版本不可原位修改', 'REVOKED 不可逆', '解析时每次在线重判 lifecycle/ACL/版本/依赖'],
  transitions: [
    { from: 'DRAFT', to: 'PUBLISHED', on: 'resource.publish', ref: '5.9' },
    { from: 'PUBLISHED', to: 'ACTIVE', on: 'resource.activate', ref: '5.9' },
    { from: 'ACTIVE', to: 'SUSPENDED', on: 'resource.suspend', ref: '5.9' },
    { from: 'SUSPENDED', to: 'ACTIVE', on: 'resource.resume', ref: '5.9' },
    { from: 'ACTIVE', to: 'DEPRECATED', on: 'resource.deprecate', ref: '5.9' },
    { from: 'DEPRECATED', to: 'REVOKED', on: 'resource.revoke', guard: 'noActiveBindings', ref: '5.9' },
    { from: 'ACTIVE', to: 'REVOKED', on: 'resource.revoke', guard: 'noActiveBindings', ref: '5.9' },
    { from: 'SUSPENDED', to: 'REVOKED', on: 'resource.revoke', guard: 'noActiveBindings', ref: '5.9' },
    { from: 'DRAFT', to: 'REVOKED', on: 'resource.abandon', ref: '5.9' },
  ],
};

export type HostState = 'REGISTERING' | 'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'DRAINING' | 'DISABLED' | 'RECOVERING';
export const hostMachine: Machine<HostState> = {
  name: 'Host',
  states: ['REGISTERING', 'ONLINE', 'DEGRADED', 'OFFLINE', 'DRAINING', 'DISABLED', 'RECOVERING'],
  initial: ['REGISTERING'],
  terminal: ['DISABLED'],
  invariants: ['Host 离线不自动推断任务失败', '心跳丢失先 DEGRADED，超阈值后 OFFLINE'],
  transitions: [
    { from: 'REGISTERING', to: 'ONLINE', on: 'host.attested', ref: '5.4.1' },
    { from: 'ONLINE', to: 'DEGRADED', on: 'host.heartbeat.missed', ref: '5.4.1' },
    { from: 'DEGRADED', to: 'ONLINE', on: 'host.heartbeat.restored', ref: '5.4.1' },
    { from: 'DEGRADED', to: 'OFFLINE', on: 'host.heartbeat.lost', ref: '5.4.1' },
    { from: 'ONLINE', to: 'DRAINING', on: 'host.drain.requested', ref: '5.4.1' },
    { from: 'DEGRADED', to: 'DRAINING', on: 'host.drain.requested', ref: '5.4.1' },
    { from: 'OFFLINE', to: 'RECOVERING', on: 'host.heartbeat.restored', ref: '5.4.1' },
    { from: 'RECOVERING', to: 'ONLINE', on: 'host.recovered', guard: 'runtimeStateReconciled', ref: '5.4.1' },
    { from: 'RECOVERING', to: 'DEGRADED', on: 'host.recover.partial', ref: '5.4.1' },
    { from: 'RECOVERING', to: 'OFFLINE', on: 'host.recover.failed', ref: '5.4.1' },
    { from: 'DRAINING', to: 'DISABLED', on: 'host.disabled', guard: 'noActiveRuntime', ref: '5.4.1' },
    { from: 'OFFLINE', to: 'DISABLED', on: 'host.disabled', guard: 'noActiveRuntime', ref: '5.4.1' },
  ],
};

export type RuntimeState = 'REQUESTED' | 'STARTING' | 'RUNNING' | 'UNRESPONSIVE' | 'RECOVERING' | 'STOPPING' | 'STOPPED' | 'FAILED';
export const runtimeMachine: Machine<RuntimeState> = {
  name: 'Runtime',
  states: ['REQUESTED', 'STARTING', 'RUNNING', 'UNRESPONSIVE', 'RECOVERING', 'STOPPING', 'STOPPED', 'FAILED'],
  initial: ['REQUESTED'],
  terminal: ['STOPPED', 'FAILED'],
  invariants: ['Runtime 不是授权主体', '启动/恢复前必须重验委托、资源权限与配额'],
  transitions: [
    { from: 'REQUESTED', to: 'STARTING', on: 'runtime.start', ref: '5.4.2' },
    { from: 'STARTING', to: 'RUNNING', on: 'runtime.started', ref: '5.4.2' },
    { from: 'STARTING', to: 'FAILED', on: 'runtime.start.failed', ref: '5.4.2' },
    { from: 'RUNNING', to: 'STOPPING', on: 'runtime.stop.requested', ref: '5.4.2' },
    { from: 'STOPPING', to: 'STOPPED', on: 'runtime.stopped', ref: '5.4.2' },
    { from: 'RUNNING', to: 'UNRESPONSIVE', on: 'runtime.heartbeat.lost', ref: '5.4.2' },
    { from: 'UNRESPONSIVE', to: 'RECOVERING', on: 'runtime.recover.requested', ref: '5.4.2' },
    { from: 'RECOVERING', to: 'RUNNING', on: 'runtime.recovered', ref: '5.4.2' },
    { from: 'RECOVERING', to: 'FAILED', on: 'runtime.recover.failed', ref: '5.4.2' },
    { from: 'RUNNING', to: 'FAILED', on: 'runtime.crashed', ref: '5.4.2' },
  ],
};

export type TaskState = 'QUEUED' | 'RUNNING' | 'WAITING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export const taskMachine: Machine<TaskState> = {
  name: 'RootTask',
  states: ['QUEUED', 'RUNNING', 'WAITING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'],
  initial: ['QUEUED'],
  terminal: ['COMPLETED', 'CANCELLED'],
  invariants: [
    '状态只能由 Task Coordinator 写入',
    'WAITING 表示等待人工/外部依赖，不代表 Agent Loop 在运行',
    'FAILED→QUEUED 仅显式重试且命中白名单；重试前必须对账副作用',
  ],
  transitions: [
    { from: 'QUEUED', to: 'RUNNING', on: 'task.start', ref: '5.5.1' },
    { from: 'RUNNING', to: 'WAITING', on: 'task.wait', guard: 'interactionPendingOrExternalDep', ref: '5.5.2' },
    { from: 'WAITING', to: 'RUNNING', on: 'task.resume', guard: 'decisionApprovedAndDelegationValid', ref: '5.5.2' },
    { from: 'RUNNING', to: 'PAUSED', on: 'task.pause', guard: 'safePointReached', ref: '5.5.1' },
    { from: 'WAITING', to: 'PAUSED', on: 'task.pause', ref: '5.5.1' },
    { from: 'PAUSED', to: 'QUEUED', on: 'task.requeue', ref: '5.5.1' },
    { from: 'PAUSED', to: 'RUNNING', on: 'task.resume', ref: '5.5.1' },
    { from: 'RUNNING', to: 'COMPLETED', on: 'task.complete', ref: '5.5.1' },
    { from: 'RUNNING', to: 'FAILED', on: 'task.fail', ref: '5.5.1' },
    { from: 'WAITING', to: 'FAILED', on: 'task.fail', guard: 'decisionRejectedOrExpired', ref: '5.5.2' },
    { from: 'FAILED', to: 'QUEUED', on: 'task.retry', guard: 'retryAllowlistedAndSideEffectsReconciled', kind: 'retry', ref: '5.5.3' },
    { from: 'QUEUED', to: 'CANCELLED', on: 'task.cancel', ref: '5.5.1' },
    { from: 'RUNNING', to: 'CANCELLED', on: 'task.cancel', ref: '5.5.1' },
    { from: 'WAITING', to: 'CANCELLED', on: 'task.cancel', ref: '5.5.1' },
    { from: 'PAUSED', to: 'CANCELLED', on: 'task.cancel', ref: '5.5.1' },
  ],
};

export type InteractionState = 'CREATED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'NEEDS_INPUT' | 'EXPIRED' | 'CANCELLED';
export const interactionMachine: Machine<InteractionState> = {
  name: 'Interaction',
  states: ['CREATED', 'PENDING', 'APPROVED', 'REJECTED', 'NEEDS_INPUT', 'EXPIRED', 'CANCELLED'],
  initial: ['CREATED'],
  terminal: ['APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'],
  invariants: [
    '终态不可回到 PENDING',
    '参数摘要变化必须新版本或新请求',
    'NEEDS_INPUT→PENDING 必须生成新的 requestVersion',
  ],
  transitions: [
    { from: 'CREATED', to: 'PENDING', on: 'interaction.dispatch', ref: '5.6.1' },
    { from: 'PENDING', to: 'APPROVED', on: 'interaction.approve', guard: 'digestVersionNonceValid', ref: '5.6.2' },
    { from: 'PENDING', to: 'REJECTED', on: 'interaction.reject', guard: 'digestVersionNonceValid', ref: '5.6.2' },
    { from: 'PENDING', to: 'NEEDS_INPUT', on: 'interaction.request_input', ref: '5.6.1' },
    { from: 'NEEDS_INPUT', to: 'PENDING', on: 'interaction.revised', guard: 'newRequestVersion', ref: '5.6.1' },
    { from: 'PENDING', to: 'EXPIRED', on: 'interaction.expire', ref: '5.5.3' },
    { from: 'NEEDS_INPUT', to: 'EXPIRED', on: 'interaction.expire', ref: '5.5.3' },
    { from: 'PENDING', to: 'CANCELLED', on: 'interaction.cancel', ref: '5.5.3' },
    { from: 'NEEDS_INPUT', to: 'CANCELLED', on: 'interaction.cancel', ref: '5.5.3' },
  ],
};

export type BpmApprovalState = 'SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'TIMED_OUT';
export const bpmApprovalMachine: Machine<BpmApprovalState> = {
  name: 'BpmApproval',
  states: ['SUBMITTED', 'PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'TIMED_OUT'],
  initial: ['SUBMITTED'],
  terminal: ['APPROVED', 'REJECTED', 'CANCELLED', 'TIMED_OUT'],
  invariants: ['BPM 是业务审批权威，Roam 不复制其状态机', 'BPM APPROVED 不自动授予工具权限'],
  transitions: [
    { from: 'SUBMITTED', to: 'PENDING', on: 'bpm.accepted', ref: '5.6.4' },
    { from: 'PENDING', to: 'APPROVED', on: 'bpm.approved', ref: '5.6.4' },
    { from: 'PENDING', to: 'REJECTED', on: 'bpm.rejected', ref: '5.6.4' },
    { from: 'PENDING', to: 'CANCELLED', on: 'bpm.cancelled', ref: '5.6.4' },
    { from: 'PENDING', to: 'TIMED_OUT', on: 'bpm.timeout', ref: '5.6.4' },
    { from: 'SUBMITTED', to: 'CANCELLED', on: 'bpm.cancelled', ref: '5.6.4' },
  ],
};

export type SideEffectState = 'INTENT' | 'IN_PROGRESS' | 'COMMITTED' | 'NOT_STARTED' | 'UNKNOWN';
export const sideEffectMachine: Machine<SideEffectState> = {
  name: 'SideEffect',
  states: ['INTENT', 'IN_PROGRESS', 'COMMITTED', 'NOT_STARTED', 'UNKNOWN'],
  initial: ['INTENT'],
  terminal: ['COMMITTED', 'NOT_STARTED'],
  invariants: ['外部调用前必须持久化 INTENT', 'UNKNOWN 必须先对账，不得盲重试'],
  transitions: [
    { from: 'INTENT', to: 'IN_PROGRESS', on: 'sideeffect.execute', ref: '5.5.3' },
    { from: 'IN_PROGRESS', to: 'COMMITTED', on: 'sideeffect.confirmed', ref: '5.5.3' },
    { from: 'IN_PROGRESS', to: 'UNKNOWN', on: 'sideeffect.timeout', ref: '5.5.3' },
    { from: 'UNKNOWN', to: 'COMMITTED', on: 'sideeffect.reconciled', guard: 'observedCommitted', ref: '5.5.3' },
    { from: 'UNKNOWN', to: 'NOT_STARTED', on: 'sideeffect.reconciled', guard: 'observedNotStarted', ref: '5.5.3' },
    { from: 'INTENT', to: 'NOT_STARTED', on: 'sideeffect.aborted', ref: '5.5.3' },
  ],
};

export type MediaState = 'CREATED' | 'UPLOADING' | 'SCANNING' | 'AVAILABLE' | 'REJECTED' | 'EXPIRED';
export const mediaMachine: Machine<MediaState> = {
  name: 'Media',
  states: ['CREATED', 'UPLOADING', 'SCANNING', 'AVAILABLE', 'REJECTED', 'EXPIRED'],
  initial: ['CREATED'],
  terminal: ['AVAILABLE', 'REJECTED', 'EXPIRED'],
  invariants: ['扫描通过前 Agent 不可读取（含预览）'],
  transitions: [
    { from: 'CREATED', to: 'UPLOADING', on: 'media.chunk.received', ref: '5.11' },
    { from: 'UPLOADING', to: 'SCANNING', on: 'media.upload.completed', ref: '5.11' },
    { from: 'SCANNING', to: 'AVAILABLE', on: 'media.scan.passed', ref: '5.11' },
    { from: 'SCANNING', to: 'REJECTED', on: 'media.scan.rejected', ref: '5.11' },
    { from: 'CREATED', to: 'EXPIRED', on: 'media.expired', ref: '5.11' },
    { from: 'UPLOADING', to: 'EXPIRED', on: 'media.expired', ref: '5.11' },
  ],
};

export type DelegationState = 'ACTIVE' | 'EXPIRED' | 'REVOKED';
export const delegationMachine: Machine<DelegationState> = {
  name: 'Delegation',
  states: ['ACTIVE', 'EXPIRED', 'REVOKED'],
  initial: ['ACTIVE'],
  terminal: ['EXPIRED', 'REVOKED'],
  invariants: ['子委托只能收缩', '撤销父委托级联撤销子委托与租约'],
  transitions: [
    { from: 'ACTIVE', to: 'EXPIRED', on: 'delegation.expired', ref: '5.7.1' },
    { from: 'ACTIVE', to: 'REVOKED', on: 'delegation.revoked', ref: '5.7.1' },
  ],
};

export type CredentialLeaseState = 'ISSUED' | 'ACTIVE' | 'EXPIRED' | 'REVOKED';
export const credentialLeaseMachine: Machine<CredentialLeaseState> = {
  name: 'CredentialLease',
  states: ['ISSUED', 'ACTIVE', 'EXPIRED', 'REVOKED'],
  initial: ['ISSUED'],
  terminal: ['EXPIRED', 'REVOKED'],
  invariants: ['秘密只在 Vault/HSM，Roam 只存 leaseRef/credentialRef'],
  transitions: [
    { from: 'ISSUED', to: 'ACTIVE', on: 'lease.activated', ref: '8.4' },
    { from: 'ISSUED', to: 'REVOKED', on: 'lease.revoked', ref: '8.4' },
    { from: 'ISSUED', to: 'EXPIRED', on: 'lease.expired', ref: '8.4' },
    { from: 'ACTIVE', to: 'EXPIRED', on: 'lease.expired', ref: '8.4' },
    { from: 'ACTIVE', to: 'REVOKED', on: 'lease.revoked', ref: '8.4' },
  ],
};

export type DeviceState = 'PENDING_ATTESTATION' | 'TRUSTED' | 'RESTRICTED' | 'REVOKED';
export const deviceMachine: Machine<DeviceState> = {
  name: 'Device',
  states: ['PENDING_ATTESTATION', 'TRUSTED', 'RESTRICTED', 'REVOKED'],
  initial: ['PENDING_ATTESTATION'],
  terminal: ['REVOKED'],
  invariants: ['Device 不是 Principal，只影响访问风险'],
  transitions: [
    { from: 'PENDING_ATTESTATION', to: 'TRUSTED', on: 'device.attested', guard: 'attestationValid', ref: '8.5' },
    { from: 'TRUSTED', to: 'RESTRICTED', on: 'device.risk.elevated', ref: '8.5' },
    { from: 'RESTRICTED', to: 'TRUSTED', on: 'device.risk.cleared', ref: '8.5' },
    { from: 'TRUSTED', to: 'REVOKED', on: 'device.revoked', ref: '8.5' },
    { from: 'RESTRICTED', to: 'REVOKED', on: 'device.revoked', ref: '8.5' },
    { from: 'PENDING_ATTESTATION', to: 'REVOKED', on: 'device.revoked', ref: '8.5' },
  ],
};

export const MACHINES = {
  Workspace: workspaceMachine,
  Resource: resourceMachine,
  Host: hostMachine,
  Runtime: runtimeMachine,
  RootTask: taskMachine,
  Interaction: interactionMachine,
  BpmApproval: bpmApprovalMachine,
  SideEffect: sideEffectMachine,
  Media: mediaMachine,
  Delegation: delegationMachine,
  CredentialLease: credentialLeaseMachine,
  Device: deviceMachine,
} as const;

export type MachineName = keyof typeof MACHINES;
