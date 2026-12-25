/**
 * 契约门禁主流程：加载 → 结构检查 → 规则检查 → 快照比对 → 报告
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { collectOperations, contractIdsOf, makeResolver, runRules } from './rules.ts';
import type { Finding, RuleContext } from './rules.ts';
import { SNAPSHOT_VERSION, diffSnapshots } from './snapshot.ts';
import type { ContractSnapshot, OperationSnapshot } from './snapshot.ts';
import type { OpenAPI } from './types.ts';

export interface GateOptions {
  specPath: string;
  snapshotPath: string;
  updateSnapshot?: boolean;
}

export interface GateReport {
  ok: boolean;
  specVersion: string;
  counts: {
    rest: number;
    internal: number;
    sse: number;
    ws: number;
    total: number;
    contracts: number;
    schemas: number;
  };
  findings: Finding[];
  snapshotWritten: boolean;
}

export function loadSpec(specPath: string): OpenAPI {
  const raw = readFileSync(specPath, 'utf8');
  return parseYaml(raw) as OpenAPI;
}

function collectEnums(
  schema: unknown,
  resolve: (ref: string) => unknown,
  prefix: string,
  depth: number,
  out: Record<string, string[]>,
): void {
  if (depth > 4 || schema === null || typeof schema !== 'object') return;
  let node = schema as Record<string, unknown>;
  if (typeof node.$ref === 'string') {
    const resolved = resolve(node.$ref);
    if (!resolved) return;
    node = resolved as Record<string, unknown>;
  }
  if (Array.isArray(node.enum)) {
    out[prefix || '#'] = node.enum.map((v) => String(v));
  }
  const props = node.properties as Record<string, unknown> | undefined;
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      collectEnums(v, resolve, prefix ? `${prefix}.${k}` : k, depth + 1, out);
    }
  }
  const items = node.items as unknown;
  if (items) collectEnums(items, resolve, `${prefix}[]`, depth + 1, out);
}

function bodySchemaOf(ctx: RuleContext, op: Record<string, unknown>): Record<string, unknown> | undefined {
  const rb = op.requestBody as Record<string, unknown> | undefined;
  if (!rb) return undefined;
  const body = typeof rb.$ref === 'string' ? (ctx.resolve(rb.$ref) as Record<string, unknown>) : rb;
  const content = (body.content as Record<string, unknown> | undefined) ?? {};
  const json = content['application/json'] as Record<string, unknown> | undefined;
  let schema = json?.schema as Record<string, unknown> | undefined;
  if (schema && typeof schema.$ref === 'string') {
    schema = ctx.resolve(schema.$ref) as Record<string, unknown> | undefined;
  }
  return schema;
}

function propsOf(schema: Record<string, unknown> | undefined, resolve: (r: string) => unknown): string[] {
  if (!schema) return [];
  const collect = (s: Record<string, unknown>): string[] => {
    let keys = Object.keys((s.properties as Record<string, unknown> | undefined) ?? {});
    for (const part of (s.allOf as unknown[] | undefined) ?? []) {
      const resolved =
        typeof (part as { $ref?: string }).$ref === 'string'
          ? (resolve((part as { $ref: string }).$ref) as Record<string, unknown> | undefined)
          : (part as Record<string, unknown>);
      if (resolved) keys = keys.concat(collect(resolved));
    }
    return keys;
  };
  return [...new Set(collect(schema))];
}

function requiredOf(schema: Record<string, unknown> | undefined, resolve: (r: string) => unknown): string[] {
  if (!schema) return [];
  const collect = (s: Record<string, unknown>): string[] => {
    let keys = [...((s.required as string[] | undefined) ?? [])];
    for (const part of (s.allOf as unknown[] | undefined) ?? []) {
      const resolved =
        typeof (part as { $ref?: string }).$ref === 'string'
          ? (resolve((part as { $ref: string }).$ref) as Record<string, unknown> | undefined)
          : (part as Record<string, unknown>);
      if (resolved) keys = keys.concat(collect(resolved));
    }
    return keys;
  };
  return [...new Set(collect(schema))];
}

export function buildSnapshot(spec: OpenAPI): ContractSnapshot {
  const resolve = makeResolver(spec);
  const operations: Record<string, OperationSnapshot> = {};
  const ctx: RuleContext = { spec, operations: collectOperations(spec), resolve };

  for (const op of ctx.operations) {
    const schema = bodySchemaOf(ctx, op.op);
    const enums: Record<string, string[]> = {};
    collectEnums(schema, resolve, '', 0, enums);

    const params = [
      ...((op.pathItem.parameters as unknown[]) ?? []),
      ...((op.op.parameters as unknown[]) ?? []),
    ]
      .map((p) => {
        const raw = (p as { $ref?: string }).$ref ? (resolve((p as { $ref: string }).$ref) as Record<string, unknown>) : (p as Record<string, unknown>);
        return `${String(raw.name)}:${String(raw.in)}:${raw.required === true ? 'required' : 'optional'}`;
      })
      .sort();

    operations[op.operationId] = {
      method: op.method,
      path: op.path,
      source: op.source,
      requestProps: propsOf(schema, resolve).sort(),
      requestRequired: requiredOf(schema, resolve).sort(),
      responseStatuses: Object.keys((op.op.responses as Record<string, unknown>) ?? {}).sort(),
      params,
      enums,
    };
  }

  return {
    version: SNAPSHOT_VERSION,
    generatedAt: new Date().toISOString(),
    operations,
  };
}

export function runGate(options: GateOptions): GateReport {
  const spec = loadSpec(options.specPath);
  const ruleFindings = runRules(spec);
  const snapshot = buildSnapshot(spec);

  const ctx = {
    spec,
    operations: collectOperations(spec),
    resolve: makeResolver(spec),
  };
  const rest = ctx.operations.filter((o) => o.source === 'paths').length;
  const internal = ctx.operations.filter((o) => o.source === 'internal').length;
  const sse = ctx.operations.filter((o) => o.source === 'stream' && o.transport === 'SSE').length;
  const ws = ctx.operations.filter((o) => o.source === 'stream' && o.transport === 'WS').length;
  const contracts = contractIdsOf(spec);

  let findings: Finding[] = [...ruleFindings];
  let snapshotWritten = false;

  if (options.updateSnapshot || !existsSync(options.snapshotPath)) {
    writeFileSync(options.snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    snapshotWritten = true;
  } else {
    const prev = JSON.parse(readFileSync(options.snapshotPath, 'utf8')) as ContractSnapshot;
    findings = findings.concat(diffSnapshots(prev, snapshot));
  }

  const ok = findings.every((f) => f.severity !== 'error');

  return {
    ok,
    specVersion: spec.info?.version ?? 'unknown',
    counts: {
      rest,
      internal,
      sse,
      ws,
      total: rest + internal + sse + ws,
      contracts: contracts.size,
      schemas: Object.keys(spec.components?.schemas ?? {}).length,
    },
    findings,
    snapshotWritten,
  };
}

export function formatReport(report: GateReport): string {
  const lines: string[] = [];
  const bySeverity = { error: 0, warn: 0, info: 0 };
  for (const f of report.findings) bySeverity[f.severity] += 1;

  lines.push(`契约门禁：${report.ok ? 'PASS' : 'FAIL'}（spec ${report.specVersion}）`);
  lines.push(
    `操作统计：REST ${report.counts.rest} / 内部 ${report.counts.internal} / SSE ${report.counts.sse} / WS ${report.counts.ws} = ${report.counts.total}`,
  );
  lines.push(
    `契约覆盖：${report.counts.contracts} 个契约包；Schema ${report.counts.schemas} 个`,
  );
  lines.push(`问题：error ${bySeverity.error} / warn ${bySeverity.warn} / info ${bySeverity.info}`);
  if (report.snapshotWritten) lines.push('快照：已写入（本次为基线生成）');

  const ordered = [...report.findings].sort((a, b) => {
    const rank = { error: 0, warn: 1, info: 2 };
    return rank[a.severity] - rank[b.severity];
  });
  if (ordered.length > 0) {
    lines.push('');
    for (const f of ordered.slice(0, 80)) {
      lines.push(`  [${f.severity.toUpperCase()}] ${f.ruleId} ${f.target}: ${f.message}`);
      if (f.hint) lines.push(`         ↳ ${f.hint}`);
    }
    if (ordered.length > 80) lines.push(`  ... 其余 ${ordered.length - 80} 条省略`);
  }
  return lines.join('\n');
}
