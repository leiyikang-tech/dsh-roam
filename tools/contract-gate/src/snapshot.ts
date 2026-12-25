/**
 * 契约快照与破坏性变更检测（S0-1）
 *
 * 冻结后的契约不能被悄悄改掉：每次 CI 都与基线快照比对，破坏性变更必须显式升主版本。
 * 判定口径（对应说明书 6.6）：
 *  - 删除 operationId / 改 method / 改 path / 新增必填字段 / 删除响应码 / 删除枚举值 / 参数变必填 → 破坏性
 *  - 新增可选字段、新增响应码、新增枚举值 → 兼容，仅记录
 */
import type { Finding } from './rules.ts';

export interface OperationSnapshot {
  method: string;
  path: string;
  source: 'paths' | 'internal' | 'stream';
  requestProps: string[];
  requestRequired: string[];
  responseStatuses: string[];
  params: string[];
  enums: Record<string, string[]>;
}

export interface ContractSnapshot {
  version: number;
  generatedAt: string;
  operations: Record<string, OperationSnapshot>;
}

export const SNAPSHOT_VERSION = 1;

export function diffSnapshots(prev: ContractSnapshot, next: ContractSnapshot): Finding[] {
  const findings: Finding[] = [];
  const add = (
    severity: Finding['severity'],
    target: string,
    message: string,
    hint?: string,
  ): void => {
    findings.push({ ruleId: 'D-001', severity, target, message, ...(hint ? { hint } : {}) });
  };

  for (const [opId, before] of Object.entries(prev.operations)) {
    const after = next.operations[opId];
    if (!after) {
      add('error', opId, '契约删除了已冻结的 operationId', '删除必须升主版本并同步契约矩阵与测试');
      continue;
    }
    if (before.method !== after.method) {
      add('error', opId, `method 变更: ${before.method} → ${after.method}`);
    }
    if (before.path !== after.path) {
      add('error', opId, `path 变更: ${before.path} → ${after.path}`);
    }

    for (const required of after.requestRequired) {
      if (!before.requestRequired.includes(required)) {
        add('error', `${opId}.request`, `新增必填请求字段: ${required}`, '新增必填字段属于破坏性变更');
      }
    }
    for (const prop of before.requestRequired) {
      if (!after.requestRequired.includes(prop) && after.requestProps.includes(prop)) {
        add('info', `${opId}.request`, `字段由必填改为可选: ${prop}`);
      }
    }
    for (const prop of before.requestProps) {
      if (!after.requestProps.includes(prop)) {
        add('warn', `${opId}.request`, `删除请求字段: ${prop}`, '若客户端仍发送该字段需确认可忽略');
      }
    }

    for (const status of before.responseStatuses) {
      if (!after.responseStatuses.includes(status)) {
        add('error', `${opId}.responses`, `删除响应码: ${status}`);
      }
    }
    for (const status of after.responseStatuses) {
      if (!before.responseStatuses.includes(status)) {
        add('info', `${opId}.responses`, `新增响应码: ${status}`);
      }
    }

    for (const param of before.params) {
      if (!after.params.includes(param)) {
        add('error', `${opId}.params`, `删除参数: ${param}`);
      } else {
        const [name, location, required] = param.split(':');
        const afterParam = after.params.find((p) => p === param) as string;
        const afterRequired = afterParam.split(':')[2];
        if (required === 'optional' && afterRequired === 'required') {
          add('error', `${opId}.params`, `参数由可选改为必填: ${name} (${location})`);
        }
      }
    }
    for (const param of after.params) {
      if (!before.params.includes(param)) {
        const [, location, required] = param.split(':');
        if (required === 'required') {
          add('error', `${opId}.params`, `新增必填参数: ${param} (${location})`);
        } else {
          add('info', `${opId}.params`, `新增可选参数: ${param}`);
        }
      }
    }

    for (const [pointer, values] of Object.entries(before.enums)) {
      const afterValues = after.enums[pointer];
      if (!afterValues) continue;
      for (const v of values) {
        if (!afterValues.includes(v)) {
          add('error', `${opId}.enum`, `删除枚举值 ${pointer} = ${v}`);
        }
      }
      for (const v of afterValues) {
        if (!values.includes(v)) add('info', `${opId}.enum`, `新增枚举值 ${pointer} = ${v}`);
      }
    }
  }

  for (const opId of Object.keys(next.operations)) {
    if (!prev.operations[opId]) {
      findings.push({
        ruleId: 'D-001',
        severity: 'info',
        target: opId,
        message: '新增操作（向后兼容，需补测试与契约矩阵）',
      });
    }
  }
  return findings;
}
