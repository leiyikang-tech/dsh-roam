# 实现状态（2026-12-27）

口径：**「已实现」= 有代码、有测试、按契约返回正确状态码与包络；不代表已联调外部系统。**

## 1. 契约覆盖

| 层次 | 数量 | 状态 |
|---|---|---|
| REST 操作 | 85 | **全部注册并实现**（方法/路径/契约标注与 spec 逐条比对） |
| 内部契约（INTERNAL） | 7 | 端口 + 进程内 Fake 实现；真实绑定等 G2 |
| SSE 流 | 2 | 已实现（`/sessions/{id}/stream`、`/runtimes/{id}/telemetry/stream`） |
| WS 流 | 1 | **未实现**（`/terminals/{id}/stream`，需 `@fastify/websocket`） |
| 契约包 | 29 | REST 覆盖 25；其余 4 由内部契约与流承担 |

## 2. 按契约包的实现深度

### 完整业务规则（状态机 + 守卫 + 幂等 + 越权）

| 契约包 | 实现要点 |
|---|---|
| `API-WS-ARCHIVE` | ACTIVE→ARCHIVING→ARCHIVED→RESTORING，非法迁移 409 |
| `API-WS-HIERARCHY` | 子树递归（深度上限 16）、移动时向上追溯成环 → `WORKSPACE_CYCLE_DETECTED` |
| `API-WS-TEMPLATE` | 模板落库 → apply 生成工作区并记录来源 |
| `API-SS-001` | 增量补拉、`oldestAvailableSeq` 之外的游标 → `CURSOR_EXPIRED`(410) |
| `API-SS-003` | 输入仲裁：同 `inputId` 幂等、版本冲突 409、并发忙 429 |
| `API-MB-003` | 被指派人校验、过期 410、请求版本、操作摘要绑定、nonce 防重放 |
| `API-MB-004` | 未批准不得授权、摘要不匹配拒（审批≠授权） |
| `API-TS-RETRY` | 仅 FAILED 可重试；需 `retryAllowlisted` + `sideEffectsReconciled`；写 attempt |
| `API-TS-DEADLINE` | 时间格式校验、状态 SCHEDULED/CANCELLED |
| `API-TS-SIDEEFFECT` | INTENT → COMMITTED/NOT_STARTED/UNKNOWN |
| `API-TH-LIFECYCLE` | DRAFT→PUBLISHED→ACTIVE→…→REVOKED，非法迁移 409 |
| `API-MOBILE-MEDIA` | 分片累积、完成后进 SCANNING、**未通过扫描不可预览**(422) |
| `API-SG-CREDENTIAL` | TTL 上限 24h、只存 `credentialRef` 不存秘密、撤销后不可续期(422) |
| `API-SG-DEVICE` | 高危信号（root/越狱/模拟器/未证明）→ HIGH |
| `API-RB-ACL` | 授予/列出/更新/撤销，按 `resourceId` 过滤 |
| `API-BPM-ADAPTER` | 同 `approvalId+verdict` 重复投递幂等 |
| `API-SG-POLICY-ADMIN` | validate 校验规则形状；simulate 命中 deny 则 DENY；rollback 切版本 |

### 记录级语义（持久化 + 校验 + 生命周期字段）

`API-TH-SCHEMA`、`API-TH-BINDING`、`API-TH-USAGE`、`API-WS-CLONE`、`API-WS-IMPORT-EXPORT`
（job 以 QUEUED 落库）、`API-RM-FS`（分片累积、完成态）、`API-RM-PTY`（开/关、离线主机拒绝）、
`API-RM-TELEMETRY`、`API-NT-SUBSCRIPTION`、`API-PL-UI`。

## 3. 明确未完成

| 项 | 阻塞原因 | 替代方案 |
|---|---|---|
| WS 终端流 | 未装 `@fastify/websocket` | 先走 SSE 轮询接口，或补依赖 |
| BPM 回调签名/重放窗口 | Q-06 协议未定 | 当前只做幂等，不验签——**生产禁用** |
| ADAS 设备证明 | Q-05 协议未定 | 风险等级基于客户端上报信号 |
| Vault 租约 | Q-07 协议未定 | 只存 `vault://` 引用，不换取真实凭证 |
| 策略在线判定 | Q-09 规则语言未定 | simulate 是示例求值器，非生产引擎 |
| 真实 DSH Session 调用 | G2 未核验（0/5） | 内部端口 + Fake |
| PostgreSQL 集成测试 | 本机 Docker 未运行 | 已用假连接池验证 SQL 形状（6 项） |

## 4. 质量基线

```
npm test       173 项通过（契约 6 / 行为 16 / 文档存储 6 / 内核 24 / 状态机 79 /
                          门禁 13 / 核验 7 / DDL 20 / 插件冒烟 41）
npm run gate   PASS（spec 1.1.0）REST 85 / 内部 7 / SSE 2 / WS 1 = 95，29 契约包，error 0 warn 0
npm run typecheck  0 error
```

## 5. 下一步

1. WS 终端流（补 `@fastify/websocket`）。
2. DSH 插件：`tools/pre-execute` 守卫 —— 有等待中审批的会话禁止执行副作用工具。
3. 插件可见面板：Client 插件渲染当前 Roam 任务（需确认槽位数据通道）。
4. PostgreSQL 集成测试：`docker compose up` 后跑 `db:migrate` + 同一套 173 项测试。
