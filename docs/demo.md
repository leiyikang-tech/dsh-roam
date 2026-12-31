# 怎么演示给别人看（5 分钟脚本）

> ⚠️ **历史快照（0.1.x）**：5 分钟演示脚本。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

> 目标：让旁人在**自己的浏览器里**看到一个活的任务板，能新建、能推进、能看到状态机拒绝非法操作。
> 全部只用一条 URL，不需要装插件、不需要装 DSH。

## 0. 演示前：A 机把服务起起来

```powershell
# 1) 库
docker compose -f db/docker-compose.yml up -d
$env:DATABASE_URL = "postgres://roam:roam@127.0.0.1:55432/roam"; node db/migrate.mjs

# 2) 控制面：对局域网开放，并配一张令牌表（谁用什么令牌 = 谁）
$env:ROAM_STORE = "pg"
$env:ROAM_BIND_HOST = "0.0.0.0"
$env:PORT = "7788"
$env:ROAM_PUBLIC_BASE_URL = "http://<本机LAN地址>:7788"
$env:ROAM_TOKENS = "demo-alice=alice|tenant-demo|task.read,task.write; demo-bob=bob|tenant-demo|task.read,task.write"
node --experimental-strip-types apps/roam-api/src/index.ts

# 3) 放行端口（管理员 PowerShell，一次即可）
New-NetFirewallRule -DisplayName "DSH Roam API" -Direction Inbound -Protocol TCP -LocalPort 7788 -Action Allow
```

## 1. 一句话把地址发给对方

```
http://<A机LAN地址>:7788/board#token=demo-alice
```

打开就是七列看板（待办 / 进行中 / 等待 / 暂停 / 已完成 / 失败 / 已取消）。
令牌写在 `#` 后面的好处：不发给服务器日志、不进 Referer。

## 2. 演示动线（照着点，3 分钟）

| 步骤 | 动作 | 应该说 |
|---|---|---|
| 1 | 点 **灌演示数据** | "板子上现在有 7 条不同状态的任务，这就是 Roam 的样子" |
| 2 | 点某张卡片的 **开始** | "状态从待办变进行中——这不是随便改字段，是走状态机的合法转换" |
| 3 | 在"已完成"卡片上找按钮 | "已完成没有按钮，因为它是终态；能做什么由状态机决定，不由前端决定" |
| 4 | 点 **＋ 新建任务**，填标题 | "任何看板都能新建；重点是新任务立刻出现在'待办'列" |
| 5 | 点某张"待办"卡片的 **开始** | "这就是认领：状态变进行中，认领人写进任务本身" |
| 6 | 开两个浏览器窗口，一个用 `demo-alice`、一个用 `demo-bob` | "同一块板子两个身份；alice 认领过的任务，bob 再点会 409" |
| 7 | 用错令牌（改 `#token=乱写`）刷新 | "现在读不到——不是页面坏了，是服务端 401" |

## 3. 命令行版（没有浏览器时也能演示）

```powershell
$h = @{ authorization = "Bearer demo-alice" }

# 看板
curl.exe -s http://127.0.0.1:7788/api/roam/v1/tasks?limit=20 -H "authorization: Bearer demo-alice"

# 建任务
$body = '{"title":"演示：新建一条","goal":"三分钟内能被推到完成","priority":"high"}'
curl.exe -s -X POST http://127.0.0.1:7788/api/roam/v1/tasks `
  -H "authorization: Bearer demo-alice" -H "content-type: application/json" -d $body

# 推进（把 <id> 换成上一步返回的 taskId）
curl.exe -s -X POST http://127.0.0.1:7788/api/roam/v1/tasks/<id>/transition `
  -H "authorization: Bearer demo-alice" -H "content-type: application/json" -d '{"to":"RUNNING"}'

# 非法转换：RUNNING → QUEUED，会 409
curl.exe -s -X POST http://127.0.0.1:7788/api/roam/v1/tasks/<id>/transition `
  -H "authorization: Bearer demo-alice" -H "content-type: application/json" -d '{"to":"QUEUED"}'
```

## 4. 演示"跨机接续"这件事（真正的卖点）

任务板本身只是界面，卖点是**任务不绑会话**：

1. A 机在对话框里说"帮我建个任务，目标是明天把这版发出去"，模型调 `roam_task_create`；
2. 关闭 A 机的会话（甚至重启 DSH）；
3. B 机（装了插件）说"接着上次那件事"——模型调 `roam_task_current` / `roam_task_list`，把任务捞回来；
4. 板子上能看到同一条任务，状态没丢。

演示时把第 2 步做出来，比讲十句架构有用。

## 5. 当前能演到什么程度（诚实边界）

| 能演 | 还不能演 |
|---|---|
| 看板：七列、实时刷新（4 秒轮询） | 拖拽换列（要拖的话得自己接） |
| 新建、推进、认领、非法转换被拒 | 撤销/回退（一次性动作） |
| 多人多令牌、租户隔离 | 登录、令牌轮换、过期 |
| 插件写的东西与看板是同一份事实（remote-first） | 离线补推要等下一次工具调用才触发，不是后台定时 |
| 断网建的任务，恢复后自己上板（幂等，不会建重） | 冲突只报 409，不自动合并 |
| A2A 投递（另一台机器/另一个 Agent 发任务进来） | 投递后**自动执行**（认领只解决"谁来干"） |

## 6. 演示失败的常见原因

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面打开是空白 | 用了 `https://` 或端口写错 | 用 `http://<LAN IP>:7788/board` |
| 一直"需要令牌" | `#token=` 拼错，或令牌不在 ROAM_TOKENS 里 | 用服务端配的那串 |
| 对方打不开 | 没放行防火墙 / 不同网段 | `Test-NetConnection <IP> -Port 7788` |
| 点"开始"报 409 | 那条任务不在 QUEUED（被别人先推了） | 刷新页面看最新状态 |
| 灌数据点了没反应 | 之前已灌过（幂等） | 看提示里的 `skipped` 数 |
