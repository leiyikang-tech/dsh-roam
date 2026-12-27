/**
 * REST 写操作 → Outbox 事件的映射。
 *
 * 放在这里而不是 api-runtime 里，是因为"哪个路径属于哪个事件族"是领域知识；
 * api-runtime 只负责"写成功了就调它一次"。
 *
 * 规则（宁可少发，也不乱发）：
 *   - 只映射 2xx 且带 `data.id` 的响应：没有聚合 id 就没有聚合版本，发出去也没法去重；
 *   - 版本取 `data.version`（文档存储的乐观锁版本），缺失时退化为 1；
 *   - 事件类型统一为 `<族>.changed`，payload 只带 operationId/status/资源 id，不带业务正文
 *     （正文可能含敏感字段，Outbox 的敏感字段检查会直接拒绝）。
 */
import { createEvent, type Clock, type EventEnvelope } from '../../../packages/kernel/src/index.ts';

/** 路径首段 → 事件族；未列出的路径不产生事件 */
const FAMILY_BY_SEGMENT: Record<string, string> = {
  workspaces: 'roam.workspace',
  'workspace-templates': 'roam.workspace',
  resources: 'roam.resource',
  'resource-type-schemas': 'roam.resource',
  sessions: 'roam.session',
  tasks: 'roam.task',
  interactions: 'roam.interaction',
  media: 'roam.media',
  'notification-subscriptions': 'roam.notification',
  'notification-reminders': 'roam.notification',
  hosts: 'roam.host',
  runtimes: 'roam.runtime',
  devices: 'roam.device',
  credentials: 'roam.credential',
  policies: 'roam.policy',
  delegations: 'roam.session',
  'audit-events': 'roam.audit',
};

export interface OutboxMappingInput {
  operationId: string;
  /** 去掉 /api/roam/v1 前缀后的路径 */
  path: string;
  tenantId: string;
  principalId: string;
  deviceId: string;
  status: number;
  responseBody: unknown;
}

export function toOutboxEvent(input: OutboxMappingInput, clock: Clock): EventEnvelope | null {
  if (input.status >= 300) return null;

  const data = (input.responseBody as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== 'object') return null;

  const id = typeof data.id === 'string' ? data.id : null;
  if (!id) return null;

  const segment = input.path.split('?')[0].split('/').filter(Boolean)[0] ?? '';
  const family = FAMILY_BY_SEGMENT[segment];
  if (!family) return null;

  const version = Number(data.version);

  return createEvent(
    {
      eventType: `${family}.changed`,
      tenantId: input.tenantId,
      principalId: input.principalId,
      aggregateType: family.split('.').pop() ?? 'resource',
      aggregateId: id,
      aggregateVersion: Number.isFinite(version) && version > 0 ? version : 1,
      payload: {
        operationId: input.operationId,
        status: input.status,
        resourceId: id,
        deviceId: input.deviceId,
      },
    },
    clock,
  );
}
