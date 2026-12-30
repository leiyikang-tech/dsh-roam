// 清理测试痕迹：默认只演练，加 --apply 才真删
//
// 为什么做成工具而不是"当场跑一段 SQL"：
//   删除不可逆，规则要能被测、被审、被复核；跑完要能说清"删了哪些、为什么删、没删哪些、为什么留"。
//
// 用法：
//   # 演练（只打印计划，不动数据）
//   $env:DATABASE_URL="postgres://roam:roam@127.0.0.1:55432/roam"
//   node --experimental-strip-types tools/purge-test-data.mjs --tenant tenant-default
//
//   # 真删，并写一份回执
//   node --experimental-strip-types tools/purge-test-data.mjs --tenant tenant-default --apply \
//     --receipt dist/purge-receipt.json
//
// 参数：
//   --tenant <id>       必填
//   --apply             真删（不加就是演练）
//   --pattern <正则>    追加一条"测试痕迹"匹配（可重复）
//   --state <状态>      允许删的状态（默认 COMPLETED/CANCELLED/FAILED，可重复）
//   --before <ISO>      只删这个时间点之前创建的
//   --max <N>           最多删多少条（默认 200，防手抖）
//   --protect <taskId>  点名保护（可重复）
//   --json              以 JSON 输出计划（便于机器读）

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { planPurge, DEFAULT_PATTERNS } from '../apps/roam-api/src/purge-plan.ts';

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

const patterns = [...DEFAULT_PATTERNS, ...values('pattern').map((source) => new RegExp(source))];
const allowStates = values('state');
const options = {
  patterns,
  ...(allowStates.length > 0 ? { allowStates } : {}),
  ...(value('before', '') ? { before: value('before', '') } : {}),
  max: Number(value('max', '200')),
  protect: values('protect'),
};
const apply = flag('apply');
const jsonMode = flag('json');
/** --json 时把人类可读输出全部吞掉，保证 stdout 是纯 JSON */
const say = (...parts) => {
  if (!jsonMode) console.log(...parts);
};

const pg = await import('pg');
const pool = new pg.default.Pool({ connectionString: DATABASE_URL, max: 4, connectionTimeoutMillis: 3000 });

try {
  // 1) 读租户下的任务（直接从存储读，不走 API：清理是运维动作，不该依赖服务在线）
  const { rows } = await pool.query(
    `select id, data from roam_document where tenant_id = $1 and collection = 'task'`,
    [tenant],
  );
  const tasks = rows.map((row) => ({
    taskId: String(row.data.taskId ?? row.id),
    title: String(row.data.title ?? ''),
    state: String(row.data.state ?? 'UNKNOWN'),
    createdAt: row.data.createdAt === undefined ? undefined : String(row.data.createdAt),
    parentTaskId: row.data.parentTaskId === undefined ? null : row.data.parentTaskId,
  }));

  const plan = planPurge(tasks, options);
  const total = tasks.length;

  if (flag('json')) {
    console.log(JSON.stringify({ tenant, total, mode: apply ? 'apply' : 'dry-run', plan }, null, 2));
  } else {
    say(`租户 ${tenant} ｜ 共 ${total} 条 ｜ 模式：${apply ? '真删' : '演练（加 --apply 才动数据）'}`);
    say(`\n将删除 ${plan.remove.length} 条：`);
    for (const item of plan.remove) say(`  - ${item.taskId} ｜ ${item.state} ｜ ${item.title} ｜ ${item.reason}`);
    const keeps = plan.keep.filter((item) => item.reason !== '标题不像测试痕迹');
    if (keeps.length > 0) {
      say(`\n保留 ${keeps.length} 条（非"不像测试痕迹"的原因）：`);
      for (const item of keeps.slice(0, 20)) say(`  · ${item.taskId} ｜ ${item.state} ｜ ${item.title} ｜ ${item.reason}`);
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

  // 2) 一个事务里删干净：任务本体 + 它上面的讨论 + A2A 消息映射
  const ids = plan.remove.map((item) => item.taskId);
  const client = await pool.connect();
  let deleted = { task: 0, discussion: 0, message: 0 };
  try {
    await client.query('begin');
    const discussion = await client.query(
      `delete from roam_document where tenant_id = $1 and collection = 'task_discussion' and data->>'taskId' = any($2::text[])`,
      [tenant, ids],
    );
    const message = await client.query(
      `delete from roam_document where tenant_id = $1 and collection = 'a2a_message' and data->>'taskId' = any($2::text[])`,
      [tenant, ids],
    );
    const tasksDeleted = await client.query(
      `delete from roam_document where tenant_id = $1 and collection = 'task' and id = any($2::text[])`,
      [tenant, ids],
    );
    await client.query('commit');
    deleted = { task: tasksDeleted.rowCount ?? 0, discussion: discussion.rowCount ?? 0, message: message.rowCount ?? 0 };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    client.release();
    console.error(`删除失败，已回滚：${error.message}`);
    await pool.end();
    process.exit(1);
  }
  client.release();

  // 3) 事后自检：任务数对不对、审计链有没有被连累
  const after = await pool.query(`select count(*)::int as n from roam_document where tenant_id = $1 and collection = 'task'`, [tenant]);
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
    deleted,
    rules: {
      states: allowStates.length > 0 ? allowStates : ['COMPLETED', 'CANCELLED', 'FAILED'],
      patterns: patterns.map((p) => p.source),
      before: options.before ?? null,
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
  if (jsonMode) {
    console.log(JSON.stringify({ mode: 'apply', ...receipt }, null, 2));
  }
  say(
    `\n删除完成：任务 ${deleted.task} 条 ｜ 讨论 ${deleted.discussion} 条 ｜ A2A 映射 ${deleted.message} 条 ｜ 剩余任务 ${receipt.after} 条`,
  );
  say(`审计事件保留 ${receipt.auditEventsKept} 条（删任务不删审计——历史仍可查）`);
  await pool.end();
  process.exit(0);
} catch (error) {
  console.error(`清理失败：${error.message}`);
  await pool.end().catch(() => {});
  process.exit(1);
}
