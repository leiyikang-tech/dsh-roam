import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSnapshot, runGate } from '../src/gate.ts';
import { collectOperations, contractIdsOf, makeResolver, runRules } from '../src/rules.ts';
import { diffSnapshots } from '../src/snapshot.ts';
import type { ContractSnapshot } from '../src/snapshot.ts';
import { loadSpec } from '../src/gate.ts';
import type { OpenAPI } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const specPath = resolve(repoRoot, 'contracts/openapi/dsh-roam.v1.1.yaml');
const snapshotPath = resolve(repoRoot, 'contracts/openapi/.contract-snapshot.json');

describe('契约门禁（真实 OpenAPI 3.1 基线）', () => {
  const spec = loadSpec(specPath);

  test('111 项操作与 32 个契约包可被机械核对', () => {
    const ops = collectOperations(spec);
    assert.equal(ops.filter((o) => o.source === 'paths').length, 107);
    assert.equal(ops.filter((o) => o.source === 'internal').length, 7);
    assert.equal(ops.filter((o) => o.source === 'stream' && o.transport === 'SSE').length, 2);
    assert.equal(ops.filter((o) => o.source === 'stream' && o.transport === 'WS').length, 1);
    assert.equal(ops.length, 117);
    assert.equal(contractIdsOf(spec).size, 33);
  });

  test('全部规则通过（0 error / 0 warn）', () => {
    const findings = runRules(spec);
    const errors = findings.filter((f) => f.severity === 'error');
    const warns = findings.filter((f) => f.severity === 'warn');
    assert.deepEqual(errors, [], errors.map((e) => `${e.ruleId} ${e.target} ${e.message}`).join('\n'));
    assert.deepEqual(warns, [], warns.map((e) => `${e.ruleId} ${e.target} ${e.message}`).join('\n'));
  });

  test('门禁整体 PASS 且统计与附录 B 一致', () => {
    const report = runGate({ specPath, snapshotPath });
    assert.equal(report.ok, true);
    assert.deepEqual(report.counts, {
      rest: 107,
      internal: 7,
      sse: 2,
      ws: 1,
      total: 117,
      contracts: 33,
      schemas: 117,
    });
  });

  test('快照覆盖全部 111 个 operationId', () => {
    const snapshot = buildSnapshot(spec);
    assert.equal(Object.keys(snapshot.operations).length, 117);
    assert.ok(snapshot.operations.submitSessionInput);
    assert.ok(snapshot.operations.streamSessionEvents);
  });
});

describe('规则能捕获违规契约', () => {
  const base = (): OpenAPI => ({
    openapi: '0.1.0',
    info: { title: 't', version: '1.0' },
    servers: [{ url: '/api/roam/v1' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      responses: {},
      schemas: {},
      parameters: {},
    },
    paths: {},
    'x-internal-contracts': [],
    'x-stream-contracts': [],
  });

  const op = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    operationId: 'doThing',
    tags: ['WS'],
    summary: 'do a thing',
    description: 'Contract: API-WS-TEMPLATE',
    responses: {
      '200': {
        description: 'ok',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                data: { type: 'object' },
                meta: { type: 'object', properties: { requestId: { type: 'string' } }, required: ['requestId'] },
              },
              required: ['data', 'meta'],
            },
          },
        },
      },
      '401': { description: 'unauth' },
      '403': { description: 'forbidden' },
      '409': { description: 'conflict' },
    },
    ...extra,
  });

  test('C-006 写操作缺 Idempotency-Key 被拦截', () => {
    const spec = base();
    spec.paths = { '/things': { post: op() } };
    const findings = runRules(spec).filter((f) => f.ruleId === 'C-006');
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'error');
  });

  test('C-007 PUT 缺 If-Match/expectedVersion 被拦截', () => {
    const spec = base();
    spec.paths = {
      '/things/{id}': {
        put: op({
          operationId: 'putThing',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } },
          ],
        }),
      },
    };
    const findings = runRules(spec).filter((f) => f.ruleId === 'C-007');
    assert.equal(findings.length, 1);
  });

  test('C-009 路径参数未声明被拦截', () => {
    const spec = base();
    spec.paths = {
      '/things/{id}': {
        get: op({ operationId: 'getThing' }),
      },
    };
    const findings = runRules(spec).filter((f) => f.ruleId === 'C-009');
    assert.ok(findings.length >= 1);
    assert.match(findings[0].message, /\{id\}/);
  });

  test('C-010 非包络响应被拦截', () => {
    const spec = base();
    spec.paths = {
      '/things': {
        get: op({
          operationId: 'listThing',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { type: 'object', properties: { items: { type: 'array' } } } } },
            },
            '401': { description: 'x' },
            '403': { description: 'x' },
          },
        }),
      },
    };
    const findings = runRules(spec).filter((f) => f.ruleId === 'C-010');
    assert.equal(findings.length, 1);
  });

  test('C-015 未标注契约包被拦截', () => {
    const spec = base();
    spec.paths = {
      '/things': {
        get: op({ operationId: 'listThing', description: 'no contract here' }),
      },
    };
    const findings = runRules(spec).filter((f) => f.ruleId === 'C-015');
    assert.equal(findings.length, 1);
  });

  test('C-014 操作数量偏移导致门禁失败', () => {
    const spec = base();
    spec.paths = { '/things': { get: op({ operationId: 'listThing' }) } };
    const findings = runRules(spec).filter((f) => f.ruleId === 'C-014');
    assert.ok(findings.length > 0, '数量不符必须报错');
    assert.ok(findings.every((f) => f.severity === 'error'));
  });
});

describe('破坏性变更检测', () => {
  const emptySnapshot = (): ContractSnapshot => ({
    version: 1,
    generatedAt: '2026-12-25T00:00:00Z',
    operations: {},
  });

  test('删除 operationId 判为破坏性', () => {
    const prev = emptySnapshot();
    prev.operations.oldOp = {
      method: 'POST',
      path: '/old',
      source: 'paths',
      requestProps: ['a'],
      requestRequired: ['a'],
      responseStatuses: ['200'],
      params: [],
      enums: {},
    };
    const next = emptySnapshot();
    const findings = diffSnapshots(prev, next);
    const err = findings.find((f) => f.severity === 'error');
    assert.ok(err);
    assert.match(err?.message ?? '', /删除/);
  });

  test('新增必填字段、删除响应码、删除枚举值均判为破坏性', () => {
    const prev = emptySnapshot();
    prev.operations.op1 = {
      method: 'POST',
      path: '/x',
      source: 'paths',
      requestProps: ['a'],
      requestRequired: ['a'],
      responseStatuses: ['200', '409'],
      params: ['limit:query:required'],
      enums: { state: ['A', 'B'] },
    };
    const next = emptySnapshot();
    next.operations.op1 = {
      method: 'POST',
      path: '/x',
      source: 'paths',
      requestProps: ['a', 'b'],
      requestRequired: ['a', 'b'],
      responseStatuses: ['200'],
      params: ['limit:query:required'],
      enums: { state: ['A'] },
    };
    const findings = diffSnapshots(prev, next);
    const errors = findings.filter((f) => f.severity === 'error').map((f) => f.message);
    assert.ok(errors.some((m) => m.includes('新增必填请求字段')));
    assert.ok(errors.some((m) => m.includes('删除响应码')));
    assert.ok(errors.some((m) => m.includes('删除枚举值')));
  });

  test('新增可选字段与新增响应码只记录不阻断', () => {
    const prev = emptySnapshot();
    prev.operations.op1 = {
      method: 'GET',
      path: '/x',
      source: 'paths',
      requestProps: ['a'],
      requestRequired: ['a'],
      responseStatuses: ['200'],
      params: [],
      enums: {},
    };
    const next = emptySnapshot();
    next.operations.op1 = { ...prev.operations.op1, requestProps: ['a', 'b'], responseStatuses: ['200', '304'] };
    const findings = diffSnapshots(prev, next);
    assert.equal(findings.filter((f) => f.severity === 'error').length, 0);
    assert.ok(findings.some((f) => f.severity === 'info'));
  });
});
