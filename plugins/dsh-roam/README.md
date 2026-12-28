# dsh-roam

DSH Roam 的 DSH 侧插件（Host bundle）。提供跨会话、跨设备的任务账本与状态机。

## 适配的 DSH 版本

声明：`engines.dsh = ">=0.2.2-0 <2.0.0-0"`。

DSH 有两条版本线：npm 发行线（`0.2.2-rc.5` / `0.3.0-rc.5` / `0.4.0-rc.1`）与 Desktop 发行线（`1.2.41`）。
一条范围同时盖住两条线。**逐版本实测过**：0.2.2-rc.5、0.3.0-rc.5、0.4.0-rc.1 均能安装并进入组合配置，
Desktop 1.2.41 上 8 个工具在跑；矩阵见 `docs/dsh-compat-matrix.md`（`node tools/dsh-matrix.mjs --write` 生成）。

阴性对照也做过了：把范围写窄成 `>=1.2.41` 的探针包在 0.4.0-rc.1 上被宿主当场拒绝——
写窄不是保守，是直接装不上。

缺失能力时按 `ctx.tools.register` → 拒绝挂载，`ctx.inject`/`ctx.on`/`ctx.plugin` → 降级并告警。
理由与宿主判定算法见 `docs/dsh-plugin.md` §0。

## 工具

| 工具 | 作用 |
|---|---|
| `roam_task_create` | 创建任务，初始状态 `QUEUED`；`clientKey` 保证同一会话内重复提交不产生第二条 |
| `roam_task_list` | 按状态列出任务，附带各状态计数 |
| `roam_task_view` | 读取单个任务（状态、版本、最后一条进度说明） |
| `roam_task_update` | 推进状态；非法转换与守卫不满足都会被拒绝且不修改任何数据 |
| `roam_task_bind` | 把当前会话绑定到某个任务（重新绑定覆盖旧值） |
| `roam_task_current` | 读回本会话绑定的任务；重启、压缩上下文、换设备后用它接上原来那件事 |

绑定是按 `sessionId` 存的，所以"这个会话在做哪件事"是可查询的事实，不依赖对话记忆。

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

`$DSH_HOME/roam-ledger/tasks.json`（`tasks` + `clientKeys` + `bindings`），原子写（临时文件 + rename）。
v1 是本机账本（对应 ADR-001 的模式 L）；S1 换成 PostgreSQL 仓储（模式 S），表结构见仓库
`db/migrations/0001_core.sql` 的 `root_task` / `task_attempt`。

## 边界

- 不写任何 Session 事件（ADR-01：Session 事件只有 DSH 一个事实源）
- 不涉及审批、凭证、媒体、跨设备传输（等 G2 核验结论）
- 无网络请求，无遥测
- 关闭插件即卸载六个工具；数据文件保留
- DSH 是 Host 节点而不是 Roam 控制面，理由见 `docs/adr-001-dsh-as-host.md`

## 安装（给别人看的那一版）

1. 插件管理器 → 从本地 bundle 安装 → 选 `local-dsh-roam-0.5.1.tgz`
2. **重启 DSH Desktop**（不重启不生效，原因见 docs/plugin-install.md）
3. 验证：调 `roam_diagnostics`，返回里有 `guard` 字段即为新版本

零运行时依赖，只用宿主注入的 `ctx.tools` / `ctx.on` / `ctx.inject('webServer')`；
数据在 `%APPDATA%\dsh-desktop\harness\roam-ledger\`，不联网。

完整说明：`docs/plugin-install.md`