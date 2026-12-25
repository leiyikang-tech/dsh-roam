#!/usr/bin/env node
/**
 * 迁移执行器（S0-4）
 *   node db/migrate.mjs            # 应用未执行的迁移
 *   node db/migrate.mjs --status   # 只查看状态
 * 连接串：DATABASE_URL，默认 postgres://roam:roam@localhost:55432/roam（对应 db/docker-compose.yml）
 * 行为：按文件名排序执行；每个文件单独事务；记录 checksum，已执行文件被修改则报错退出（防止"改历史迁移"）。
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, 'migrations');
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://roam:roam@localhost:55432/roam';

const statusOnly = process.argv.includes('--status');

async function main() {
  let pg;
  try {
    pg = await import('pg');
  } catch {
    console.error('缺少依赖 pg：请先运行 npm install');
    process.exit(2);
  }

  const client = new pg.default.Client({ connectionString: DATABASE_URL });
  try {
    await client.connect();
  } catch (err) {
    console.error(`无法连接数据库：${DATABASE_URL}`);
    console.error(`  ${err.message}`);
    console.error('  提示：npm run db:up 启动本地 PostgreSQL，或设置 DATABASE_URL');
    process.exit(2);
  }

  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);

    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const applied = new Map(
      (await client.query('SELECT filename, checksum FROM schema_migrations')).rows.map((r) => [
        r.filename,
        r.checksum,
      ]),
    );

    let appliedCount = 0;
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex').slice(0, 16);
      const existing = applied.get(file);

      if (existing) {
        if (existing !== checksum) {
          console.error(`迁移 ${file} 已执行但内容被修改（checksum ${existing} → ${checksum}）`);
          console.error('  历史迁移不可修改：请新增一个迁移文件。');
          process.exit(3);
        }
        continue;
      }
      if (statusOnly) {
        console.log(`PENDING  ${file}`);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ]);
        await client.query('COMMIT');
        appliedCount += 1;
        console.log(`APPLIED  ${file}  (${checksum})`);
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`FAILED   ${file}`);
        console.error(`  ${err.message}`);
        process.exit(1);
      }
    }

    if (statusOnly) {
      console.log(`\n已执行 ${applied.size} 个迁移；待执行 ${files.length - applied.size} 个。`);
    } else {
      const total = await client.query('SELECT count(*)::int AS n FROM schema_migrations');
      console.log(`\n完成：本次应用 ${appliedCount} 个迁移，累计 ${total.rows[0].n} 个。`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
