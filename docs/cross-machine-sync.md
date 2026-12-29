# 跨机同步与任务认领（0.1.14）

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
1. 插件建任务: task_927d38d6b27f4a728e66
2. 板子上可见: 双机协同端到端验证 ｜ QUEUED ｜ taskId 一致: true
3. 认领: 本地 RUNNING ｜ 板上 RUNNING ｜ assignee dsh:desktop:JA093188
4. 完成: COMPLETED ｜ 板上 COMPLETED
5. 对已完成任务再 start: invalid_transition
✔ 端到端通过：插件与共享板是同一份事实
```

另外两条是在宿主里直接验证的（热更新，未重启 DSH）：

- `roam_diagnostics`：`任务板：共享（对端 http://127.0.0.1:7788，远端 1 个）`；
- `roam_task_create` 建的任务（`task_bd13fc4076f546fa8c43`）在板子上按同一 taskId 查得到。

## 6. 还没做的（别当成已通）

| 缺口 | 现状 | 影响 |
|---|---|---|
| **待同步队列的补推** | 离线时只标 `pendingSync`，不会自动补推 | 断网期间建的任务不会自己上板，要人工重放 |
| **冲突合并** | 同一任务两边都改时按"先到先写"，没有字段级合并 | 会丢其中一次修改（版本号能看出来） |
| **认领后的执行** | 认领只是"谁来干"，没有执行器 | 板子不会自己干活 |
| **SSE 续传** | 只有 `once=1` 回放最近 5 条 | 断线重连会漏事件 |

## 7. 回归命令

```powershell
node tools/two-machine-e2e.mjs                 # 需要控制面在跑
node --test plugins/dsh-roam/test/remote-sync.test.mjs
node --test apps/roam-api/test/claim.test.ts   # 需要 node --experimental-strip-types
```
