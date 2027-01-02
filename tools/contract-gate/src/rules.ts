/**
 * 契约检查规则（Sprint 0 / S0-1）
 *
 * 这里编码的不是通用 OpenAPI lint，而是《DSH Roam 系统设计说明书》里对本项目有约束力的规则：
 *  - 6.1 通用协议：前缀、包络、错误结构、幂等键、并发版本、分页上限
 *  - 2.5 硬约束：C-04 写操作幂等、C-05 高风险判权、C-06 事件脱敏（由 kernel 保证，不在契约层）
 *  - 附录 B：30 契约 / 101 操作 / 传输分布
 * 任何规则失败都给出可定位的 operationId 与修复指引。
 */
import type { OpenAPI } from './types.ts';

export type Severity = 'error' | 'warn' | 'info';

export interface Finding {
  ruleId: string;
  severity: Severity;
  target: string;
  message: string;
  hint?: string;
}

export interface RuleContext {
  spec: OpenAPI;
  operations: OperationRef[];
  resolve: (ref: string) => unknown;
}

export interface OperationRef {
  operationId: string;
  method: string;
  path: string;
  op: Record<string, unknown>;
  pathItem: Record<string, unknown>;
  source: 'paths' | 'internal' | 'stream';
  transport?: string;
}

export interface Rule {
  id: string;
  description: string;
  severity: Severity;
  check: (ctx: RuleContext) => Finding[];
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const PREFIX = '/api/roam/v1';

export function collectOperations(spec: OpenAPI): OperationRef[] {
  const out: OperationRef[] = [];
  for (const [path, pathItemRaw] of Object.entries(spec.paths ?? {})) {
    const pathItem = pathItemRaw as Record<string, unknown>;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method] as Record<string, unknown> | undefined;
      if (!op) continue;
      out.push({
        operationId: String(op.operationId ?? `${method}:${path}`),
        method: method.toUpperCase(),
        path,
        op,
        pathItem,
        source: 'paths',
      });
    }
  }
  for (const group of spec['x-internal-contracts'] ?? []) {
    for (const op of group.operations ?? []) {
      out.push({
        operationId: op.operationId,
        method: 'INTERNAL',
        path: op.path,
        op: op as unknown as Record<string, unknown>,
        pathItem: {},
        source: 'internal',
      });
    }
  }
  for (const op of spec['x-stream-contracts'] ?? []) {
    out.push({
      operationId: op.operationId,
      method: op.transport,
      path: op.path,
      op: op as unknown as Record<string, unknown>,
      pathItem: {},
      source: 'stream',
      transport: op.transport,
    });
  }
  return out;
}

function isWrite(method: string): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
}

function paramsOf(ctx: RuleContext, ref: OperationRef): Record<string, unknown>[] {
  const list = [
    ...((ref.pathItem.parameters as unknown[]) ?? []),
    ...((ref.op.parameters as unknown[]) ?? []),
  ];
  return list.map((p) => ctx.resolve((p as { $ref?: string }).$ref ?? '') ?? p) as Record<string, unknown>[];
}

function paramByIn(ctx: RuleContext, ref: OperationRef, location: string): Set<string> {
  const names = new Set<string>();
  for (const p of paramsOf(ctx, ref)) {
    if (p.in === location && typeof p.name === 'string') names.add(p.name.toLowerCase());
  }
  return names;
}

function responseOf(ctx: RuleContext, ref: OperationRef, status: string): Record<string, unknown> | undefined {
  const responses = (ref.op.responses as Record<string, unknown>) ?? {};
  const raw = (responses[status] ?? responses[String(Number(status))]) as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  if (typeof raw.$ref === 'string') return ctx.resolve(raw.$ref) as Record<string, unknown> | undefined;
  return raw;
}

function derefSchema(ctx: RuleContext, schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  const s = schema as Record<string, unknown>;
  if (typeof s.$ref === 'string') {
    const resolved = ctx.resolve(s.$ref);
    return resolved ? derefSchema(ctx, resolved) : undefined;
  }
  return s;
}

function bodySchema(ctx: RuleContext, ref: OperationRef): Record<string, unknown> | undefined {
  const rb = ref.op.requestBody as Record<string, unknown> | undefined;
  if (!rb) return undefined;
  const body = typeof rb.$ref === 'string' ? (ctx.resolve(rb.$ref) as Record<string, unknown>) : rb;
  const content = (body.content as Record<string, unknown> | undefined) ?? {};
  const json = content['application/json'] as Record<string, unknown> | undefined;
  return derefSchema(ctx, json?.schema);
}

function propertiesOf(ctx: RuleContext, schema: Record<string, unknown> | undefined): string[] {
  if (!schema) return [];
  const props = (schema.properties as Record<string, unknown> | undefined) ?? {};
  let keys = Object.keys(props);
  const allOf = schema.allOf as unknown[] | undefined;
  if (allOf) {
    for (const part of allOf) {
      keys = keys.concat(propertiesOf(ctx, derefSchema(ctx, part)));
    }
  }
  return keys;
}

function requiredOf(ctx: RuleContext, schema: Record<string, unknown> | undefined): string[] {
  if (!schema) return [];
  const req = (schema.required as string[] | undefined) ?? [];
  const allOf = schema.allOf as unknown[] | undefined;
  if (allOf) {
    for (const part of allOf) {
      req.push(...requiredOf(ctx, derefSchema(ctx, part)));
    }
  }
  return req;
}

export const rules: Rule[] = [
  {
    id: 'C-001',
    description: 'servers 必须声明统一前缀 /api/roam/v1',
    severity: 'error',
    check: (ctx) => {
      const servers = (ctx.spec.servers ?? []).map((s) => s.url);
      if (!servers.some((u) => u.replace(/\/$/, '') === PREFIX)) {
        return [
          {
            ruleId: 'C-001',
            severity: 'error',
            target: 'servers',
            message: `servers 中缺少统一前缀 ${PREFIX}`,
            hint: '说明书 1.1：公网前缀只在 servers 声明',
          },
        ];
      }
      return [];
    },
  },
  {
    id: 'C-002',
    description: 'paths 中不得重复写前缀',
    severity: 'error',
    check: (ctx) =>
      Object.keys(ctx.spec.paths ?? {})
        .filter((p) => p.startsWith(PREFIX))
        .map((p) => ({
          ruleId: 'C-002',
          severity: 'error' as const,
          target: p,
          message: `path 重复包含前缀: ${p}`,
          hint: '去掉 path 中的 /api/roam/v1',
        })),
  },
  {
    id: 'C-003',
    description: 'operationId 全局唯一且为 camelCase',
    severity: 'error',
    check: (ctx) => {
      const findings: Finding[] = [];
      const seen = new Map<string, string>();
      for (const op of ctx.operations) {
        if (!/^[a-z][a-zA-Z0-9]*$/.test(op.operationId)) {
          findings.push({
            ruleId: 'C-003',
            severity: 'error',
            target: op.operationId,
            message: `operationId 非 camelCase: ${op.operationId}`,
          });
        }
        const prev = seen.get(op.operationId);
        if (prev) {
          findings.push({
            ruleId: 'C-003',
            severity: 'error',
            target: op.operationId,
            message: `operationId 重复: ${op.operationId}（${prev} 与 ${op.source}:${op.path}）`,
          });
        } else {
          seen.set(op.operationId, `${op.source}:${op.path}`);
        }
      }
      return findings;
    },
  },
  {
    id: 'C-004',
    description: 'REST 操作必须有 tags 与 summary',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths')
        .flatMap((o) => {
          const out: Finding[] = [];
          const tags = o.op.tags as string[] | undefined;
          if (!tags || tags.length === 0) {
            out.push({
              ruleId: 'C-004',
              severity: 'error',
              target: o.operationId,
              message: '缺少 tags',
            });
          }
          if (!o.op.summary) {
            out.push({
              ruleId: 'C-004',
              severity: 'error',
              target: o.operationId,
              message: '缺少 summary',
            });
          }
          return out;
        }),
  },
  {
    id: 'C-005',
    description: 'REST 操作必须声明 401 与 403（认证/授权失败路径）',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths')
        .flatMap((o) =>
          ['401', '403']
            .filter((code) => !responseOf(ctx, o, code))
            .map((code) => ({
              ruleId: 'C-005',
              severity: 'error' as const,
              target: o.operationId,
              message: `缺少 ${code} 响应`,
              hint: '说明书 6.1.2 要求认证与授权失败路径显式声明',
            })),
        ),
  },
  {
    id: 'C-006',
    description: '写操作必须声明 Idempotency-Key（C-04）',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths' && isWrite(o.method))
        .filter((o) => !paramByIn(ctx, o, 'header').has('idempotency-key'))
        .map((o) => ({
          ruleId: 'C-006',
          severity: 'error' as const,
          target: o.operationId,
          message: '写操作未声明 Idempotency-Key 请求头',
          hint: '说明书 1.1 / 2.3：所有写请求必须携带 Idempotency-Key',
        })),
  },
  {
    id: 'C-007',
    description: 'PUT/PATCH 必须声明 If-Match 或在 body 中声明 expectedVersion',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths' && ['PUT', 'PATCH'].includes(o.method))
        .filter((o) => {
          const hasIfMatch = paramByIn(ctx, o, 'header').has('if-match');
          const props = propertiesOf(ctx, bodySchema(ctx, o));
          return !hasIfMatch && !props.includes('expectedVersion');
        })
        .map((o) => ({
          ruleId: 'C-007',
          severity: 'error' as const,
          target: o.operationId,
          message: '更新操作既无 If-Match 也无 expectedVersion',
          hint: '说明书 1.1 / DP-05：并发更新必须显式化',
        })),
  },
  {
    id: 'C-008',
    description: '列表查询必须声明 limit 与 cursor，且 limit 上限不超过 200',
    severity: 'error',
    check: (ctx) => {
      const findings: Finding[] = [];
      for (const o of ctx.operations) {
        if (o.source !== 'paths' || o.method !== 'GET') continue;
        const ok200 = responseOf(ctx, o, '200');
        if (!ok200) continue;
        const props = propertiesOf(ctx, bodySchema(ctx, o));
        const isList =
          /Page$/.test(JSON.stringify(ok200).slice(0, 400)) && !o.path.includes('{');
        if (!isList && !props.includes('cursor')) continue;
        if (!isList) continue;
        const query = paramByIn(ctx, o, 'query');
        for (const need of ['limit', 'cursor']) {
          if (!query.has(need)) {
            findings.push({
              ruleId: 'C-008',
              severity: 'error',
              target: o.operationId,
              message: `列表接口缺少 ${need} 查询参数`,
              hint: '说明书 6.1.4：limit 默认 50、最大 200；游标不透明',
            });
          }
        }
        for (const p of paramsOf(ctx, o)) {
          if (p.in === 'query' && p.name === 'limit') {
            const schema = (p.schema as Record<string, unknown> | undefined) ?? {};
            const max = schema.maximum as number | undefined;
            if (typeof max === 'number' && max > 200) {
              findings.push({
                ruleId: 'C-008',
                severity: 'error',
                target: o.operationId,
                message: `limit 上限 ${max} 超过 200`,
              });
            }
          }
        }
      }
      return findings;
    },
  },
  {
    id: 'C-009',
    description: '路径参数必须声明',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths')
        .flatMap((o) => {
          const declared = new Set(
            paramsOf(ctx, o)
              .filter((p) => p.in === 'path')
              .map((p) => String(p.name)),
          );
          const inPath = [...o.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
          return inPath
            .filter((name) => !declared.has(name))
            .map((name) => ({
              ruleId: 'C-009',
              severity: 'error' as const,
              target: o.operationId,
              message: `路径参数 {${name}} 未在 parameters 中声明`,
            }));
        }),
  },
  {
    id: 'C-010',
    description: '2xx JSON 响应必须使用 data + meta 包络',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths')
        .flatMap((o) => {
          const out: Finding[] = [];
          for (const status of Object.keys((o.op.responses as Record<string, unknown>) ?? {})) {
            if (!/^2\d\d$/.test(status)) continue;
            const resp = responseOf(ctx, o, status);
            const content = (resp?.content as Record<string, unknown> | undefined) ?? {};
            const json = content['application/json'] as Record<string, unknown> | undefined;
            if (!json) continue;
            const schema = derefSchema(ctx, json.schema);
            const props = propertiesOf(ctx, schema);
            const required = requiredOf(ctx, schema);
            if (!props.includes('data') || !props.includes('meta') || !required.includes('data')) {
              out.push({
                ruleId: 'C-010',
                severity: 'error',
                target: `${o.operationId} ${status}`,
                message: '2xx JSON 响应不是 {data, meta} 包络',
                hint: '说明书 2.1 / 6.1.2',
              });
            }
          }
          return out;
        }),
  },
  {
    id: 'C-011',
    description: '错误响应必须引用统一错误结构（含 code/message/retryable）',
    severity: 'warn',
    check: (ctx) => {
      const findings: Finding[] = [];
      for (const o of ctx.operations) {
        if (o.source !== 'paths') continue;
        for (const status of Object.keys((o.op.responses as Record<string, unknown>) ?? {})) {
          if (!/^[45]\d\d$/.test(status)) continue;
          const resp = responseOf(ctx, o, status);
          if (!resp) continue;
          const content = (resp.content as Record<string, unknown> | undefined) ?? {};
          const json = content['application/json'] as Record<string, unknown> | undefined;
          if (!json) continue;
          const schema = derefSchema(ctx, json.schema);
          const props = propertiesOf(ctx, schema);
          if (!props.includes('error')) {
            findings.push({
              ruleId: 'C-011',
              severity: 'warn',
              target: `${o.operationId} ${status}`,
              message: '错误响应缺少 error 对象',
              hint: '说明书 2.2：{error:{code,message,retryable,details}, meta:{...}}',
            });
          }
        }
      }
      return findings;
    },
  },
  {
    id: 'C-012',
    description: '所有 $ref 必须可解析',
    severity: 'error',
    check: (ctx) => {
      const findings: Finding[] = [];
      const walk = (node: unknown, path: string): void => {
        if (node === null || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach((v, i) => walk(v, `${path}[${i}]`));
          return;
        }
        const obj = node as Record<string, unknown>;
        if (typeof obj.$ref === 'string') {
          if (ctx.resolve(obj.$ref) === undefined) {
            findings.push({
              ruleId: 'C-012',
              severity: 'error',
              target: path,
              message: `无法解析的 $ref: ${obj.$ref}`,
            });
          }
          return;
        }
        for (const [k, v] of Object.entries(obj)) walk(v, `${path}/${k}`);
      };
      walk(ctx.spec, '#');
      return findings;
    },
  },
  {
    id: 'C-013',
    description: '安全方案必须定义且被操作继承',
    severity: 'error',
    check: (ctx) => {
      const schemes = Object.keys(
        (ctx.spec.components?.securitySchemes as Record<string, unknown> | undefined) ?? {},
      );
      if (schemes.length === 0) {
        return [
          {
            ruleId: 'C-013',
            severity: 'error',
            target: 'components.securitySchemes',
            message: '未定义任何安全方案',
          },
        ];
      }
      const global = (ctx.spec.security ?? []).length > 0;
      return ctx.operations
        .filter((o) => o.source === 'paths')
        .filter((o) => !global && ((o.op.security as unknown[]) ?? []).length === 0)
        .map((o) => ({
          ruleId: 'C-013',
          severity: 'error' as const,
          target: o.operationId,
          message: '操作既无全局安全要求也无自身 security',
        }));
    },
  },
  {
    id: 'C-014',
    description: '??????????????? B?30 ?? / 97 ?? / 87 REST / 7 ?? / 3 ???',
    severity: 'error',
    check: (ctx) => {
      const rest = ctx.operations.filter((o) => o.source === 'paths').length;
      const internal = ctx.operations.filter((o) => o.source === 'internal').length;
      const stream = ctx.operations.filter((o) => o.source === 'stream');
      const sse = stream.filter((o) => o.transport === 'SSE').length;
      const ws = stream.filter((o) => o.transport === 'WS').length;
      const contracts = contractIdsOf(ctx.spec);

      const out: Finding[] = [];
      const expect = (label: string, actual: number, expected: number): void => {
        if (actual !== expected) {
          out.push({
            ruleId: 'C-014',
            severity: 'error',
            target: 'inventory',
            message: `${label} 数量不符：实际 ${actual}，期望 ${expected}`,
            hint: '?? B 97 ?????????????? OpenAPI?????????',
          });
        }
      };
      expect('REST 操作', rest, 185);
      expect('内部契约操作', internal, 7);
      expect('SSE 操作', sse, 2);
      expect('WS 操作', ws, 1);
      expect('总操作', rest + internal + sse + ws, 195);
      expect('契约包', contracts.size, EXPECTED_CONTRACTS.length);

      const missing = EXPECTED_CONTRACTS.filter((c) => !contracts.has(c));
      const extra = [...contracts].filter((c) => !EXPECTED_CONTRACTS.includes(c));
      if (missing.length > 0) {
        out.push({
          ruleId: 'C-014',
          severity: 'error',
          target: 'inventory',
          message: `冻结契约包缺失: ${missing.join(', ')}`,
        });
      }
      if (extra.length > 0) {
        out.push({
          ruleId: 'C-014',
          severity: 'warn',
          target: 'inventory',
          message: `出现未登记的契约包: ${extra.join(', ')}`,
          hint: '新增契约需先更新附录 B 与契约矩阵，再改 OpenAPI',
        });
      }
      return out;
    },
  },
  {
    id: 'C-015',
    description: '每个操作都必须能追溯到契约包（description 标注 Contract: API-xxx）',
    severity: 'error',
    check: (ctx) =>
      ctx.operations
        .filter((o) => o.source === 'paths')
        .filter((o) => !/Contract:\s*API-[A-Z0-9-]+/.test(String(o.op.description ?? '')))
        .map((o) => ({
          ruleId: 'C-015',
          severity: 'error' as const,
          target: o.operationId,
          message: '操作未标注契约包（Contract: API-xxx）',
          hint: '契约矩阵与测试追踪依赖该标注；缺失会导致 140 项需求追踪断链',
        })),
  },
];

/** 冻结的 29 个契约包（附录 B / 契约矩阵 V1.1） */
export const EXPECTED_CONTRACTS: readonly string[] = [
  // 执行过程同步与接续（事件流 + 产物 + 断点）：0.1.61 新增
  'API-TS-CONTINUITY',
  // 任务生命周期写入面（线程更新）：0.1.106 新增
  'API-TS-LIFECYCLE',
  // 项目容器 / 成员邀请 / 角色：0.1.62 新增
  'API-PL-PROJECT',
  // 项目资产库（配额/版本）：0.1.64 新增
  'API-PL-ASSET',
  // 任务计划项：0.1.65 新增
  'API-PL-PLAN',
  // 动态流与消息中心：0.1.66 新增
  'API-PL-FEED',
  // 成本归集（只收 token 计数）：0.1.67 新增
  'API-PL-USAGE',
  // 接力包 + 分享链接：0.1.68 新增
  'API-PL-HANDOFF',
  // 站内通知（按人）：0.1.89 新增
  'API-PL-NOTIFY',
  // 项目配置 + preset 包导出：0.1.70 新增
  'API-PL-CONFIG',
  'API-DURABLE',
  'API-SS-001',
  'API-SS-003',
  'API-MB-003',
  'API-MB-004',
  'API-WS-HIERARCHY',
  'API-WS-TEMPLATE',
  'API-WS-CLONE',
  'API-WS-ARCHIVE',
  'API-WS-IMPORT-EXPORT',
  'API-TH-SCHEMA',
  'API-TH-LIFECYCLE',
  'API-TH-BINDING',
  'API-TH-USAGE',
  'API-SS-SESSION',
  'API-SS-STREAM',
  'API-RM-FS',
  'API-RM-PTY',
  'API-RM-TELEMETRY',
  'API-TS-DEADLINE',
  'API-TS-QUERY',
  'API-TS-BOARD',
  'API-TS-RETRY',
  'API-TS-SIDEEFFECT',
  'API-RB-ACL',
  'API-BPM-ADAPTER',
  'API-MOBILE-MEDIA',
  'API-PL-UI',
  'API-NT-SUBSCRIPTION',
  'API-SG-CREDENTIAL',
  'API-SG-DEVICE',
  'API-SG-POLICY-ADMIN',
];

export function contractIdsOf(spec: OpenAPI): Set<string> {
  const ids = new Set<string>();
  for (const pathItem of Object.values(spec.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = (pathItem as Record<string, unknown>)[method] as Record<string, unknown> | undefined;
      const m = /Contract:\s*(API-[A-Z0-9-]+)/.exec(String(op?.description ?? ''));
      if (m) ids.add(m[1]);
    }
  }
  for (const g of spec['x-internal-contracts'] ?? []) ids.add(g.contractId);
  for (const s of spec['x-stream-contracts'] ?? []) ids.add(s.contractId);
  return ids;
}

export function runRules(spec: OpenAPI): Finding[] {
  const operations = collectOperations(spec);
  const resolve = makeResolver(spec);
  const ctx: RuleContext = { spec, operations, resolve };
  const findings: Finding[] = [];
  for (const rule of rules) {
    try {
      findings.push(...rule.check(ctx));
    } catch (err) {
      findings.push({
        ruleId: rule.id,
        severity: 'error',
        target: 'rule-execution',
        message: `规则执行异常: ${(err as Error).message}`,
      });
    }
  }
  return findings;
}

export function makeResolver(spec: OpenAPI): (ref: string) => unknown {
  return (ref: string): unknown => {
    if (!ref.startsWith('#/')) return undefined;
    let node: unknown = spec;
    for (const rawPart of ref.slice(2).split('/')) {
      const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
      if (node === null || typeof node !== 'object') return undefined;
      node = (node as Record<string, unknown>)[part];
      if (node === undefined) return undefined;
    }
    return node;
  };
}
