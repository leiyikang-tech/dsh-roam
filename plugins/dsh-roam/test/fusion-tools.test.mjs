/**
 * 融合 pi-roam-projects 的 6 个 Agent 工具：注册、参数、以及"真的打到对的地方"。
 *
 * 这组用例的重点不是"工具有没有注册"，而是：
 *   1) 每个工具都带了参数 schema（没有 schema 的工具模型不会用）；
 *   2) run 真的调了正确的 HTTP 方法与路径（用假 fetch 记录）；
 *   3) 没配控制面时说人话，而不是抛异常；
 *   4) widget 的提示里明确写了"不要执行"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const impl = await import(pathToFileURL(join(repo, 'plugins', 'dsh-roam', 'impl', 'v1.js')).href);

function registerTools() {
  const tools = new Map();
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    events: { on() { return () => {}; } },
    on() { return () => {}; },
    effect() { return () => {}; },
    get() { return undefined; },
  };
  impl.apply(ctx);
  return tools;
}

const tools = registerTools();
const NEW_TOOLS = [
  'roam_project_brief',
  'roam_thread_note',
  'roam_project_remember',
  'roam_project_edit_memory',
  'roam_project_add_files',
  'roam_artifact_show',
];

test('新工具：6 个都注册了，且都带参数 schema', () => {
  for (const name of NEW_TOOLS) {
    const definition = tools.get(name);
    assert.ok(definition, `${name} 应当注册`);
    assert.ok(definition.parameters, `${name} 应当有参数 schema`);
    assert.equal(definition.parameters.type, 'object');
    assert.ok(definition.description.length > 20, `${name} 的描述要能让人看懂`);
  }
});

test('新工具：没配控制面时说人话，不抛异常', async () => {
  const saved = process.env.ROAM_API_URL;
  const savedHome = process.env.DSH_HOME;
  delete process.env.ROAM_API_URL;
  // 账本目录里的 remote.json 也会被当成配置，所以这里指到一个空目录
  process.env.DSH_HOME = join(here, 'fixtures', 'empty-home');
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_project_brief').execute({ projectId: 'prj_x' }, {});
    assert.equal(result.code, 'not_configured');
    assert.match(result.message, /ROAM_API_URL/);
  } finally {
    if (saved !== undefined) process.env.ROAM_API_URL = saved;
    if (savedHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedHome;
  }
});

/** 装一个假控制面：记录请求，返回固定形状 */
function withFakeControlPlane(reply) {
  const calls = [];
  const original = globalThis.fetch;
  process.env.ROAM_API_URL = 'http://roam.test';
  process.env.ROAM_API_TOKEN = 'tok';
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null });
    return {
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      async json() {
        return reply.body;
      },
      async text() {
        return JSON.stringify(reply.body);
      },
    };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

test('roam_project_brief：GET /projects/{id}/context，并带上"不是授权"的提醒', async () => {
  const fake = withFakeControlPlane({
    body: { data: { text: '项目指令：先读 README', instruction: '先读 README', memoryCount: 2, pinCount: 1, revision: 'r1' } },
  });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_project_brief').execute({ projectId: 'prj_1' }, {});
    assert.equal(fake.calls.length, 1);
    assert.match(fake.calls[0].url, /\/projects\/prj_1\/context$/);
    assert.equal(fake.calls[0].method, 'GET');
    assert.equal(result.text, '项目指令：先读 README');
    assert.match(result.note, /不是授权/);
  } finally {
    fake.restore();
  }
});

test('roam_thread_note：POST /tasks/{id}/thread，把 line/steps 原样带上', async () => {
  const fake = withFakeControlPlane({ body: { data: { group: 'working', line: '在改结账', stepsDone: 1, stepsTotal: 3 } } });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain
      .get('roam_thread_note')
      .execute({ taskId: 't_1', line: '在改结账', steps: [{ title: 'a', done: true }] }, {});
    assert.match(fake.calls[0].url, /\/tasks\/t_1\/thread$/);
    assert.equal(fake.calls[0].method, 'POST');
    assert.equal(fake.calls[0].body.line, '在改结账');
    assert.equal(result.group, 'working');
    assert.equal(result.stepsTotal, 3);
  } finally {
    fake.restore();
  }
});

test('roam_thread_note：什么都不给要拒绝，而不是发一个空请求', async () => {
  const fake = withFakeControlPlane({ body: { data: {} } });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_thread_note').execute({ taskId: 't_1' }, {});
    assert.equal(result.code, 'invalid_input');
    assert.equal(fake.calls.length, 0, '不该白发一个请求');
  } finally {
    fake.restore();
  }
});

test('roam_project_remember：POST /projects/{id}/memory', async () => {
  const fake = withFakeControlPlane({ body: { data: { memoryId: 'pmem_1', line: '结账要跑两遍测试' } } });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_project_remember').execute({ projectId: 'prj_1', line: '结账要跑两遍测试' }, {});
    assert.match(fake.calls[0].url, /\/projects\/prj_1\/memory$/);
    assert.equal(fake.calls[0].method, 'POST');
    assert.equal(result.memoryId, 'pmem_1');
    assert.match(result.note, /不是授权/);
  } finally {
    fake.restore();
  }
});

test('roam_project_edit_memory：PATCH 到指定记忆，409 映射成 conflict', async () => {
  const fake = withFakeControlPlane({ status: 409, body: { error: { message: '要替换的内容已经变了' } } });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain
      .get('roam_project_edit_memory')
      .execute({ projectId: 'prj_1', memoryId: 'pmem_1', old: '旧内容', new: '新内容' }, {});
    assert.match(fake.calls[0].url, /\/projects\/prj_1\/memory\/pmem_1$/);
    assert.equal(fake.calls[0].method, 'PATCH');
    assert.equal(result.code, 'conflict');
    assert.match(result.message, /已经变了/);
  } finally {
    fake.restore();
  }
});

test('roam_project_add_files：POST /pins，kind 非法直接拒绝', async () => {
  const fake = withFakeControlPlane({ body: { data: { pinId: 'ppin_1' } } });
  try {
    const toolsAgain = registerTools();
    const bad = await toolsAgain.get('roam_project_add_files').execute({ projectId: 'prj_1', kind: 'video', id: 'x' }, {});
    assert.equal(bad.code, 'invalid_input');

    const ok = await toolsAgain.get('roam_project_add_files').execute({ projectId: 'prj_1', kind: 'file', id: 'src/a.ts' }, {});
    assert.match(fake.calls[0].url, /\/projects\/prj_1\/pins$/);
    assert.equal(fake.calls[0].body.kind, 'file');
    assert.equal(ok.pinId, 'ppin_1');
  } finally {
    fake.restore();
  }
});

test('roam_artifact_show：widget 要明确提示"不要执行"', async () => {
  const fake = withFakeControlPlane({
    body: { data: { kind: 'widget', title: '看板', content: '<script>alert(1)</script>', sandboxed: true } },
  });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_artifact_show').execute({ projectId: 'prj_1', artifactId: 'art_1' }, {});
    assert.match(fake.calls[0].url, /\/projects\/prj_1\/artifacts\/art_1$/);
    assert.equal(result.sandboxed, true);
    assert.match(result.note, /不要执行/);
  } finally {
    fake.restore();
  }
});

test('roam_thread_note：线程干完会带 settle（问题 + 三个选项）', async () => {
  const fake = withFakeControlPlane({
    body: {
      data: {
        group: 'idle',
        line: '做完了',
        settle: {
          needed: true,
          ask: '这条线程干完了，还没说下一步：等你看、在等人，还是没事了？',
          options: [
            { value: 'ready', label: '等你看', how: 'status=ready' },
            { value: 'waiting', label: '在等人', how: 'status=waiting' },
            { value: 'idle', label: '没事了', how: 'resolve=true' },
          ],
        },
      },
    },
  });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_thread_note').execute({ taskId: 't_9', line: '做完了' }, {});
    assert.equal(result.settle.needed, true);
    assert.equal(result.settle.options.length, 3);

    const rendered = toolsAgain.get('roam_thread_note').output.render({}, result);
    const text = rendered.map((part) => part.text).join('\n');
    assert.match(text, /该给结论了/);
    assert.match(text, /等你看/);
  } finally {
    fake.restore();
  }
});

test('roam_thread_note：没有结论可给时，输出里不该多出这一段', async () => {
  const fake = withFakeControlPlane({
    body: { data: { group: 'working', line: '在改', settle: { needed: false, ask: '', options: [] } } },
  });
  try {
    const toolsAgain = registerTools();
    const result = await toolsAgain.get('roam_thread_note').execute({ taskId: 't_10', line: '在改' }, {});
    assert.equal(result.settle, undefined);
    const text = toolsAgain.get('roam_thread_note').output.render({}, result).map((part) => part.text).join('\n');
    assert.doesNotMatch(text, /该给结论了/);
  } finally {
    fake.restore();
  }
});
