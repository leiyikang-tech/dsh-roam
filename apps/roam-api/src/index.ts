#!/usr/bin/env node
/**
 * 本地启动：node apps/roam-api/src/index.ts
 * 端口：PORT（默认 7788）
 *
 * 存储模式：
 *   默认              内存（单节点，重启即丢，仅开发用）
 *   ROAM_STORE=pg     PostgreSQL（多机部署必须；需要 DATABASE_URL）
 *
 * 多机时三个依赖必须同时走库，否则幂等与输入仲裁会在两台机器上各算一次
 * （见 docs/multi-node.md 缺口 1/2）。
 */
import { buildServer } from './server.ts';
import { createPgRuntimeOptions, shouldUsePg } from './pg-wiring.ts';

const port = Number(process.env.PORT ?? 7788);

const app = shouldUsePg()
  ? buildServer((await createPgRuntimeOptions(String(process.env.DATABASE_URL))).options)
  : buildServer();

app
  .listen({ port, host: '127.0.0.1' })
  .then(() => {
    const mode = shouldUsePg() ? 'postgresql' : 'memory';
    console.log(`DSH Roam API listening on http://127.0.0.1:${port}（store=${mode}）`);
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
