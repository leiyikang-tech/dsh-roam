# Sprint 0 计划与验收口径

> ⚠️ **历史快照（Sprint 0）**：开工前的验收口径。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

> 对应《DSH Roam 系统设计说明书 V1.0》第 11 章（实施路线）与 12.2（待冻结清单）。
> 目的：在拿到 DSH 源码证据之前，把**不依赖外部事实**的工程地基全部立起来，并让 CI 能阻止"提前实现"。

## 1. 为什么先做 Sprint 0

设计文档已经回答了"写什么、谁来写、状态谁推进、失败怎么恢复"，但有 4 类事实尚未闭合：

| 未闭合项 | 阻塞内容 | 若不等待的后果 |
|---|---|---|
| DSH 目标 Commit 与 Provider 签名（Q-01～Q-04） | Session Sync、输入注入、Tool 拦截、UI Slot、Host/Sandbox/PTY | 接口猜错 → 上层同步/授权逻辑重写 |
| ADAS 设备证明与 claim 映射（Q-05） | 设备风险、委托上下文 | 安全模型返工 |
| BPM 回调签名与重放窗口（Q-06） | 业务审批链路 | 验签/幂等重做 |
| Vault lease 协议（Q-07） | 凭证代理 | 秘密管理返工 |

Sprint 0 的策略是：**先把与这些事实无关的部分做到可验收**，同时把"哪些契约被阻塞"变成 CI 可判定的状态。

## 2. 五项任务与出口准则

### S0-1 契约门禁（`tools/contract-gate`）

- 规则 15 条，全部来自说明书 6.1 与附录 B，不是通用 lint：
  C-001 前缀｜C-002 path 不重复前缀｜C-003 operationId 唯一 + camelCase｜C-004 tags/summary｜C-005 401/403｜C-006 写操作 Idempotency-Key｜C-007 PUT/PATCH 并发控制｜C-008 列表 limit≤200 + cursor｜C-009 路径参数｜C-010 data/meta 包络｜C-011 错误结构｜C-012 $ref 可解析｜C-013 安全方案｜C-014 95 操作/29 契约/传输分布｜C-015 操作可追溯到契约包
- 快照基线 `.contract-snapshot.json`：95 个 operationId 的请求字段、必填、响应码、参数、枚举。
- 破坏性判定：删 operationId / 改 method / 改 path / 新增必填 / 删响应码 / 删枚举值 / 参数变必填 → error；新增可选 → info。
- **出口**：`npm run gate` 退出码 0，error=0，warn=0；人为改坏契约时退出码 1。

### S0-2 平台内核（`packages/kernel`）

| 组件 | 语义要点 | 对应用例 |
|---|---|---|
| 幂等 `InMemoryIdempotencyStore` | 同 key 同摘要→replay；不同摘要→conflict；执行中→in_flight；失败 abort 可重试；TTL 24h | 5 |
| Outbox / Dispatcher / Inbox | 聚合版本唯一；至少一次；消费者按 eventId 去重；毒丸进死信 | 4 |
| 事件校验 | 事件族白名单（16 族）；payload 敏感键直接拒绝（C-06） | 1 |
| 游标 `CursorStore` | 只增不减；早于保留窗口→expired（对应 410） | 3 |
| 输入仲裁 `InputArbiter` | 按 Session 串行分配 arbSeq；inputId 幂等；会话锁租约；版本冲突 | 5 |
| 错误/包络/ID/摘要 | 错误码表（17 条）与状态码、retryable 一致；未知异常不外泄；稳定序列化摘要 | 6 |
| **出口** | 24 用例全绿；错误码表与附录 D 一致。 | |

### S0-3 状态机（`packages/state-machines`）

- 12 个对象：Workspace、Resource、Host、Runtime、RootTask、Interaction、BpmApproval、SideEffect、Media、Delegation、CredentialLease、Device。
- 每个机器做 5 类检查：结构自检、可达性、终态不可逆、**穷举全部状态对**（声明才允许）、守卫 fail-closed。
- 另有 7 条"设计基线一致性"断言（如 WAITING→RUNNING 必须带决策+委托守卫；UNKNOWN 副作用不得直接回到 IN_PROGRESS）。
- **出口**：79 用例全绿，穷举覆盖每个机器的 N×(N-1) 个非法组合。

### S0-4 数据层（`db`）

- 0001_core.sql：workspace / member / resource / version / binding / acl / session_binding / cursor / arbitration / task / attempt / deadline / side_effect / host / runtime / interaction / decision / delegation / lease / device / media / notification / audit。
- 0002_outbox_idempotency.sql：outbox_event（`UNIQUE(aggregate_id, aggregate_version)`）、inbox_consumption、idempotency_record（五元组主键）。
- 约束设计重点：`uq_task_active_attempt`（部分唯一）、`uq_runtime_active_task`（INV-03）、`uq_side_effect`（task+key+digest）、`uq_delivery_dedupe`。
- 无数据库时的替代验证：`db/test/migrations.test.ts` 解析 DDL，检查主键/外键/TIMESTAMPTZ/命名/tenant 列，并**逐表比对 CHECK 取值与状态机是否完全一致**。
- **出口**：20 用例全绿；有 Docker 时 `npm run db:migrate` 成功。

### S0-5 DSH 核验表（`tools/dsh-verify`）

- 5 个 seam：session-provider、session-stream-input、tool-guard-approval、ui-slot、host-sandbox-pty。
- 每个 seam 记录六要素（repo/branch/commit/file/symbol/test/command/result/时间/复核人）+ 3 个必须回答的问题 + 阻塞契约。
- 规则：状态为 VERIFIED 才允许对应契约进入实现；commit 必须 40 位十六进制；结论必须可判定；缺字段即报错。
- **出口**：`npm run verify:dsh` 在证据齐备时返回 0，不足时返回 1 并列出被阻塞契约。**已达成**：5/5 VERIFIED。

## 3. 时间盒（2 周，2 人）

| 天 | 内容 | 交付 |
|---|---|---|
| D1–D2 | 契约门禁 + 快照基线 | CI 可跑，坏契约能被拦 |
| D3–D5 | 内核（幂等/Outbox/游标/仲裁） | 单测覆盖 7.6 幂等矩阵 |
| D6–D8 | 12 个状态机 + 穷举用例 | 非法转换全覆盖 |
| D9–D10 | 迁移与 DDL 校验 | 表结构 + 一致性测试 |
| D11 | API 骨架 + 端到端用例 | 包络/幂等/SSE 可演示 |
| D12 | 核验表 + CI + 文档 | G2 判定可执行 |
| D13–D14 | 缓冲与评审 | Sprint 0 验收 |

## 4. "可进入编码"的判定（建议写入项目章程）

同时满足以下 4 条，才把阶段标记为 **Implementation**；否则仍为 **Pre-research**，不计入交付进度：

1. `npm run gate` 通过（契约冻结的机械前提）；
2. `npm run verify:dsh` 中 Q-01～Q-04 对应 seam 至少 4/5 VERIFIED；
3. Q-05/Q-06/Q-07 拿到协议草案（可打桩）；
4. CI 能在 PR 上跑完 gate + typecheck + test，且红/绿可解释。

## 5. 已知取舍（诚实记录）

- `apps/roam-api` 的 `Store` 是内存实现，重启即丢；这是刻意的：Sprint 0 只验证机制，不验证持久化。
- SSE 路由支持 `?once=1` 仅用于测试；生产长连接由心跳维持。
- `C-011 错误结构` 目前是 warn 级：现有契约里部分错误响应直接内联 schema，等 OpenAPI 下一版统一后再收紧为 error。
- 幂等键最小长度取 8（契约里是 16）：骨架期放宽，S1 与网关对齐后改回 16 并全量回归。
