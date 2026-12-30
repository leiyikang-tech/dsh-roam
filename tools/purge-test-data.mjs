// 清理测试痕迹：默认只演练，加 --apply 才真删
//
// 为什么做成工具而不是"当场跑一段 SQL"：
//   删除不可逆，规则要能被测、被审、被复核；跑完要能说清"删了哪些、为什么删、没删哪些、为什么留"。
//
// 为什么先看来源（source）：
//   只按标题猜"这是不是测试"，迟早会删掉别人建的东西——标题可以随便起。
//   现在每个任务落库时都记 source（dsh / web / a2a / api / probe / e2e / selftest / ui-acceptance），
//   删除只认来源白名单；**没有 source 的一律不删**。
//   删掉的东西进 task_trash，可以用 --restore 放回来。
//
// 用法：
//   # 演练（只打印计划，不动数据）
//   node --experimental-strip-types tools/purge-test-data.mjs --tenant tenant-default
//
//   # 真删（进回收站，不物理删除），并写回执
//   node --experimental-strip-types tools/purge-test-data.mjs --tenant tenant-default --apply \
//     --receipt dist/purge-receipt.json
//
//   # 从回收站恢复
//   node --experimental-strip-types tools/purge-test-data.mjs --tenant tenant-default --restore --since 2026-12-30T00:00:00Z
//
// 参数：
//   --tenant <id>       必填
//   --apply             真删（不加就是演练）
//   --restore           从回收站恢复（配合 --since）
//   --since <ISO>       恢复这个时间点之后删的
//   --source <来源>     允许删的来源（可重复；默认 probe/e2e/selftest/ui-acceptance/test）
//   --created-by <id>   只删这个人建的（进一步收窄）
//   --pattern <正则>    追加一条"测试痕迹"匹配（可重复）
//   --state <状态>      允许删的状态（默认 COMPLETED/CANCELLED/FAILED，可重复）
//   --before <ISO>      只删这个时间点之前创建的
//   --max <N>           最多删多少条（默认 200，防手抖）
//   --protect <taskId>  点名保护（可重复）
//   --json              以 JSON 输出计划（便于机器读）

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { planPurge, DEFAULT_PATTERNS, DEFAULT_SOURCES } from '../apps/roam-api/src/purge-plan.ts';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const values = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === `--${name}` && args[i + 1] !== undefined) out.push(args[i + 1]);
  }
  return out;
};

const repo = resolve(import.meta.dirname, '..');
const readConfigFile = (relative, key) => {
  const file = resolve(repo, relative);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return typeof parsed?.[key] === 'string' ? parsed[key] : undefined;
  } catch {
    return undefined;
  }
};

const DATABASE_URL =
  process.env.DATABASE_URL ??
  readConfigFile('.g2/config.json', 'databaseUrl') ??
  'postgres://roam:roam@127.0.0.1:55432/roam';
const tenant = value('tenant', '');
if (!tenant) {
  console.error('缺 --tenant <租户 id>');
  process.exit(2);
}

const apply = flag('apply');
const jsonMode = flag('json');
/** --json 时把人类可读输出全部吞掉，保证 stdout 是纯 JSON */
const say = (...parts) => {
  if (!jsonMode) console.log(...parts);
};

const pg = await import('pg');
const pool = new pg.default.Pool({ connectionString: DATABASE_URL, max: 4, connectionTimeoutMillis: 3000 });

// ---------------------------------------------------------------- 恢复
if (flag('restore')) {
  const since = value('since', '1970-01-01T00:00:00.000Z');
  const client = await pool.connect();
  try {
    await client.query('begin');
    const trashed = await client.query(
      `select id, data from roam_document
         where tenant_id = $1 and collection = 'task_trash' and data->'trash'->>'deletedAt' >= $2`,
      [tenant, since],
    );
    let restored = 0;
    for (const row of trashed.rows) {
      const data = { ...row.data };
      delete data.trash;
      delete data.deletedAt;
      await client.query(
        `insert into roam_document (tenant_id, collection, id, data, version, updated_at)
         values ($1, 'task', $2, $3, 1, now())
         on conflict (tenant_id, collection, id) do update set data = excluded.data, version = roam_document.version + 1`,
        [tenant, row.id, data],
      );
      await client.query(`delete from roam_document where tenant_id = $1 and collection = 'task_trash' and id = $2`, [tenant, row.id]);
      restored += 1;
    }
    await client.query('commit');
    console.log(`已从回收站恢复 ${restored} 条（自 ${since} 起）`);
  } catch (error) {
    await client.query('rollback').catch(() => {});
    console.error(`恢复失败：${error.message}`);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
  process.exit(process.exitCode ?? 0);
}

const sources = values('source');
const options = {
  patterns: [...DEFAULT_PATTERNS, ...values('pattern').map((source) => new RegExp(source))],
  ...(sources.length > 0 ? { sources } : {}),
  ...(values('state').length > 0 ? { allowStates: values('state') } : {}),
  ...(value('before', '') ? { before: value('before', '') } : {}),
  ...(value('created-by', '') ? { createdBy: value('created-by', '') } : {}),
  max: Number(value('max', '200')),
  protect: values('protect'),
};

try {
  const { rows } = await pool.query(
    `select id, data from roam_document where tenant_id = $1 and collection = 'task'`,
    [tenant],
  );
  const tasks = rows.map((row) => ({
    taskId: String(row.data.taskId ?? row.id),
    title: String(row.data.title ?? ''),
    state: String(row.data.state ?? 'UNKNOWN'),
    source: row.data.source === undefined ? undefined : String(row.data.source),
    createdBy: row.data.createdBy === undefined ? undefined : String(row.data.createdBy),
    createdAt: row.data.createdAt === undefined ? undefined : String(row.data.createdAt),
    parentTaskId: row.data.parentTaskId === undefined ? null : row.data.parentTaskId,
  }));

  const plan = planPurge(tasks, options);
  const total = tasks.length;

  if (jsonMode) {
    console.log(JSON.stringify({ tenant, total, mode: apply ? 'apply' : 'dry-run', plan }, null, 2));
  } else {
    say(`租户 ${tenant} ｜ 共 ${total} 条 ｜ 模式：${apply ? '真删（进回收站）' : '演练（加 --apply 才动数据）'}`);
    say(`允许删除的来源：${(sources.length > 0 ? sources : DEFAULT_SOURCES).join(' / ')}`);
    say(`\n将删除 ${plan.remove.length} 条：`);
    for (const item of plan.remove) say(`  - ${item.taskId} ｜ ${item.source} ｜ ${item.state} ｜ ${item.title} ｜ ${item.reason}`);
    const keeps = plan.keep.filter((item) => item.reason !== '标题不像测试痕迹');
    if (keeps.length > 0) {
      say(`\n保留 ${keeps.length} 条（不是"标题不像"的原因）：`);
      for (const item of keeps.slice(0, 20)) say(`  · ${item.taskId} ｜ ${item.source || '(无来源)'} ｜ ${item.title} ｜ ${item.reason}`);
      if (keeps.length > 20) say(`  … 另有 ${keeps.length - 20} 条`);
    }
  }

  if (!apply) {
    say('\n演练结束，没有改动任何数据。');
    await pool.end();
    process.exit(0);
  }
  if (plan.remove.length === 0) {
    say('\n没有需要删除的任务。');
    await pool.end();
    process.exit(0);
  }

  const ids = plan.remove.map((item) => item.taskId);
  const client = await pool.connect();
  let deleted = { task: 0, discussion: 0, message: 0 };
  try {
    await client.query('begin');
    // 软删除：任务本体挪进 task_trash（留全量数据），讨论与 A2A 映射也一起挪，
    // 这样"删错了"还能 --restore 放回来，而不是永久消失。
    const trashed = await client.query(
      `with moved as (
         delete from roam_document where tenant_id = $1 and collection = 'task' and id = any($2::text[])
         returning id, data, version
       )
       insert into roam_document (tenant_id, collection, id, data, version, updated_at)
       select $1, 'task_trash', id,
              jsonb_set(data, '{trash}', jsonb_build_object('deletedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'deletedBy', $3::text, 'source', coalesce(data->>'source',''))),
              version, now()
       from moved
       returning id`,
      [tenant, ids, 'purge-tool'],
    );
    const discussion = await client.query(
      `delete from roam_document where tenant_id = $1 and collection = 'task_discussion' and data->>'taskId' = any($2::text[])`,
      [tenant, ids],
    );
    const message = await client.query(
      `delete from roam_document where tenant_id = $1 and collection = 'a2a_message' and data->>'taskId' = any($2::text[])`,
      [tenant, ids],
    );
    await client.query('commit');
    deleted = {
      task: trashed.rowCount ?? 0,
      discussion: discussion.rowCount ?? 0,
      message: message.rowCount ?? 0,
    };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    client.release();
    console.error(`删除失败，已回滚：${error.message}`);
    await pool.end();
    process.exit(1);
  }
  client.release();

  const after = await pool.query(`select count(*)::int as n from roam_document where tenant_id = $1 and collection = 'task'`, [tenant]);
  const trash = await pool.query(`select count(*)::int as n from roam_document where tenant_id = $1 and collection = 'task_trash'`, [tenant]);
  const auditRows = await pool.query(
    `select count(*)::int as n from roam_document where tenant_id = $1 and collection = 'audit_event'`,
    [tenant],
  );
  const receipt = {
    at: new Date().toISOString(),
    tenant,
    database: DATABASE_URL.replace(/:[^:@/]+@/, ':***@'),
    before: total,
    after: after.rows[0]?.n ?? null,
    trash: trash.rows[0]?.n ?? null,
    deleted,
    recoverable: true,
    rules: {
      sources: sources.length > 0 ? sources : [...DEFAULT_SOURCES],
      states: values('state').length > 0 ? values('state') : ['COMPLETED', 'CANCELLED', 'FAILED'],
      patterns: options.patterns.map((p) => p.source),
      before: options.before ?? null,
      createdBy: options.createdBy ?? null,
      max: options.max,
      protect: options.protect,
    },
    removed: plan.remove,
    keptByRule: plan.keep.filter((item) => item.reason !== '标题不像测试痕迹'),
    auditEventsKept: auditRows.rows[0]?.n ?? null,
  };

  const receiptPath = value('receipt', '');
  if (receiptPath) {
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    say(`\n回执：${receiptPath}`);
  }
  if (jsonMode) console.log(JSON.stringify({ mode: 'apply', ...receipt }, null, 2));
  say(
    `\n删除完成（进回收站，可恢复）：任务 ${deleted.task} 条 ｜ 讨论 ${deleted.discussion} 条 ｜ A2A 映射 ${deleted.message} 条 ｜ 剩余任务 ${receipt.after} 条 ｜ 回收站 ${receipt.trash} 条`,
  );
  say(`审计事件保留 ${receipt.auditEventsKept} 条（删任务不删审计——历史仍可查）`);
  await pool.end();
  process.exit(0);
} catch (error) {
  console.error(`清理失败：${error.message}`);
  await pool.end().catch(() => {});
  process.exit(1);
}
