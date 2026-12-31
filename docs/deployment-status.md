# 服务开在哪里（部署现状）

> ⚠️ **历史快照（2026-12-29）**：当时服务跑在哪。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

> 更新时间：2026-12-29 ｜ 结论先说：**没有公网服务。** 控制面现在跑在**这台开发机**上，
> 只对局域网开放；GitHub 上只有一个插件安装包，不是服务。

## 1. 现在实际在跑的东西

| 组件 | 位置 | 状态 | 谁能访问 |
|---|---|---|---|
| roam-api（控制面） | 本机 `0.0.0.0:7788`（PID 74660） | 运行中 | 同局域网可访问；公网不可达 |
| PostgreSQL | 本机 Docker 容器 `dsh-roam-pg`，`127.0.0.1:55432` | healthy，5 个迁移已应用 | **只有本机**（端口没对外映射到 LAN） |
| 插件包（B 机要装的） | GitHub Release `v0.1.10` | 已发布 | 公网可下载 |
| 面板 / 8 个工具 | 本机 DSH 里（dev 指针指向工作树） | 运行中 | 本机 |

访问地址（同一局域网内）：

```
名片：http://172.28.14.18:7788/.well-known/agent-card.json
A2A ：http://172.28.14.18:7788/a2a
REST：http://172.28.14.18:7788/api/roam/v1/...
```

另一块网卡是 `10.10.193.5`（WLAN）；如果对端机器走无线路由，用这个地址。两个都实测 200。

## 2. 已经验证过的事实

```
curl http://172.28.14.18:7788/.well-known/agent-card.json  → 200，version 0.1.10
curl http://10.10.193.5:7788/.well-known/agent-card.json   → 200
roam_a2a_delegate → task_1C793009E8E2DEAF80DC（TASK_STATE_SUBMITTED）
数据库 roam_document → 该任务确实落库：tenant-default / QUEUED
防火墙规则 DSH Roam API（TCP 7788 入站放行）已创建
```

## 3. 明确没有的东西（别误以为有）

| 没有 | 说明 |
|---|---|
| 公网域名 / HTTPS | 没有备案、没有证书、没有反代 |
| 云主机 | 没在任何云上部署过 |
| 常驻服务 | 现在是**后台进程**，机器重启/关终端就没了，不是 Windows 服务 |
| PG 对外 | 55432 只绑 `127.0.0.1`，另一台机器连不到库（也不需要连） |
| 鉴权体系 | 现在任何非空 `Authorization: Bearer` 都放行，`x-scopes` 也由调用方自报——**只能在内网临时用** |

## 4. 要变成"真服务"，还差什么

1. **常驻**：注册成 Windows 服务（`sc.exe create` 或 NSSM），或跑在 Linux 上 systemd；
2. **鉴权**：接真实 OIDC / 自签 JWT，替换掉"任意 Bearer 都行"；
3. **TLS**：反向代理（Caddy/Nginx）+ 证书；跨境/跨网要域名；
4. **库**：PG 独立主机 + 备份 + 连接池上限；
5. **跨网**：如果另一台机器不在同一局域网，需要内网穿透（frp / Cloudflare Tunnel）或公网部署。

## 5. 生命周期命令

```powershell
# 起库
docker compose -f db/docker-compose.yml up -d
$env:DATABASE_URL = "postgres://roam:roam@127.0.0.1:55432/roam"; node db/migrate.mjs

# 起控制面（对 LAN 开放）
$env:ROAM_STORE = "pg"; $env:ROAM_BIND_HOST = "0.0.0.0"; $env:PORT = "7788"
$env:ROAM_PUBLIC_BASE_URL = "http://<本机LAN地址>:7788"
node --experimental-strip-types apps/roam-api/src/index.ts

# 停
docker compose -f db/docker-compose.yml down
```
