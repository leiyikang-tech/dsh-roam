# 控制面自启/自愈

## 为什么要这个脚本

2026-12-30 实测：DSH Desktop 重启后 Docker 引擎会退出，PG 容器跟着停，
控制面进程（`apps/roam-api/src/index.ts`）也就没了。表现是：

```
TCP 7788 : False
GET  .well-known/agent-card.json → HTTP 000
POST /a2a → HTTP 000
```

远端看起来是"对端整台连不上"，其实是**本机控制面没起来**。
这个脚本把三步合成一条命令：Docker 引擎 → PG 容器 → API 进程。

## 用法

```powershell
# 起来（幂等，已经在跑就跳过）
.\tools\start-control-plane.ps1

# 看状态
.\tools\start-control-plane.ps1 -Status

# 停掉 API（不动 Docker/PG）
.\tools\start-control-plane.ps1 -Stop
```

## 它做什么

1. `docker ps` 探测引擎；没起就 `Start-Service com.docker.service` + 启动 Docker Desktop，最多等 90 秒。
2. `docker start dsh-roam-pg`，并等 `127.0.0.1:55432` 可连。
3. 起 API：`node --experimental-strip-types apps/roam-api/src/index.ts`，
   环境变量 `ROAM_STORE=pg`、`ROAM_BIND_HOST=0.0.0.0`、`PORT=7788`、
   `ROAM_TOKENS`、`ROAM_PUBLIC_BASE_URL`；日志写 `dist/api.out` / `dist/api.err`。
4. 自检：TCP 7788、`/.well-known/agent-card.json`、`GET /api/roam/v1/tasks`。

## 地址说明（容易搞混）

| 地址 | 是什么 |
|---|---|
| `127.0.0.1:7788` | 本机回环 |
| `172.28.14.18:7788` | **本机以太网口**，不是另一台机器 |
| `10.10.193.5:7788` | **本机 WLAN 口**，不是另一台机器 |

所以"A 机访问 172.28.14.18 连不上"要查的是本机控制面进程，而不是网络策略。
真正的对端是对方那台（设备 `BJ-PW0L1YV2`），它要访问的是本机这两个地址之一。

## 开机自启（未做，需确认）

Windows 开机自启需要注册计划任务或服务，属于会长期改系统状态的操作，
按约定要单独确认后再做：

```powershell
# 示例（未执行）：登录时运行
schtasks /create /tn "DSH Roam Control Plane" /tr "powershell -NoProfile -File D:\work\dsh-roam\tools\start-control-plane.ps1" /sc onlogon
```
