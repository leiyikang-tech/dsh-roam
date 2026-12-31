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
// 默认只监听回环（单机开发最安全）；两台机器协同必须显式放开，
// 否则另一台机器连上来的连接根本到不了进程（表现为 ECONNREFUSED，而不是 401）。
const host = process.env.ROAM_BIND_HOST ?? '127.0.0.1';

const app = shouldUsePg()
  ? buildServer((await createPgRuntimeOptions(String(process.env.DATABASE_URL))).options)
  : buildServer();

app
  .listen({ port, host })
  .then(() => {
    const mode = shouldUsePg() ? 'postgresql' : 'memory';
    const shown = host === '0.0.0.0' ? '<本机所有网卡>' : host;
    console.log(`DSH Roam API listening on http://${shown}:${port}（store=${mode}）`);
    if (host === '0.0.0.0') {
      console.log(`A2A 端点：http://<本机LAN地址>:${port}/a2a ｜ 名片：http://<本机LAN地址>:${port}/.well-known/agent-card.json`);
    }
    // 对 LAN 开放却没有令牌表：身份全靠请求头自报，等于谁都能声称自己是任何人。
    // 这里必须显式喊出来，不能让它悄悄跑。
    const oidcOn = Boolean((process.env.ROAM_OIDC_ISSUER ?? '').trim() && (process.env.ROAM_OIDC_CLIENT_ID ?? '').trim());
    if (host === '0.0.0.0' && !oidcOn && !(process.env.ROAM_TOKENS ?? '').trim()) {
      console.warn(
        [
          '⚠ 已对 LAN 开放，但没有配置 ROAM_TOKENS：',
          '  当前只校验“Bearer 非空”，principal / tenant / scopes 全部采信请求头。',
          '  仅可用于可信内网临时联调；要区分人，请设置，例如：',
          '  ROAM_TOKENS="tok-alice=alice:tenant-a:task.read,task.write; tok-bob=bob:tenant-b:task.read"',
        ].join('\n'),
      );
    }
    if (oidcOn) {
      console.log(`身份校验：公司 OIDC 已启用（${process.env.ROAM_OIDC_ISSUER}）——JWT 验签通过才认，请求头身份一律忽略`);
      if (!(process.env.ROAM_SESSION_SECRET ?? '').trim()) {
        console.warn('⚠ 没配 ROAM_SESSION_SECRET：每次重启会话密钥都会变，所有人都要重新登录');
      }
      if (!/^https:/i.test(process.env.ROAM_PUBLIC_BASE_URL ?? '')) {
        console.warn('⚠ ROAM_PUBLIC_BASE_URL 不是 https：会话 cookie 不会带 Secure，公网部署请上 TLS');
      }
    }

    if ((process.env.ROAM_TOKENS ?? '').trim()) {
      console.log('身份校验：ROAM_TOKENS 已配置（未知 token 一律 401，请求头里的身份被忽略）');
    }
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
