# 自动化测试清单（自动生成）

> 由 `node tools/inventory.mjs --write` 生成，勿手改。
> 生成时间：2026-12-30T07:51:01.255Z

合计 **451** 项测试，失败 **0** 项；测试文件 47 个；自检脚本 43 个。

## 关键模块覆盖

| 关键模块 | 测试文件数 | 状态 |
|---|---|---|
| 平台内核（幂等/游标/仲裁/包络） | 1 | ✅ |
| 状态机（12 个对象） | 1 | ✅ |
| 领域处理器（85 个 REST） | 1 | ✅ |
| API 运行时（鉴权/幂等/包络） | 2 | ✅ |
| 存储（内存 + PG 文档存储） | 4 | ✅ |
| 审批引擎（多人/四眼/摘要/时效） | 1 | ✅ |
| 通讯层（传输/守卫/隔离等级） | 4 | ✅ |
| A2A 互操作（状态映射/Agent Card/contextId） | 5 | ✅ |
| 控制面 HTTP（契约 91 项 + 行为 + WS） | 24 | ✅ |
| 画布（布局 + HTTP） | 1 | ✅ |
| 契约门禁 | 1 | ✅ |
| 插件（smoke + 宿主加载） | 43 | ✅ |

## 逐文件明细

| 测试文件 | tests | pass | fail |
|---|---|---|---|
| `apps/roam-api/test/a2a-http.test.ts` | 6 | 6 | 0 |
| `apps/roam-api/test/a2a-stream.test.ts` | 2 | 2 | 0 |
| `apps/roam-api/test/agent-card.test.ts` | 3 | 3 | 0 |
| `apps/roam-api/test/audit.test.ts` | 18 | 18 | 0 |
| `apps/roam-api/test/behavior.test.ts` | 18 | 18 | 0 |
| `apps/roam-api/test/board.test.ts` | 7 | 7 | 0 |
| `apps/roam-api/test/claim.test.ts` | 6 | 6 | 0 |
| `apps/roam-api/test/contract.test.ts` | 6 | 6 | 0 |
| `apps/roam-api/test/deep-branches-2.test.ts` | 6 | 6 | 0 |
| `apps/roam-api/test/deep-branches-3.test.ts` | 6 | 6 | 0 |
| `apps/roam-api/test/deep-branches.test.ts` | 8 | 8 | 0 |
| `apps/roam-api/test/discussion.test.ts` | 8 | 8 | 0 |
| `apps/roam-api/test/dispatch.test.ts` | 2 | 2 | 0 |
| `apps/roam-api/test/errors.test.ts` | 10 | 10 | 0 |
| `apps/roam-api/test/governance.test.ts` | 7 | 7 | 0 |
| `apps/roam-api/test/healthz.test.ts` | 2 | 2 | 0 |
| `apps/roam-api/test/lease.test.ts` | 5 | 5 | 0 |
| `apps/roam-api/test/lifecycle.test.ts` | 4 | 4 | 0 |
| `apps/roam-api/test/multi-node.test.ts` | 4 | 0 | 0 |
| `apps/roam-api/test/outbox-wiring.test.ts` | 5 | 5 | 0 |
| `apps/roam-api/test/pg-store.test.ts` | 6 | 0 | 0 |
| `apps/roam-api/test/reachability.test.ts` | 4 | 4 | 0 |
| `apps/roam-api/test/security-http.test.ts` | 5 | 5 | 0 |
| `apps/roam-api/test/ws.test.ts` | 5 | 5 | 0 |
| `apps/roam-canvas/test/canvas.test.ts` | 5 | 5 | 0 |
| `db/test/document-store.test.ts` | 6 | 6 | 0 |
| `db/test/integration.test.ts` | 11 | 0 | 0 |
| `db/test/migrations.test.ts` | 20 | 20 | 0 |
| `db/test/transactions.test.ts` | 8 | 0 | 0 |
| `packages/a2a/test/a2a.test.ts` | 9 | 9 | 0 |
| `packages/a2a/test/client.test.ts` | 8 | 8 | 0 |
| `packages/a2a/test/context-map.test.ts` | 9 | 9 | 0 |
| `packages/a2a/test/server.test.ts` | 10 | 10 | 0 |
| `packages/a2a/test/streaming.test.ts` | 5 | 5 | 0 |
| `packages/api-runtime/test/identity.test.ts` | 3 | 3 | 0 |
| `packages/api-runtime/test/runtime.test.ts` | 10 | 10 | 0 |
| `packages/approval/test/approval.test.ts` | 10 | 10 | 0 |
| `packages/comm/test/comm.test.ts` | 9 | 9 | 0 |
| `packages/comm/test/discovery.test.ts` | 9 | 9 | 0 |
| `packages/comm/test/registry-server.test.ts` | 11 | 11 | 0 |
| `packages/comm/test/transport-mcp.test.ts` | 6 | 6 | 0 |
| `packages/domain/test/domain.test.ts` | 5 | 5 | 0 |
| `packages/kernel/test/kernel.test.ts` | 24 | 24 | 0 |
| `packages/security/test/security.test.ts` | 16 | 16 | 0 |
| `packages/state-machines/test/transitions.test.ts` | 79 | 79 | 0 |
| `tools/contract-gate/test/gate.test.ts` | 13 | 13 | 0 |
| `tools/dsh-verify/test/verify.test.ts` | 12 | 12 | 0 |

## 自检脚本

| 脚本 | 内容 | 结果 |
|---|---|---|
| `plugins/dsh-roam/test/smoke.mjs` | 插件冒烟（47 项断言） | ✅ |
| `plugins/dsh-roam/test/host-load.mjs` | 插件宿主加载（8 工具 + 守卫 + 面板路由） | ✅ |
| `plugins/dsh-roam/test/engines.test.mjs` | 适配范围（engines.dsh × 宿主算法矩阵） | ✅ |
| `plugins/dsh-roam/test/hot-reload.mjs` | 插件热升级（换实现免重启） | ✅ |
| `plugins/dsh-roam/test/hot-boot.mjs` | 引导层热重载（改注册面也不重启） | ✅ |
| `plugins/dsh-roam/test/tool-output-schema.test.mjs` | 工具输出 schema（8 个工具的错误分支） | ✅ |
| `plugins/dsh-roam/test/boot-tool-reload.test.mjs` | 重挂后旧工具包装执行新实现 | ✅ |
| `packages/api-runtime/test/identity.test.ts` | 身份验证（令牌绑定，忽略请求头冒充） | ✅ |
| `plugins/dsh-roam/test/boot-reregister.test.mjs` | 引导层重挂不重复注册路由 | ✅ |
| `plugins/dsh-roam/test/shared-board.test.mjs` | 共享任务板（对端合并 + 降级） | ✅ |
| `plugins/dsh-roam/test/boot-routes.test.mjs` | 引导层晚就绪路由（冷启动 400 回归） | ✅ |
| `plugins/dsh-roam/test/panel.test.mjs` | 会话面板渲染与交互（无浏览器） | ✅ |
| `tools/version-gate.mjs` | 版本门禁（0.x 阶段、各包一致） | ✅ |
| `db/test/integration.test.ts` | PostgreSQL 集成（无库显式跳过） | ✅ |
| `db/test/transactions.test.ts` | 事务与并发护栏（连接复用/回滚/租约/并发仲裁） | ✅ |
| `apps/roam-api/test/audit.test.ts` | 审计链：留痕 / seq / 篡改检测 / 审批入链（4 条） | ✅ |
| `apps/roam-api/test/discussion.test.ts` | 任务讨论：只追加 / seq / 渠道 / A2A 正文入线（6 条） | ✅ |
| `apps/roam-api/test/agent-card.test.ts` | Agent Card 说真话（默认 bearer / 声明的 URL 必须存活） | ✅ |
| `apps/roam-api/test/governance.test.ts` | 任务归属 / 跨用户批准 / 上下级（7 条） | ✅ |
| `apps/roam-api/test/healthz.test.ts` | 就绪探针（存储可用 200 / 不可用 503） | ✅ |
| `apps/roam-api/test/lease.test.ts` | 认领租约（过期回收/不允许抢占） | ✅ |
| `apps/roam-api/test/claim.test.ts` | 任务认领（认领/重复/抢占/claim-next） | ✅ |
| `plugins/dsh-roam/test/diagnostics-version.test.mjs` | 诊断带版本漂移字段 | ✅ |
| `plugins/dsh-roam/test/desktop-generations.test.mjs` | Desktop 生成目录布局（profile junction 重指） | ✅ |
| `plugins/dsh-roam/test/kernel-watch.test.mjs` | 事件优先（软链切换/reload.request 触发重挂） | ✅ |
| `plugins/dsh-roam/test/kernel-upgrade.test.mjs` | 内核识别包升级（软链切换 + 版本漂移） | ✅ |
| `plugins/dsh-roam/test/board-count.test.mjs` | 共享看板计数自洽（总数=分状态之和，远端计数不受 limit 影响） | ✅ |
| `plugins/dsh-roam/test/boot-self-dir.test.mjs` | 引导层按自己所在包找实现（不是 stub 的旧包） | ✅ |
| `plugins/dsh-roam/test/output-json.test.mjs` | 工具输出必须是 lossless JSON（无 undefined） | ✅ |
| `plugins/dsh-roam/test/chinese-output.test.mjs` | 输出必须中文（9 工具成功/失败分支） | ✅ |
| `plugins/dsh-roam/test/outbox.test.mjs` | 离线补推（断网建/改 → 恢复自动上板） | ✅ |
| `plugins/dsh-roam/test/remote-sync.test.mjs` | 跨机同步（远程优先/拒绝/离线/认领） | ✅ |
| `apps/roam-api/test/board.test.ts` | 任务板页面与写面（建/推进/灌数据） | ✅ |
| `apps/roam-api/test/multi-node.test.ts` | 多机协同（两节点共用一个库） | ✅ |
| `apps/roam-api/test/reachability.test.ts` | 91 项操作全量可达（无 500） | ✅ |
| `apps/roam-api/test/lifecycle.test.ts` | 生命周期链（副作用/策略/订阅/用量） | ✅ |
| `apps/roam-api/test/errors.test.ts` | 错误路径与边界（拒绝得对） | ✅ |
| `apps/roam-api/test/deep-branches.test.ts` | 深层分支（交互/媒体/会话/ACL/提醒） | ✅ |
| `apps/roam-api/test/deep-branches-2.test.ts` | 深层分支（层级/克隆/截止/宿主/回滚） | ✅ |
| `apps/roam-api/test/deep-branches-3.test.ts` | 深层分支（输入仲裁/回滚边界/用量） | ✅ |
| `tools/dsh-verify/test/verify.test.ts` | G2 核验表（证据/支持度/门禁） | ✅ |
| `tools/restart-gate.mjs` | 免重启门禁（注册面未漂移） | ✅ |
| `tools/run-smoke.mjs` | 一键验收（API + 画布 + 插件） | ✅ |

## 没有自动化测试的部分

| 项 | 原因 |
|---|---|
| PostgreSQL 集成 | 需要 Docker daemon；当前只有 fake-pool 单测 |
| DSH 真实宿主加载 | 需要重启宿主；用 host-load.mjs 以假 ctx 替代（真实拦截已人工复验一次） |
| 画布浏览器渲染 | 无浏览器驱动；只断言 HTML 结构与 HTTP 行为 |
| A2A 服务端端点 | 端点尚未实现（只有映射层与 Agent Card） |
