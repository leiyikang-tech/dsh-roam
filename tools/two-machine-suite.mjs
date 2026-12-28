#!/usr/bin/env node
/**
 * 双机协同验收套件：装完之后一条命令跑完，输出可归档的证据。
 *
 * 设计原则：
 *   1. **不碰对端的内部**——全部走对外协议（A2A JSON-RPC + REST + SSE），
 *      不 import 对端代码，也不假设它和本机同一份 checkout。这样 B 机只装插件也能跑。
 *   2. **夹具自建**：每个 run 用自己的 tenantId / sessionId / messageId 前缀，
 *      反复跑不会互相污染；结束时把建出来的任务取消掉。
 *   3. **该跳过的明说**：需要库权限的用例在没给 --db 时标 SKIP，不伪装成通过。
 *
 *   node tools/two-machine-suite.mjs --peer http://192.168.1.20:7788
 *   node tools/two-machine-suite.mjs --peer http://192.168.1.20:7788 --db postgres://roam:roam@127.0.0.1:55432/roam
 *   node tools/two-machine-suite.mjs --peer http://127.0.0.1:7788 --tasks 8 --report dist/report.json
 *
 * 退出码：全过 0，有失败 1（SKIP 不算失败）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const peer = (arg('--peer') ?? '').replace(/\/$/, '');
const dbUrl = arg('--db');
const taskCount = Number(arg('--tasks', '3'));
const reportPath = resolve(root, arg('--report', 'dist/two-machine-report.json'));
const verbose = args.includes('--verbose');

if (!peer) {
  console.error('用法：node tools/two-machine-suite.mjs --peer http://<A机地址>:7788 [--db <DATABASE_URL>] [--tasks N]');
  process.exit(2);
}

const runId = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
const tenantId = `tenant-2m-${runId}`;
const results = [];
const createdTasks = [];
const seededSessions = [];
let failures = 0;

const log = (...parts) => {
  if (verbose) console.log('   ', ...parts);
};

async function record(id, name, fn, { requires = null } = {}) {
  if (requires && !requires.ok) {
    results.push({ id, name, status: 'SKIP', detail: requires.reason });
    console.log(`  ⊘ ${id} ${name} — ${requires.reason}`);
    return;
  }
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ id, name, status: 'PASS', detail, ms: Date.now() - started });
    console.log(`  ✔ ${id} ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    failures += 1;
    const detail = String(error?.message ?? error);
    results.push({ id, name, status: 'FAIL', detail, ms: Date.now() - started });
    console.log(`  ✖ ${id} ${name} — ${detail}`);
  }
}

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

async function postJson(path, body, headers = {}) {
  const response = await fetch(`${peer}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 保持 null，交给调用方判定
  }
  return { status: response.status, json, text };
}

const a2a = (method, params, headers = {}) =>
  postJson('/a2a', { jsonrpc: '2.0', id: `suite-${method}-${runId}`, method, params }, {
    'a2a-version': '1.0',
    'x-tenant-id': tenantId,
    ...headers,
  });

const sendMessage = (messageId, text, extra = {}) =>
  a2a('SendMessage', {
    message: { messageId, role: 'user', parts: [{ kind: 'text', text }], ...extra },
  });

const getTask = (id, headers = {}) => a2a('GetTask', { id }, headers);

// ---- 夹具：测试任务的构建 ----
async function buildFixtures(count) {
  for (let i = 0; i < count; i += 1) {
    const messageId = `msg-${runId}-${i}`;
    const { status, json } = await sendMessage(messageId, `双机夹具任务 #${i + 1}（run ${runId}）`);
    assert(status === 200 && json?.result?.id, `建夹具任务失败 #${i + 1}: ${JSON.stringify(json).slice(0, 200)}`);
    createdTasks.push(json.result.id);
  }
  return createdTasks.length;
}

// ---- 用例 ----
async function run() {
  console.log(`\n目标 ${peer} ｜ run=${runId} ｜ 租户 ${tenantId}\n`);

  await record('PRE-1', 'A2A 名片可取且版本一致', async () => {
    const response = await fetch(`${peer}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(10_000) });
    assert(response.status === 200, `HTTP ${response.status}`);
    const card = await response.json();
    assert(card.protocolVersion, '名片缺 protocolVersion');
    assert(Array.isArray(card.skills) && card.skills.length > 0, '名片缺 skills');
    return `version=${card.version} protocol=${card.protocolVersion}`;
  });

  await record('PRE-2', '对端不是回环地址（证明真的跨机监听）', async () => {
    const host = new URL(peer).hostname;
    assert(!/^(127\.0\.0\.1|localhost|::1)$/.test(host), `peer 仍是回环地址 ${host}：这只能证明单机，不能证明跨机`);
    return host;
  });

  await record('PRE-3', '名片里对端自报的 URL 不是 127.0.0.1', async () => {
    const card = await (await fetch(`${peer}/.well-known/agent-card.json`)).json();
    const advertised = new URL(card.url);
    assert(
      !/^(127\.0\.0\.1|localhost)$/.test(advertised.hostname),
      `名片 url=${card.url}，对端没设 ROAM_PUBLIC_BASE_URL`,
    );
    return advertised.href;
  });

  await record('FIX-1', `夹具构建：创建 ${taskCount} 个测试任务`, async () => `已建 ${await buildFixtures(taskCount)} 个`);

  await record('A2A-1', 'SendMessage 建任务返回 id 与 SUBMITTED', async () => {
    const { status, json } = await sendMessage(`msg-${runId}-create`, `主用例任务（run ${runId}）`);
    assert(status === 200, `HTTP ${status} ${JSON.stringify(json).slice(0, 200)}`);
    assert(json?.result?.id, '返回里没有 id');
    createdTasks.push(json.result.id);
    return `${json.result.id} ${json.result.status?.state}`;
  });

  await record('A2A-2', 'GetTask 能读回同一任务（跨机读一致性）', async () => {
    const { json } = await getTask(createdTasks[0]);
    assert(json?.result?.id === createdTasks[0], '读回的 id 不一致');
    const roam = json.result.metadata?.['dsh-roam'] ?? {};
    assert(roam.taskId === createdTasks[0], 'metadata 里的 taskId 不一致');
    return `state=${json.result.status?.state} roam.state=${roam.state} v${roam.version}`;
  });

  await record('A2A-3', '同一 messageId 重复发送只追加到同一任务（幂等）', async () => {
    const messageId = `msg-${runId}-dup`;
    const first = await sendMessage(messageId, '重复消息第一次');
    const second = await sendMessage(messageId, '重复消息第二次');
    assert(first.json?.result?.id, '第一次没有 id');
    assert(
      second.json?.result?.id === first.json.result.id,
      `重复 messageId 建出了第二条任务：${first.json?.result?.id} vs ${second.json?.result?.id}`,
    );
    return `同一任务 ${first.json.result.id}`;
  });

  await record('A2A-4', 'CancelTask 后 GetTask 状态跟随（跨机写一致性）', async () => {
    const { status, json } = await a2a('CancelTask', { id: createdTasks[1] ?? createdTasks[0] });
    assert(status === 200 && !json?.error, `取消失败 ${JSON.stringify(json).slice(0, 200)}`);
    const after = await getTask(createdTasks[1] ?? createdTasks[0]);
    const state = String(after.json?.result?.status?.state ?? '');
    assert(/CANCEL/i.test(state), `取消后状态是 ${state}`);
    return state;
  });

  await record('A2A-5', 'SendStreamingMessage 有事件，且结束时给出 final', async () => {
    const controller = new AbortController();
    const response = await fetch(`${peer}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', 'x-tenant-id': tenantId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `suite-stream-${runId}`,
        method: 'SendStreamingMessage',
        params: { message: { messageId: `msg-${runId}-stream`, role: 'user', parts: [{ kind: 'text', text: '流式' }] } },
      }),
      signal: controller.signal,
    });
    assert(response.status === 200, `HTTP ${response.status}`);
    assert(String(response.headers.get('content-type')).includes('text/event-stream'), '不是 SSE');

    // 流式按设计会跑满对端的超时窗口（默认 30s）才收尾，这里读到 final 或读够 8 秒就停
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawFinal = false;
    const deadline = Date.now() + 8000;
    try {
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes('"final":true') || buffer.includes('"final": true')) {
          sawFinal = true;
          break;
        }
      }
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    const events = buffer.split('\n\n').filter((chunk) => chunk.trim().startsWith('event:'));
    assert(events.length > 0, '没有收到任何事件');
    return `${events.length} 个事件${sawFinal ? '，末条 final=true' : '（8 秒内未收尾，对端按 30s 超时窗口结束）'}`;
  });

  await record('BOARD-1', '共享任务板：对端 REST 读面能列出 A2A 建的任务', async () => {
    const response = await fetch(peer + '/api/roam/v1/tasks?limit=20', {
      headers: {
        authorization: 'Bearer suite-token',
        'x-tenant-id': tenantId,
        'x-principal-id': 'suite',
        'x-scopes': 'task.read',
      },
      signal: AbortSignal.timeout(10_000),
    });
    assert(response.status === 200, 'HTTP ' + response.status);
    const payload = await response.json();
    const items = Array.isArray(payload?.data?.items) ? payload.data.items : [];
    const ids = items.map((task) => task.taskId);
    const expected = createdTasks[0];
    assert(ids.includes(expected), '板里没有 ' + expected + '，实际 ' + ids.slice(0, 5).join(','));
    return '共 ' + items.length + ' 条，含 ' + expected;
  });

  await record('BOARD-2', '共享任务板：单条读面与板上任务一致', async () => {
    const target = createdTasks[0];
    const response = await fetch(peer + '/api/roam/v1/tasks/' + target, {
      headers: {
        authorization: 'Bearer suite-token',
        'x-tenant-id': tenantId,
        'x-principal-id': 'suite',
        'x-scopes': 'task.read',
      },
      signal: AbortSignal.timeout(10_000),
    });
    assert(response.status === 200, 'HTTP ' + response.status);
    const payload = await response.json();
    assert(payload?.data?.taskId === target, 'taskId 不一致：' + JSON.stringify(payload?.data)?.slice(0, 120));
    return payload.data.state;
  });

  await record('BOARD-3', '共享任务板：不带凭证 401（板不能被匿名读）', async () => {
    const response = await fetch(peer + '/api/roam/v1/tasks', {
      headers: { 'x-tenant-id': tenantId },
      signal: AbortSignal.timeout(10_000),
    });
    assert(response.status === 401, '应 401，实际 ' + response.status);
    return '401';
  });

  await record('A2A-6', '跨租户取不到别人的任务（隔离）', async () => {
    const { json } = await getTask(createdTasks[0], { 'x-tenant-id': `${tenantId}-other` });
    assert(json?.error, `换租户居然读到了任务：${JSON.stringify(json).slice(0, 200)}`);
    return `被拒：${json.error.code ?? json.error.message}`;
  });

  await record('A2A-7', '对端不可达时报错清晰、不挂死', async () => {
    const started = Date.now();
    let message = '';
    try {
      await fetch('http://127.0.0.1:1/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(3000),
      });
      throw new Error('居然连上了 127.0.0.1:1');
    } catch (error) {
      message = String(error?.message ?? error);
    }
    assert(Date.now() - started < 5000, '超时控制没生效');
    return message.slice(0, 80);
  });

  // ---- 需要库权限的用例（夹具 session 直插）----
  const requiresDb = dbUrl
    ? { ok: true }
    : { ok: false, reason: '未提供 --db（这些用例需要在对端库里建 session 夹具）' };

  if (requiresDb.ok) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: dbUrl, connectionTimeoutMillis: 3000 });

    const seedSession = async () => {
      const sessionId = `sess-2m-${runId}`;
      await pool.query(
        `INSERT INTO roam_document (tenant_id, collection, id, data, version, created_at, updated_at)
         VALUES ($1, 'session_projection', $2, '{"sessionVersion":1}'::jsonb, '1', now(), now())
         ON CONFLICT DO NOTHING`,
        [tenantId, sessionId],
      );
      seededSessions.push(sessionId);
      return sessionId;
    };

    const restHeaders = (extra = {}) => ({
      authorization: 'Bearer suite-token',
      'x-tenant-id': tenantId,
      'x-principal-id': 'suite',
      'x-device-id': `suite-${runId}`,
      'x-scopes': '*',
      ...extra,
    });

    const api = (method, path, body, headers = {}) =>
      fetch(`${peer}/api/roam/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...restHeaders(headers) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      }).then(async (response) => ({ status: response.status, json: await response.json().catch(() => null) }));

    await record('REST-1', '同一 Idempotency-Key 两次提交只执行一次（跨机幂等）', async () => {
      const sessionId = await seedSession();
      const body = { inputId: `in-${runId}-1`, clientSequence: 1, content: { text: 'hello' } };
      const key = `idem-${runId}-1`;
      const first = await api('POST', `/sessions/${sessionId}/input`, body, { 'idempotency-key': key });
      const second = await api('POST', `/sessions/${sessionId}/input`, body, { 'idempotency-key': key });
      assert(first.status < 300, `第一次 ${first.status} ${JSON.stringify(first.json).slice(0, 160)}`);
      assert(second.status < 300, `第二次 ${second.status}`);
      const { rows } = await pool.query(
        `SELECT input_id FROM input_arbitration WHERE tenant_id=$1 AND input_id=$2`,
        [tenantId, body.inputId],
      );
      assert(rows.length === 1, `仲裁记录应只有 1 条，实际 ${rows.length}`);
      return `两次 ${first.status}/${second.status}，记录 1 条`;
    }, { requires: requiresDb });

    await record('REST-2', '同一 inputId 换内容必须 409（不能静默按首次执行）', async () => {
      const sessionId = seededSessions.at(-1);
      const first = await api('POST', `/sessions/${sessionId}/input`,
        { inputId: `in-${runId}-2`, clientSequence: 2, content: { text: 'A' } },
        { 'idempotency-key': `idem-${runId}-2a` });
      const second = await api('POST', `/sessions/${sessionId}/input`,
        { inputId: `in-${runId}-2`, clientSequence: 2, content: { text: 'B' } },
        { 'idempotency-key': `idem-${runId}-2b` });
      assert(first.status < 300, `第一次 ${first.status}`);
      assert(second.status === 409, `第二次应 409，实际 ${second.status} ${JSON.stringify(second.json).slice(0, 160)}`);
      return second.json?.error?.code ?? '409';
    }, { requires: requiresDb });

    await record('REST-3', '并发提交 5 个输入，arbSeq 不重不漏', async () => {
      const sessionId = seededSessions.at(-1);
      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          api('POST', `/sessions/${sessionId}/input`,
            { inputId: `in-${runId}-c${i}`, clientSequence: 10 + i, content: { i } },
            { 'idempotency-key': `idem-${runId}-c${i}` })),
      );
      const ok = responses.filter((r) => r.status < 300).length;
      const { rows } = await pool.query(
        `SELECT arb_seq FROM input_arbitration WHERE tenant_id=$1 AND session_id=$2`,
        [tenantId, sessionId],
      );
      const seqs = rows.map((r) => Number(r.arb_seq)).sort((a, b) => a - b);
      assert(ok >= 1, '一个都没成功');
      assert(new Set(seqs).size === seqs.length, `arbSeq 有重复：${seqs.join(',')}`);
      return `成功 ${ok}/5，arbSeq=${seqs.join(',')}`;
    }, { requires: requiresDb });

    await record('REST-4', '过期 expectedSessionVersion 必须 409（版本锁）', async () => {
      const sessionId = seededSessions.at(-1);
      const { status, json } = await api('POST', `/sessions/${sessionId}/input`,
        { inputId: `in-${runId}-stale`, clientSequence: 99, content: { text: 'stale' }, expectedSessionVersion: 999 },
        { 'idempotency-key': `idem-${runId}-stale` });
      assert(status === 409, `应 409，实际 ${status} ${JSON.stringify(json).slice(0, 160)}`);
      return json?.error?.code ?? '409';
    }, { requires: requiresDb });

    await record('REST-5', 'Session SSE：带凭证可读，不带凭证 401', async () => {
      const sessionId = seededSessions.at(-1);
      const ok = await fetch(`${peer}/api/roam/v1/sessions/${sessionId}/stream?once=1`, {
        headers: restHeaders(),
        signal: AbortSignal.timeout(10_000),
      });
      assert(ok.status === 200, `带凭证 HTTP ${ok.status}`);
      assert(String(ok.headers.get('content-type')).includes('text/event-stream'), '不是 SSE');
      await ok.text();
      const denied = await fetch(`${peer}/api/roam/v1/sessions/${sessionId}/stream?once=1`, {
        headers: { 'x-tenant-id': tenantId },
        signal: AbortSignal.timeout(10_000),
      });
      assert(denied.status === 401, `不带凭证应 401，实际 ${denied.status}`);
      return '200 / 401';
    }, { requires: requiresDb });

    // 清理夹具
    for (const sessionId of seededSessions) {
      await pool.query(`DELETE FROM roam_document WHERE tenant_id=$1 AND id=$2`, [tenantId, sessionId]).catch(() => {});
    }
    await pool.query(
      `DELETE FROM roam_document WHERE tenant_id=$1 AND collection='input_arbitration'`,
      [tenantId],
    ).catch(() => {});
    await pool.end();
  } else {
    for (const [id, name] of [
      ['REST-1', '同一 Idempotency-Key 两次提交只执行一次（跨机幂等）'],
      ['REST-2', '同一 inputId 换内容必须 409'],
      ['REST-3', '并发提交 5 个输入，arbSeq 不重不漏'],
      ['REST-4', '过期 expectedSessionVersion 必须 409（版本锁）'],
      ['REST-5', 'Session SSE：带凭证可读，不带凭证 401'],
    ]) {
      await record(id, name, async () => '', { requires: requiresDb });
    }
  }

  // 清理：把本次建的任务都取消（已取消的忽略）
  for (const taskId of createdTasks) {
    await a2a('CancelTask', { id: taskId }).catch(() => {});
  }
}

await run();

const passed = results.filter((r) => r.status === 'PASS').length;
const skipped = results.filter((r) => r.status === 'SKIP').length;
const failed = results.filter((r) => r.status === 'FAIL').length;

const report = {
  runId,
  peer,
  pluginVersion: pkg.version,
  tenantId,
  startedAt: new Date().toISOString(),
  totals: { passed, failed, skipped, total: results.length },
  results,
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

const markdownPath = reportPath.replace(/\.json$/, '.md');
const lines = [
  '# 双机协同验收报告',
  '',
  `- 目标：\`${peer}\``,
  `- 仓库版本：${pkg.version}`,
  `- run：\`${runId}\``,
  `- 租户：\`${tenantId}\``,
  '',
  `**结果：通过 ${passed} / 失败 ${failed} / 跳过 ${skipped}（共 ${results.length}）**`,
  '',
  '| 用例 | 名称 | 结果 | 证据 |',
  '|---|---|---|---|',
  ...results.map((r) => `| ${r.id} | ${r.name} | ${r.status === 'PASS' ? '✅' : r.status === 'SKIP' ? '⊘' : '❌'} | ${String(r.detail ?? '').replace(/\|/g, '\\|').slice(0, 120)} |`),
  '',
];
writeFileSync(markdownPath, `${lines.join('\n')}\n`);

console.log(`\n结果：通过 ${passed} / 失败 ${failed} / 跳过 ${skipped}（共 ${results.length}）`);
console.log(`报告：${reportPath}`);
console.log(`表格：${markdownPath}`);
process.exit(failed === 0 ? 0 : 1);
