# 控制面启动与可用性自检

## 之前的缺陷（2026-12-30，用户点出来的）

启动检查只验了 **"端口在听 + /healthz 返回 200"**，而 `/healthz` 当时根本**不碰存储**：

```json
{"status":"ok","routes":91}
```

于是 PG 没起来时，API 照样启动、healthz 照样 200、自检全绿——第一次真请求才 500。
这就是"检查了可用性，但检查的不是可用性"。

更糟的是：`docker stop` 停掉 PG 会让 **API 进程直接退出**。
原因是 `pg` 连接池的 `'error'` 事件没有监听器，Node 把
`terminating connection due to administrator command` 当成未捕获异常。
进程都没了，503 也无从谈起。

## 现在怎么检查（都不是"端口开着"）

`tools/start-control-plane.ps1` 的自检逐项打穿依赖，任一失败即 `exit 1`：

| 检查 | 判据 | 说明 |
|---|---|---|
| listener | 监听地址含 `0.0.0.0` | 只绑回环则局域网访问不到 |
| readiness | `/healthz` **200 且 `store.ok=true`** | 探针内部执行一次存储查询，1ms 级 |
| 局域网可达 | 同一份 readiness 从 `172.28.14.18` 再打一次 | 证明不是只听 localhost |
| agent card | `/.well-known/agent-card.json` 200 | A2A 发现 |
| 鉴权读 | 带令牌 `GET /api/roam/v1/tasks` 200 | 令牌与租户链路 |
| A2A 端点 | `POST /a2a` 空体返回 400/405 | 端点活着且会拒绝坏请求 |
| 写链路 | 独立租户里 建 → 认领（拿租约）→ 完成 | 鉴权 + 幂等 + 状态机 + 租约一次跑通 |

写链路用 `tenant-selftest`，不污染真实任务板。

## 实测（含负向）

正向：

```
listener  OK  pid 56688 ｜ 0.0.0.0
readiness OK  127.0.0.1 → 200 store pg 1ms ｜ 172.28.14.18 → 200
agent card / auth read / a2a / write path 全 OK
控制面可用（可用性自检全过）
```

负向（`docker stop dsh-roam-pg`）：

```
进程还在: True            ← 不会再被 PG 重启带崩
healthz HTTP 503          ← 如实报不可用
自检: FAIL（healthz ×2 + auth-read）exit=1
```

恢复（`docker start dsh-roam-pg`，**不重启 API**）：

```
healthz HTTP 200 → {"status":"ok","store":{"ok":true,"kind":"pg","latencyMs":1},"routes":91}
API pid 还是 56688: True   ← 连接池自愈
```

## /healthz 的语义

| 情况 | HTTP | body |
|---|---|---|
| 存储可用 | 200 | `{status:'ok', store:{ok:true,kind,latencyMs}, routes, uptimeSec}` |
| 存储不可用 | **503** | `{status:'degraded', store:{ok:false,error}, ...}` |

503 而不是 "200 + degraded"，是为了让脚本、负载均衡、监控都能直接判"不能接流量"。

## 用法

```powershell
.\tools\start-control-plane.ps1                 # 启动 + 自检
.\tools\start-control-plane.ps1 -Status         # 只自检（不启动）
.\tools\start-control-plane.ps1 -Status -SkipWriteProbe   # 不写数据，只看读链路
.\tools\start-control-plane.ps1 -Stop           # 只停 API
```

## 仍然没做

- 开机自启（需要注册计划任务，属于长期改系统状态，等你确认）。
- PG 长期不可用时的自动重启策略（现在只保证进程活着并报 503）。
