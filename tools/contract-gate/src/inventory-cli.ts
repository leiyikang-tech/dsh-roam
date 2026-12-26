#!/usr/bin/env node
/**
 * 从冻结的 OpenAPI 生成完整操作清单（含状态码、参数、请求/响应 schema 引用），
 * 作为路由注册、契约一致性测试与文档的单一来源。
 *   node tools/contract-gate/src/inventory-cli.ts
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSpec } from './gate.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const specPath = resolve(repoRoot, 'contracts/openapi/dsh-roam.v1.1.yaml');
const outPath = resolve(repoRoot, 'contracts/openapi/.operations.json');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const spec = loadSpec(specPath) as unknown as Record<string, any>;

const operations: any[] = [];

const collectFromPath = (path: string, item: any): void => {
  for (const method of METHODS) {
    const op = item?.[method];
    if (!op) continue;
    const responses = Object.keys(op.responses ?? {});
    const success = responses.filter((s) => /^2/.test(s)).sort()[0] ?? '200';
    operations.push({
      operationId: op.operationId,
      method: method.toUpperCase(),
      path,
      source: 'paths',
      transport: null,
      tags: op.tags ?? [],
      contract: /Contract:\s*(API-[A-Z0-9-]+)/.exec(String(op.description ?? ''))?.[1] ?? null,
      summary: op.summary ?? null,
      successStatus: Number(success),
      errorStatuses: responses.filter((s) => /^[45]/.test(s)).map(Number),
      parameters: (op.parameters ?? []).map((p: any) => ({ name: p.name, in: p.in, required: Boolean(p.required) })),
      requestBodyRequired: Boolean(op.requestBody?.required),
      requestSchema: op.requestBody?.content?.['application/json']?.schema?.$ref ?? null,
      responseSchema:
        op.responses?.[success]?.content?.['application/json']?.schema?.$ref ??
        op.responses?.[success]?.content?.['text/event-stream']?.schema?.$ref ??
        null,
      security: op.security ?? spec.security ?? [],
    });
  }
};

for (const [path, item] of Object.entries(spec.paths ?? {})) collectFromPath(path, item);

for (const group of spec['x-internal-contracts'] ?? []) {
  for (const op of group.operations ?? []) {
    operations.push({
      operationId: op.operationId,
      method: String(op.transport ?? 'INTERNAL').toUpperCase(),
      path: op.path ?? null,
      source: 'internal',
      transport: 'INTERNAL',
      tags: group.tags ?? ['internal'],
      contract: group.contractId,
      summary: op.summary ?? null,
      successStatus: null,
      errorStatuses: [],
      parameters: [],
      requestBodyRequired: false,
      requestSchema: null,
      responseSchema: null,
      security: [],
    });
  }
}

for (const stream of spec['x-stream-contracts'] ?? []) {
  operations.push({
    operationId: stream.operationId,
    method: String(stream.transport ?? 'SSE').toUpperCase() === 'WS' ? 'WS' : 'SSE',
    path: stream.path ?? null,
    source: 'stream',
    transport: stream.transport ?? 'SSE',
    tags: stream.tags ?? ['stream'],
    contract: stream.contractId,
    summary: stream.summary ?? null,
    successStatus: 200,
    errorStatuses: [401, 403, 410],
    parameters: [],
    requestBodyRequired: false,
    requestSchema: null,
    responseSchema: null,
    security: [],
  });
}

operations.sort((a, b) => (a.operationId < b.operationId ? -1 : 1));
const byContract: Record<string, number> = {};
for (const op of operations) byContract[op.contract ?? 'unlabeled'] = (byContract[op.contract ?? 'unlabeled'] ?? 0) + 1;

writeFileSync(
  outPath,
  `${JSON.stringify(
    {
      spec: spec.info?.version ?? 'unknown',
      generatedAt: new Date().toISOString(),
      total: operations.length,
      transport: {
        rest: operations.filter((o) => o.source === 'paths').length,
        internal: operations.filter((o) => o.source === 'internal').length,
        sse: operations.filter((o) => o.transport === 'SSE').length,
        ws: operations.filter((o) => o.transport === 'WS').length,
      },
      contracts: byContract,
      operations,
    },
    null,
    2,
  )}\n`,
  'utf8',
);
console.log(`已生成 ${outPath}（${operations.length} 项操作）`);
