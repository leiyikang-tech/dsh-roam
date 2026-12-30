# Durable 工作流：多个任务协同完成一个大任务

参考 `@earendil-works/pi-durable`（durable agent harness：把状态先落盘，进程死了重开接着做）。
这里不照搬它的运行时，而是把同样的性质落在本仓库已有的机制上。

## 一句话

一个大任务拆成若干**真任务**，按依赖推进；每一步都有检查点；跨人执行必须先授权；
进程重启后从检查点继续，重复推进不会重复建任务。

## 跟 pi-durable 的对应关系

| pi-durable 里的东西 | 这里对应的 | 差别 |
| --- | --- | --- |
| 会话/条目先落盘再展示 | 工作流文档 + `stepStates` 检查点先写库 | 没有 transcript，检查点是步骤状态 |
| 进程死掉重开接着做 | 重启后 `tick` 从检查点继续 | 推进由 API 的 tick 驱动，不是进程内 runtime |
| 模型请求算一次尝试，失败重试 | 步骤被中断算一次 `restarts` | 上限 `restartLimit`，超了判失败（防崩溃循环） |
| 子任务（child tasks） | 步骤 = 任务（`parentTaskId` 指向大任务） | 复用了认领、租约、审计、看板 |
| 等待策略 | `allSettled` / `failFast` / `any` | 同语义 |
| 中止（bottom-up） | `abort` 连子任务一起取消 | 同语义 |
| signal | 审批通过/驳回这一种外部信号 | 只保留一种，够用为止 |

## 数据

- `workflow`（前缀 `wf_`）：`workflowId`、`title`、`state`、`policy`、`authorization`、`restartLimit`、`steps`、`stepStates`、`parentTaskId`
- 大任务本身是一条 `task`（`kind: workflow-parent`），子任务带 `parentTaskId` + `workflowId` + `workflowStep`

步骤状态机：

```
PENDING ──依赖满足+授权通过──▶ READY ──建好任务──▶ RUNNING ──任务终态──▶ DONE / FAILED / SKIPPED
   └──授权不通过──▶ BLOCKED（等审批或直接不允许）
RUNNING ──租约过期/任务丢失──▶ READY（restarts+1）；超过 restartLimit ──▶ FAILED
```

## 授权规则（宁严不松）

1. 所有者自己做：放行
2. 在白名单里且 `requireApproval=false`：放行
3. 在白名单里但要求审批：必须所有者 `POST /workflows/{id}/approve` 通过
4. 不在白名单：**拒绝**（不是"等审批"，是根本不允许）
5. 审批被驳回：拒绝，原因写进 `blockedReason`

只有所有者能审批、能中止；别人来调一律 403。

## 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/roam/v1/workflows` | 建工作流（`steps` 带 `dependsOn`/`assignee`；成环直接 400） |
| GET | `/api/roam/v1/workflows/{id}` | 看检查点与阻塞原因 |
| GET | `/api/roam/v1/workflows` | 列表 |
| POST | `/api/roam/v1/workflows/{id}/tick` | 推进一步（幂等） |
| POST | `/api/roam/v1/workflows/{id}/approve` | 所有者审批某人可承接 |
| POST | `/api/roam/v1/workflows/{id}/abort` | 中止并取消未完成子任务 |

契约包 `API-DURABLE`，6 个操作；契约门禁 101 REST / 111 总操作。

## 幂等与恢复怎么保证的

- **不重复建任务**：只有 `status=READY` 且没有 `taskId` 的步骤才会 `create`；勾上 `taskId` 后同一个输入再算一次不会重复（用例 `幂等：连推两次`）
- **重启接续**：检查点在库里，换一个 server 实例共用同一份存储照样接着走（用例 `重启接续`）
- **崩溃循环有上限**：`restarts > restartLimit` → `FAILED`，不会无限重试
- **上游失败**：下游直接 `SKIPPED`；`failFast` 立刻整体失败，`allSettled` 等其余跑完再判

## 目前没做的（如实）

- 没有进程内 runtime：推进靠调用 `tick`（或后续加定时器），不是后台常驻调度
- 没有把工具调用纳入检查点：一步的副作用边界就是"那个任务完成/失败"
- 没有跨租户协作：白名单里的人必须在同一租户内有 token
- 没有 `signal` 的复杂键语义，只有审批

## 相关用例

- `packages/domain` 引擎：`apps/roam-api/test/durable.test.ts`（16 条：依赖、崩溃、上限、授权、三种策略、幂等）
- HTTP 与重启：`apps/roam-api/test/durable-http.test.ts`（5 条：协作、跨人授权、越权 403、中止级联、重启接续）
