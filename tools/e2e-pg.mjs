// 真库端到端：一个 PostgreSQL、两个 API 进程、走完整链路
//
// 目的：把"多进程 / 造洞修复 / 归档裁剪"这些只能手动跑的验证搬进 CI。
//
// 环境：
//   E2E_PG_URL   形如 postgres://roam:roam@127.0.0.1:55432/roam（必填）
//   E2E_PORT     第一个进程端口（默认 7801，第二个用 +1）
//   E2E_TENANT   用独立租户，避免碰到演示数据（默认 tenant-e2e）
//
// 跑法：node tools/e2e-pg.mjs
// 退出码：0 全过，1 有失败

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const PG_URL = process.env.E2E_PG_URL;
const PORT_A = Number(process.env.E2E_PORT ?? 7801);
const PORT_B = PORT_A + 1;
const TENANT = process.env.E2E_TENANT ?? 'tenant-e2e';
const TOKEN = 'e2e-token';
const archiveDir = mkdtempSync(join(tmpdir(), 'roam-e2e-archive-'));

if (!PG_URL) {
  console.error('缺少 E2E_PG_URL，例如：E2E_PG_URL=postgres://roam:roam@127.0.0.1:55432/roam');
  process.exit(2);
}

const results = [];
const check = async (name, fn) => {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
    console.log(`  ✖ ${name} — ${error.message}`);
  }
};
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const env = {
  ...process.env,
  ROAM_BIND_HOST: '127.0.0.1',
  ROAM_STORE: 'pg',
  DATABASE_URL: PG_URL,
  ROAM_TOKENS: `${TOKEN}=e2e:agent:C|${TENANT}|task.read,task.write`,
  ROAM_AUDIT_ARCHIVE_DIR: archiveDir,
  ROAM_AUDIT_MAX_EVENTS: '40',
};

const startApi = async (port) => {
  const child = spawn('node', ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
    cwd: repo,
    env: { ...env, PORT: String(port), ROAM_PUBLIC_BASE_URL: `http://127.0.0.1:${port}` },
    stdio: 'ignore',
  });
  for (let i = 0; i < 40; i += 1) {
    await wait(500);
    try {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (health.status === 200) return child;
    } catch {
      /* 还没起来 */
    }
  }
  child.kill();
  throw new Error(`进程 ${port} 没起来`);
};

const call = async (port, method, path, body, extraHeaders = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}/api/roam/v1${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      'x-device-id': `e2e-${port}`,
      'x-channel': 'api',
      ...(method === 'GET' ? {} : { 'idempotency-key': `e2e-${port}-${Math.random().toString(36).slice(2)}` }),
      ...extraHeaders,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
};

const main = async () => {
  console.log(`真库端到端：${PG_URL.replace(/:[^:@/]+@/, ':***@')} ｜ 租户 ${TENANT} ｜ 端口 ${PORT_A}/${PORT_B}`);
  const a = await startApi(PORT_A);
  const b = await startApi(PORT_B);

  try {
    await check('两个进程都真的连到了 PG（不是内存库）', async () => {
      for (const port of [PORT_A, PORT_B]) {
        const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
        assert(health.store?.kind === 'pg', `${port} 的 store 是 ${health.store?.kind}`);
      }
      return 'store=pg ×2';
    });

    await check('建 → 认领 → 完成 全链路', async () => {
      const created = await call(PORT_A, 'POST', '/tasks', { title: '真库链路' });
      assert(created.status === 201, `建任务 ${created.status}`);
      const taskId = created.body.data.taskId;
      const claimed = await call(PORT_B, 'POST', `/tasks/${taskId}/claim`, {});
      assert(claimed.status === 200, `认领 ${claimed.status}`);
      const done = await call(PORT_A, 'POST', `/tasks/${taskId}/transition`, { to: 'COMPLETED' });
      assert(done.status === 200, `完成 ${done.status}`);
      assert(done.body.data.state === 'COMPLETED', `状态是 ${done.body.data.state}`);
      return taskId;
    });

    await check('一进程建的任务，另一进程读得到（共享存储）', async () => {
      const created = await call(PORT_A, 'POST', '/tasks', { title: '跨进程可见' });
      const taskId = created.body.data.taskId;
      const read = await call(PORT_B, 'GET', `/tasks/${taskId}`);
      assert(read.status === 200, `另一进程读 ${read.status}`);
      assert(read.body.data.taskId === taskId, '读到的不是同一个任务');
      return taskId;
    });

    await check('两进程并发写：全成功、审计无重复 seq、链可校验', async () => {
      const created = await call(PORT_A, 'POST', '/tasks', { title: '并发写' });
      const taskId = created.body.data.taskId;
      const writes = Array.from({ length: 20 }, (_, index) =>
        call(index % 2 === 0 ? PORT_A : PORT_B, 'POST', `/tasks/${taskId}/discussion`, { body: `并发 ${index}` }),
      );
      const settled = await Promise.all(writes);
      const failed = settled.filter((r) => r.status !== 201);
      assert(
        failed.length === 0,
        `${failed.length} 条失败，首条 ${JSON.stringify(failed[0]?.body ?? failed[0]?.status ?? 'no body')}`,
      );
      const audit = (await call(PORT_A, 'GET', '/audit?limit=500')).body.data;
      const seqs = audit.items.map((item) => item.seq);
      assert(new Set(seqs).size === seqs.length, '出现重复 seq');
      assert(audit.verified === true, `链校验失败，断点 ${audit.brokenAt}`);
      return `20 写 / 审计 ${audit.total} 条`;
    });

    await check('造一个空洞，读一次就自愈', async () => {
      // 用 SQL 把 head 推前 2，模拟"抢到 seq 没写成"
      const { execFileSync } = await import('node:child_process');
      const runSql = (sql) => {
        try {
          return execFileSync('psql', [PG_URL, '-t', '-A', '-c', sql], { encoding: 'utf8' }).trim();
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          // 本机没有 psql：走容器里的客户端。
          // 库名/用户必须从 E2E_PG_URL 里取，写死会对着另一个库改数据（踩过一次）
          const container = process.env.E2E_PG_CONTAINER ?? 'dsh-roam-pg';
          const parsed = new URL(PG_URL);
          const dbName = parsed.pathname.replace(/^\//, '') || 'roam';
          const dbUser = decodeURIComponent(parsed.username) || 'roam';
          return execFileSync(
            'docker',
            ['exec', container, 'psql', '-U', dbUser, '-d', dbName, '-t', '-A', '-c', sql],
            { encoding: 'utf8' },
          ).trim();
        }
      };
      const headBefore = Number(runSql(`select (data->>'seq')::int from roam_document where collection='audit_head' and tenant_id='${TENANT}';`));
      runSql(`update roam_document set data = jsonb_set(data, '{seq}', '${headBefore + 2}') where collection='audit_head' and tenant_id='${TENANT}';`);
      const audit = (await call(PORT_A, 'GET', '/audit?limit=500')).body.data;
      assert(audit.verified === true, `对账后仍不通过，断点 ${audit.brokenAt}`);
      assert(audit.reconciliation?.action === 'gap-repaired', `动作是 ${JSON.stringify(audit.reconciliation)}`);
      const recovered = audit.items.filter((item) => item.action === 'recovered').length;
      return `补 ${recovered} 条 recovered`;
    });

    await check('超保留期自动归档，且归档文件可校验', async () => {
      for (let i = 0; i < 30; i += 1) {
        await call(PORT_A, 'POST', '/tasks', { title: `灌数 ${i}` });
      }
      const audit = (await call(PORT_A, 'GET', '/audit?limit=500&verifyArchive=1')).body.data;
      assert(audit.total <= 40, `库内 ${audit.total} 条，超了上限`);
      assert(audit.verified === true, `归档后校验失败，断点 ${audit.brokenAt}`);
      const integrity = audit.archiveIntegrity;
      assert(integrity?.exists === true, '没有归档文件');
      assert(integrity.hashMatches === true, '归档文件哈希不一致');
      assert(integrity.chainVerified === true, '归档段链不自洽');
      assert(existsSync(integrity.file), '归档文件路径不存在');
      return `库内 ${audit.total} 条 ｜ 归档 ${integrity.entries} 条 ｜ verifiedFrom=${audit.verifiedFrom}`;
    });

    await check('清理测试痕迹：只删测试任务，真实任务与审计都不受影响', async () => {
      const stamp = Date.now();
      const testTask = await call(
        PORT_A,
        'POST',
        '/tasks',
        { title: `UI 验收 ${stamp}：清理用例` },
        { 'x-channel': 'e2e' },
      );
      const testTaskId = testTask.body.data.taskId;
      await call(PORT_A, 'POST', `/tasks/${testTaskId}/transition`, { to: 'CANCELLED' });
      // 真实任务用默认渠道（api）：按来源规则绝不能被删
      const realTask = await call(PORT_A, 'POST', '/tasks', { title: `真实任务 ${stamp}` });
      const realTaskId = realTask.body.data.taskId;

      const { execFileSync } = await import('node:child_process');
      const run = (extra) =>
        execFileSync(
          'node',
          ['--experimental-strip-types', 'tools/purge-test-data.mjs', '--tenant', TENANT, '--json', ...extra],
          { cwd: repo, encoding: 'utf8', env: { ...env, DATABASE_URL: PG_URL } },
        );
      const dry = JSON.parse(run([]));
      assert(dry.mode === 'dry-run', `演练模式不对：${dry.mode}`);
      assert(dry.plan.remove.some((item) => item.taskId === testTaskId), '演练应包含测试任务');
      assert(!dry.plan.remove.some((item) => item.taskId === realTaskId), '演练不应包含真实任务');
      const before = dry.total;

      run(['--apply']);
      const gone = await call(PORT_A, 'GET', `/tasks/${testTaskId}`);
      assert(gone.status === 404, `测试任务应被删掉，实际 ${gone.status}`);
      const alive = await call(PORT_A, 'GET', `/tasks/${realTaskId}`);
      assert(alive.status === 200, `真实任务不该被动，实际 ${alive.status}`);

      const audit = (await call(PORT_A, 'GET', '/audit?limit=500')).body.data;
      assert(audit.verified === true, `清理后审计链应仍可校验，断点 ${audit.brokenAt}`);
      const listed = (await (async () => {
    const seen = new Set();
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const query = '/tasks?limit=200' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const payload = (await call(PORT_A, 'GET', query)).body.data;
      for (const item of payload.items ?? []) seen.add(item.taskId ?? item.id);
      if (payload.hasMore !== true || !payload.nextCursor) break;
      cursor = payload.nextCursor;
    }
    return seen.size;
  })());
      assert(listed < before, `任务数应该变少：${before} → ${listed}`);
      return `${before} → ${listed} 条 ｜ 审计 ${audit.total} 条 verified=true`;
    });

    await check('改动归档文件会被发现', async () => {
      const audit = (await call(PORT_A, 'GET', '/audit?limit=500&verifyArchive=1')).body.data;
      const file = audit.archiveIntegrity.file;
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n`, 'utf8');
      const after = (await call(PORT_A, 'GET', '/audit?limit=500&verifyArchive=1')).body.data;
      assert(after.archiveIntegrity.hashMatches === false, '文件被改却报一致');
      return '哈希不一致被报出';
    });
  } finally {
    a.kill();
    b.kill();
    await wait(300);
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
  process.exit(failed.length === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error('脚本崩了：', error.message);
  process.exit(1);
});
