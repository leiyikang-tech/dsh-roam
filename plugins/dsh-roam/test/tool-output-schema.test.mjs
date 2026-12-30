/**
 * 工具输出必须匹配自己声明的 schema —— 尤其是**错误分支**。
 *
 * 真实事故（2026-12-29，跨机联调时由对端发现）：
 * `roam_a2a_delegate` 的 4 条失败路径都返回 HTTP 面的信封 `{ error: { code, message } }`，
 * 而它声明的输出 schema 是扁平的 `{ code, message }`（oneOf 的第二个分支）。
 * 结果：只要委派失败，模型看到的是
 *   tool returned invalid output: "value" must match exactly one oneOf branch (matched 0)
 * 而不是可诊断的 `upstream_unavailable`。
 *
 * 这个测试对 8 个工具逐个制造失败输入，并把返回值按声明的 schema 做结构校验，
 * 让"错误分支写错形状"这类问题在 CI 就挂掉，而不是等到跨机联调。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 只实现本仓 schema 用到的子集：type / enum / required / properties / additionalProperties / oneOf / items */
function validate(value, schema, path = '$') {
  const errors = [];
  if (!schema) return errors;

  if (schema.oneOf) {
    const matched = schema.oneOf.filter((branch) => validate(value, branch, path).length === 0);
    if (matched.length !== 1) {
      errors.push(`${path}: oneOf 命中 ${matched.length} 个分支（要求恰好 1 个），值=${JSON.stringify(value)?.slice(0, 120)}`);
    }
    return errors;
  }

  const type = schema.type;
  const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (type === 'object' && actual !== 'object') {
    errors.push(`${path}: 期望 object，实际 ${actual}`);
    return errors;
  }
  if (type === 'string' && actual !== 'string') errors.push(`${path}: 期望 string，实际 ${actual}`);
  if (type === 'integer' && (!Number.isInteger(value))) errors.push(`${path}: 期望 integer，实际 ${actual}`);
  if (type === 'boolean' && actual !== 'boolean') errors.push(`${path}: 期望 boolean，实际 ${actual}`);

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} 不在枚举 ${JSON.stringify(schema.enum)}`);
  }

  if (actual === 'object' && schema.properties) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}.${key}: 缺少必填字段`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in schema.properties)) errors.push(`${path}.${key}: 未声明的字段`);
      }
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (key in value) errors.push(...validate(value[key], sub, `${path}.${key}`));
    }
  }

  if (actual === 'array' && schema.items) {
    value.forEach((item, index) => errors.push(...validate(item, schema.items, `${path}[${index}]`)));
  }

  return errors;
}

async function loadTools() {
  const home = await mkdtemp(join(tmpdir(), 'roam-schema-home-'));
  process.env.DSH_HOME = home;
  await mkdir(join(home, 'roam-ledger'), { recursive: true });

  const tools = new Map();
  const ctx = {
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    inject: () => {},
    effect: (factory) => factory(),
    logger: { info() {}, warn() {}, error() {} },
  };
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?schema=${Date.now()}`);
  const dispose = impl.apply(ctx);
  return { tools, dispose };
}

const invoke = async (tool, args) => {
  const fn = tool.execute ?? tool.run;
  return fn(args, {});
};

// 每个工具一条必然失败的输入；期望是"扁平错误对象"，不是 HTTP 信封
const FAILURES = [
  ['roam_task_create', {}, 'invalid_input'],
  ['roam_task_list', { limit: 0 }, 'invalid_input'],
  ['roam_task_view', { taskId: 'task_nope' }, 'not_found'],
  ['roam_task_update', { taskId: 'task_nope', action: 'start' }, 'not_found'],
  ['roam_task_bind', { taskId: '' }, 'invalid_input'],
  ['roam_task_current', {}, null],
  ['roam_a2a_delegate', { endpoint: 'http://127.0.0.1:1/a2a', text: 'x', timeoutSeconds: 1 }, 'upstream_unavailable'],
  ['roam_task_create', { title: '' }, 'invalid_input'],
];

test('每个工具的错误返回都能通过它自己声明的输出 schema', async () => {
  const { tools, dispose } = await loadTools();
  try {
    assert.equal(tools.size, 11, `工具数应为 11，实际 ${tools.size}`);

    for (const [name, args, expectedCode] of FAILURES) {
      const tool = tools.get(name);
      assert.ok(tool, `没有工具 ${name}`);
      const result = await invoke(tool, args);
      const errors = validate(result, tool.output?.schema ?? {});
      assert.deepEqual(errors, [], `${name} 的输出不符合自己的 schema：${errors.join('; ')}`);
      if (expectedCode) {
        assert.equal(result.code, expectedCode, `${name} 期望错误码 ${expectedCode}，实际 ${result.code}`);
        assert.equal(typeof result.message, 'string');
        assert.ok(result.message.length > 0, `${name} 的错误信息不能为空`);
      }
      assert.ok(!('error' in result), `${name} 不该返回嵌套的 error 信封（那是 HTTP 面的形状）`);
    }
  } finally {
    if (typeof dispose === 'function') dispose();
  }
});

// 只读工具的成功分支也要校验：roam_diagnostics 就是在加了 identity 字段却忘了改 schema 时
// 崩成 "oneOf matched 0" 的——错误分支测过、成功分支没测过，漏洞就在这里。
test('只读工具的成功输出也要能通过自己的 schema', async () => {
  const { tools, dispose } = await loadTools();
  try {
    const created = await invoke(tools.get('roam_task_create'), { title: '成功分支校验', goal: 'schema' });
    const cases = [
      ['roam_task_create', { title: '再来一个' }],
      ['roam_task_list', {}],
      ['roam_task_view', { taskId: created.taskId }],
      ['roam_task_current', {}],
      ['roam_diagnostics', {}],
    ];
    for (const [name, args] of cases) {
      const tool = tools.get(name);
      const result = await invoke(tool, args);
      const errors = validate(result, tool.output?.schema ?? {});
      assert.deepEqual(errors, [], `${name} 成功输出不符合 schema：${errors.join('; ')}`);
    }
  } finally {
    if (typeof dispose === 'function') dispose();
  }
});
