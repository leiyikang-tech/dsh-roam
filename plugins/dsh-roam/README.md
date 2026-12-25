# dsh-roam

DSH Roam 的 DSH 侧插件（Host bundle）。提供跨会话、跨设备的任务账本与状态机。

## 工具

| 工具 | 作用 |
|---|---|
| `roam_task_create` | 创建任务，初始状态 `QUEUED`；`clientKey` 保证同一会话内重复提交不产生第二条 |
| `roam_task_list` | 按状态列出任务，附带各状态计数 |
| `roam_task_update` | 推进状态；非法转换与守卫不满足都会被拒绝且不修改任何数据 |

## 状态机

```
QUEUED --start--> RUNNING --wait--> WAITING --resume--> RUNNING
  |                  |  |             |  |
  |                  |  +--pause--> PAUSED --requeue--> QUEUED
  |                  |                |
  |                  +--complete--> COMPLETED（终态）
  +--cancel--> CANCELLED（终态）
```

守卫（缺证据即拒绝）：

| 转换 | 守卫 | 需要的参数 |
|---|---|---|
| RUNNING → WAITING | `interactionPendingOrExternalDep` | `waitingOn` |
| WAITING → RUNNING | `decisionApprovedAndDelegationValid` | `resolution` |
| RUNNING → PAUSED | `safePointReached` | `safePoint: true` |
| WAITING → FAILED | `decisionRejectedOrExpired` | `reason` |
| FAILED → QUEUED | `retryAllowlistedAndSideEffectsReconciled` | `retryAllowlisted: true` + `sideEffectsReconciled: true` |

## 数据

`$DSH_HOME/roam-ledger/tasks.json`，原子写（临时文件 + rename）。v1 是本机账本；
S1 换成 PostgreSQL 仓储，表结构见仓库 `db/migrations/0001_core.sql` 的 `root_task` / `task_attempt`。

## 边界

- 不写任何 Session 事件（ADR-01：Session 事件只有 DSH 一个事实源）
- 不涉及审批、凭证、媒体、跨设备传输（等 G2 核验结论）
- 无网络请求，无遥测
- 关闭插件即卸载三个工具；任务文件保留
