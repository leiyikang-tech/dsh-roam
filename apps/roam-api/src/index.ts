#!/usr/bin/env node
/**
 * 本地启动：node apps/roam-api/src/index.ts
 * 端口：PORT（默认 7788）
 */
import { buildServer } from './server.ts';

const app = buildServer();
const port = Number(process.env.PORT ?? 7788);

app
  .listen({ port, host: '127.0.0.1' })
  .then(() => {
    console.log(`DSH Roam API listening on http://127.0.0.1:${port}`);
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });