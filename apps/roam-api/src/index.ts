#!/usr/bin/env node
/**
 * 本地启动：node apps/roam-api/src/server.ts
 * 端口：PORT（默认 7788）
 */
import { buildServer } from './server.ts';

const app = buildServer({ logger: true });
const port = Number(process.env.PORT ?? 7788);

app
  .listen({ port, host: '127.0.0.1' })
  .then(() => {
    app.log.info(`DSH Roam API (sprint0) listening on http://127.0.0.1:${port}`);
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
