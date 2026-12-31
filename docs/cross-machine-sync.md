# 跨机同步与任务认领（0.1.14）

> ⚠️ **历史快照（0.1.14）**：跨机同步当时的具体做法。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

两件事都在这一版做了：**插件写的东西必须在共享板上看得见**，**投进来的任务必须有人接手**。
下面写的都是跑过的，命令可以照抄。

## 1. 为什么之前是坏的

| 之前的写法 | 后果 |
|---|---|
| 面板/看板读控制面库，插件工具读写本机 `tasks.json` | 同一块板子两份事实，一对照就露馅 |
| 只有 A2A 能建任务，REST 没有写面 | 界面上没法新建 |
| 任务落到板子上停在 `QUEUED` | 演示时被问"然后呢"没答案 |

## 2. 现在的写入规则（remote-first）

配置了控制面地址后，**控制面是唯一事实源**，本地只做镜像：

```
create  → 先 POST /tasks，成功才写本地镜像；taskId 用对端返回的（两边必须同一个 id）
update  → 先 POST /tasks/{id}/transition，成功才改本地
claim   → 先 POST /tasks/{id}/claim 或 /tasks/claim-next，成功才改本地
```

失败分三类，处理方式不同——这点是刻意的：

| 情况 | 行为 | 为什么 |
|---|---|---|
| 连不上（网络/超时） | 退回本地写，标 `pendingSync: true` | 离线也要能记任务，但不能假装同步过 |
| 对端 409/400（状态机拒绝） | 原样返回 `invalid_transition`，**本地不动** | 服务端的判断不能被本地覆盖 |
| 对端 405/500（接口不认） | 返回 `peer_error`，**本地不写** | 版本不一致时偷偷落本地会让两边悄悄分叉 |

最后一行是踩出来的：控制面旧进程没有 claim 路由，插件静默退回本地认领，本地显示"进行中"、
板上还是"待办"。现在这种会被明确报错。

## 3. 怎么开启（不用重启 DSH）

环境变量在宿主进程启动时就固定了，改它必须重启。为了不重启也能开：

```powershell
# 写到账本目录即可生效，下一次工具调用就读到
$dir = Join-Path $env:DSH_HOME "roam-ledger"
@{ url = "http://127.0.0.1:7788"; token = "roam-local" } |
  ConvertTo-Json | Set-Content (Join-Path $dir "remote.json") -Encoding utf8
```

优先级：`ROAM_API_URL` 环境变量 > `remote.json` > 不配置（仅本机）。

> 坑：PowerShell 5.1 写的 UTF-8 文件带 BOM，`JSON.parse` 会直接抛。插件已剥 BOM，
> 但如果你自己写脚本读这个文件，记得 `.replace(/^\uFEFF/, '')`。

验证：`roam_diagnostics` 里的"任务板"一行会从 `仅本机` 变成
`共享（对端 http://127.0.0.1:7788，远端 N 个）`。

## 4. 任务认领

```
POST /tasks/{taskId}/claim     认领指定任务
POST /tasks/claim-next         认领最老的一条待办；没有就 404
```

语义：

- `QUEUED → RUNNING`，并把认领人写进 `assignee`；
- 两个人同时认领：靠 `version` 乐观锁，只有一个成功，另一个 409（消息里带对方是谁）；
- 同一个人重复认领：幂等 200，不重复推进版本；
- 认领**不等于做完**：活要在会话里干，干完再 `roam_task_update(complete)`。

插件侧对应新工具 `roam_task_claim`（第 9 个工具），省略 `taskId` 就是 claim-next。

## 5. 实测记录（2026-12-29）

用真实插件实现 + 真实控制面（`127.0.0.1:7788`，PG 后端）跑 `node tools/two-machine-e2e.mjs`：

```
1. 插件建任务: task_21325010b92b40229070
2. 板子上可见: 双机协同端到端验证 ｜ QUEUED ｜ taskId 一致: true
3. 认领: 本地 RUNNING ｜ 板上 RUNNING ｜ assignee dsh:desktop:JA093188
4. 完成: COMPLETED ｜ 板上 COMPLETED
5. 对已完成任务再 start: invalid_transition
6. 过期版本推进: 409 ｜ 任务版本已变化，请先读取最新状态
7. 离线建的任务恢复后上板: task_1151a9bb500d4cf090ab
✔ 端到端通过：插件与共享板是同一份事实，离线改动会自己补上
```

另外两条是在宿主里直接验证的（热更新，未重启 DSH）：

- `roam_diagnostics`：`任务板：共享（对端 http://127.0.0.1:7788，远端 1 个）`；
- `roam_task_create` 建的任务（`task_bd13fc4076f546fa8c43`）在板子上按同一 taskId 查得到。

## 6. 离线补推与并发冲突（0.1.15）

### 离线补推

断网时照常建/改/认领，改动进 `outbox` 队列；**下一次任何工具调用**先把队列按顺序补推，
成功一条删一条，连不上就停在那等下次。

- 创建用 `localId` 当幂等键 → "上次其实建成功了但响应丢了"不会建出两条；
- 补推成功后本地镜像的 `taskId` 换成对端返回的，映射记在 `idMap`；
- 被状态机拒绝的条目会写 `syncError` 并丢弃，不会永远堵住队列。

### 并发冲突（乐观锁）

`POST /tasks/{taskId}/transition` 现在接受 `expectedVersion`：

- 版本不符 → `409`，消息"任务版本已变化，请先读取最新状态"，**不写库**；
- 插件调用时自动带上本地版本；冲突时返回 `version_conflict`，而不是悄悄覆盖。

不带 `expectedVersion` 仍然可用（兼容旧调用），但那就是"最后写的赢"。

## 7. 认领租约（0.1.18）

对方指出一个真问题：**A2A 投进来的任务会永远停在待办**，因为认领只由某个会话发起。
而反过来更要命的是——如果认领之后那个人崩了/断网了/换机器了，任务会永远卡在"进行中"，
别人也不能认领。所以认领必须能**收回来**。

现在的语义：

| 动作 | 效果 |
|---|---|
| `POST /tasks/{id}/claim` | `QUEUED → RUNNING`，写 `assignee` / `claimedAt` / `leaseExpiresAt`（默认 300 秒，可传 `leaseSeconds`） |
| 租约过期 | 读板（`GET /tasks`）或 `claim-next` 时懒回收：退回 `QUEUED`，清空 `assignee`，记 `requeueReason: lease_expired`，响应里带 `requeued: N` |
| 未过期 | 别人认领一律 409，不会互相踩 |

为什么是懒回收而不是后台定时器：store 按租户隔离，后台扫全租户要维护租户清单；
而看板本来 4 秒轮询一次，读的时候顺手回收已经够用，也不用多一个进程。

实测（本地控制面 + PG）：

```
认领: RUNNING ｜ 到期: 2026-12-29T08:46:34.719Z
（等 32 秒）
回收后状态: QUEUED ｜ 原因: lease_expired ｜ 本次回收: 1
```

**仍然没解决的部分**：租约解决"卡住能收回"，不解决"谁来干"。任务被认领之后，
真正干活的是那个会话（人或模型）。要让 A2A 投递的任务自动被执行，需要一个执行器
接入 agent loop —— 这一版没做，也不假装做了。

## 8. 还没做的（别当成已通）

| 缺口 | 现状 | 影响 |
|---|---|---|
| ~~离线补推~~ | **已补（0.1.15）**：`outbox` 队列 + 幂等重放 | 断网期间的任务恢复后自己上板 |
| ~~冲突检测~~ | **已补**：`expectedVersion` → 409 | 不再静默覆盖别人的修改 |
| ~~工具读板~~ | **已补**：`roam_task_list` 合并共享板，返回 `board.mode` | 工具与面板口径一致 |
| ~~认领卡死~~ | **已补（0.1.18）**：认领带租约，过期懒回收 | 崩掉的认领会自动释放 |
| **自动执行** | 认领仍要有人发起，没有执行器 | A2A 投递的任务会一直等在待办，直到有会话认领 |
| **字段级合并** | 冲突只报错，不做自动合并 | 需要人/模型读最新状态再决定 |
| **SSE 续传** | 只有 `once=1` 回放最近 5 条 | 断线重连会漏事件 |

## 9. 回归命令

```powershell
node tools/two-machine-e2e.mjs                 # 需要控制面在跑
node --test plugins/dsh-roam/test/outbox.test.mjs
node --test plugins/dsh-roam/test/remote-sync.test.mjs
node --experimental-strip-types --test apps/roam-api/test/claim.test.ts
node --experimental-strip-types --test apps/roam-api/test/lease.test.ts
```
