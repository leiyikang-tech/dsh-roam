# 两台机器联调协同（实测步骤）

> 机制细节见 [two-machine-mechanism.md](two-machine-mechanism.md)，装完用 `node tools/two-machine-suite.mjs --peer <A机地址>` 一条命令验收。
>
> 结论先说：**只装插件不够**。跨机关联要两个角色——**A 机跑控制面**（roam-api + PostgreSQL），
> **B 机装插件**并指向 A。插件本身零依赖、可单机用，但单机用的是本地 JSON 账本，不跨机。

## 0. 今天就能跑通的协同链路

```
B 机 DSH ──roam_a2a_delegate──▶ A 机 roam-api /a2a ──▶ PostgreSQL
                                      │
                                      └─▶ 任务落盘，A 机可用 GetTask 取回
```

实测证据（2026-12-28，本机用 LAN 地址 172.28.14.18 模拟另一台机器）：

```
tools/roam_a2a_delegate(endpoint=http://172.28.14.18:7799/a2a, text=来自另一台机器的跨机委派测试)
→ {"peerTaskId":"task_039B38CFF8A05F5B980C","state":"TASK_STATE_SUBMITTED"}

POST /a2a GetTask → {"id":"task_039B38CFF8A05F5B980C","status":{"state":"TASK_STATE_SUBMITTED"},
                     "metadata":{"dsh-roam":{"taskId":"...","state":"QUEUED","version":1,
                     "tenantId":"tenant-default"}}}

PostgreSQL roam_document → tenant-default / task / task_039B38CFF8A05F5B980C / version 1 / QUEUED
```

## 1. A 机（控制面）

```powershell
# 1) 起数据库（本仓库自带 compose，映射到 55432）
docker compose -f db/docker-compose.yml up -d

# 2) 迁移（5 个）
$env:DATABASE_URL = "postgres://roam:roam@127.0.0.1:55432/roam"
node db/migrate.mjs

# 3) 起 API：必须 ROAM_STORE=pg（多机必须共用一个库），必须放开监听
$env:ROAM_STORE = "pg"
$env:ROAM_BIND_HOST = "0.0.0.0"          # 默认 127.0.0.1，只监听回环时另一台机器连不上
$env:PORT = "7788"
$env:ROAM_PUBLIC_BASE_URL = "http://<A机LAN地址>:7788"   # A2A 名片里对外宣告的地址
node --experimental-strip-types apps/roam-api/src/index.ts
```

放行防火墙（管理员 PowerShell）：

```powershell
New-NetFirewallRule -DisplayName "DSH Roam API" -Direction Inbound -Protocol TCP -LocalPort 7788 -Action Allow
```

自检（在 A 机或任意能连到的机器上）：

```bash
curl http://<A机LAN地址>:7788/.well-known/agent-card.json
```

## 2. B 机（DSH 侧）

```bash
# 装插件（文件安装，零依赖，无需联网）
dsh plugin --profile <profile名> add ./local-dsh-roam-0.1.4.tgz
# Desktop：插件管理器 → 从本地 .tgz 安装 → 装完重启
```

然后在会话里委派（B 机执行）：

```text
roam_a2a_delegate(endpoint="http://<A机LAN地址>:7788/a2a", text="要 A 机做的事")
```

返回 `peerTaskId` 就是在 A 机落盘的任务 id；A 机侧 `GetTask` 能查回来。

## 3. 当前的边界（别当成已经全通）

| 能力 | 状态 |
|---|---|
| B 机把活派给 A 机（A2A SendMessage / GetTask / 流式） | ✅ 已实测 |
| 两台机器共用**同一块任务板**（面板里看到同一批任务） | ❌ **未实现**：插件账本仍是本机 `$DSH_HOME/roam-ledger/tasks.json` |
| 跨机 SSE 续传（`Last-Event-Seq`） | ⚠️ 单机两进程验证过，两物理机未验 |
| 插件自动发现对端 | ❌ 未实现，现在每次调用要显式传 endpoint |

要"面板里看同一批任务"，缺的是插件侧的远程仓储：把 `impl` 的本地账本换成
`fetch → /api/roam/v1/...`（带租户、幂等键、版本号），面板再走 SSE。这是下一块活，
不是配置问题。

## 4. 常见坑

- **`ECONNREFUSED` 而不是 401**：`ROAM_BIND_HOST` 还是默认的 `127.0.0.1`，连接没到进程。
- **名片里 URL 是 127.0.0.1**：没设 `ROAM_PUBLIC_BASE_URL`，对端拿到的是它自己本机地址。
- **两边各算一次幂等/仲裁**：`ROAM_STORE` 没设成 `pg`，或者两台机器连了不同的库。
- **`roam_a2a_delegate` 报"未知的 A2A contextId"**：说明客户端自己编了 contextId。
  正确做法是不带 contextId，让对端分配（插件实现已经是这样）；手工 curl 时别自己塞。
