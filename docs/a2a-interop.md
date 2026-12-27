# 能不能用 A2A 实现（结论 + 设计方案）

> 一句话结论：**能用，但只能覆盖"任务层"这一截。** A2A 能替掉我们的任务状态机与跨 Agent 派发，
> 替不掉租户、审批、审计、租约、会话接续 —— 那是 Roam 的全部价值所在。
> 所以定位是：**A2A 做对外联邦，MCP 做对内工具，Roam 控制面不动。**

## 1. A2A 到底给了什么（按规范 v1 核对过）

| 能力 | 规范里的东西 | 对我们的意义 |
|---|---|---|
| 任务生命周期 | `TaskState`：`SUBMITTED / WORKING / COMPLETED / FAILED / CANCELED / INPUT_REQUIRED / REJECTED / AUTH_REQUIRED / UNSPECIFIED` | 我们 7 个任务状态能一一对上 |
| 中途要人 | `INPUT_REQUIRED` + 客户端带 `taskId` 发新消息 | **正好是 Roam 的 WAITING** |
| 方法 | `SendMessage` / `SendStreamingMessage` / `GetTask` / `CancelTask` / `ListTasks` / `GetExtendedAgentCard` / `SetTaskPushNotificationConfig` | 一套 CRUD + 流式 + 推送回调 |
| 发现 | Agent Card 在 `/.well-known/agent-card.json` | 与我们已实现的 `/.well-known/dsh-roam` 并列 |
| 互操作 | `application/a2a+json`、`A2A-Version` 头、JSON-RPC / gRPC / HTTP+JSON 三种绑定 | 传输可换，不影响语义 |
| 产物 | `Artifact` + `TaskArtifactUpdateEvent` | 对应我们的 Media / SideEffect 的一部分 |
| 回调 | Push Notification（`TaskPushNotificationConfig`） | 对应我们的 SSE / WS |
| 扩展 | `AgentExtension`（可声明非标准字段） | 治理信息有地方放 |

## 2. 状态映射（已实现，10 项测试）

| Roam | A2A | 说明 |
|---|---|---|
| `QUEUED` | `TASK_STATE_SUBMITTED` | 已受理未开始 |
| `RUNNING` | `TASK_STATE_WORKING` | 处理中 |
| `WAITING` | `TASK_STATE_INPUT_REQUIRED` | **天然对齐**：等人/等外部依赖 |
| `PAUSED` | `TASK_STATE_WORKING` + `metadata.dsh-roam.paused=true` | A2A 无暂停态，靠扩展元数据保住语义 |
| `COMPLETED` | `TASK_STATE_COMPLETED` | 终态 |
| `FAILED` | `TASK_STATE_FAILED` | 终态 |
| `CANCELLED` | `TASK_STATE_CANCELED` | 终态 |

反向：`REJECTED → FAILED`、`AUTH_REQUIRED → WAITING`（我们靠 `pendingKind` 区分"等人批"还是"等授权"）。
往返七个状态全部无损，PAUSED 也能还原——这是靠扩展元数据，不是靠猜。

## 3. A2A 覆盖不到的（也就是我们的护城河）

| 我们的能力 | A2A 有吗 | 影响 |
|---|---|---|
| 12 个状态机（Workspace/Resource/Host/Runtime/Interaction/BpmApproval/SideEffect/Media/Delegation/CredentialLease/Device） | ❌ 只有 Task 一个 | 空间、主机、运行时这些对象没有对应物 |
| 多租户隔离 | ❌ `contextId` 只是一个字符串 | 得靠扩展 + 网关自己兜 |
| 多人审批（N-of-M、四眼、摘要绑定、nonce） | ❌ 只有"追加一条消息" | **核心差异** |
| 审计（谁、哪台设备、批了什么、依据是什么） | ❌ 无 | 合规必需 |
| 幂等（`Idempotency-Key` + 重放） | ⚠️ 只有 `messageId` | 我们的重放语义更强 |
| 会话接续（同一 Session 在另一台设备继续） | ❌ 会话在 Agent 侧，协议不表达 | **Roam 的立身之本** |
| 凭证租约（短期、可撤销） | ❌ | 靠 A2A 的 `AUTH_REQUIRED` 远远不够 |
| 契约门禁（95 操作为准据） | ❌ | 我们自己的工程约束 |
| 沙箱隔离等级（L0–L3） | ❌ | 得在 Roam 侧裁决 |

## 4. 落地方案：Roam 同时做 A2A 服务端与客户端

```
第三方 Agent ──A2A(SendMessage/GetTask)──▶ Roam A2A 端点 ──▶ Roam 控制面（状态机/审批/审计）
DSH Host    ──MCP(工具/上下文)──────────▶ 同上
Roam ──A2A(SendMessage)──▶ 外部 Agent（把子任务派出去）
```

**服务端**（对外暴露）：

| 端点 | 内容 |
|---|---|
| `GET /.well-known/agent-card.json` | Agent Card：协议版本、能力、技能（由契约生成）、鉴权方案、治理扩展 |
| `POST /a2a`（JSON-RPC） | `SendMessage` / `GetTask` / `CancelTask` / `ListTasks`（**已实现**，`packages/a2a/src/server.ts`） |
| `POST /a2a` + `SendStreamingMessage`（SSE） | 流式绑定，与普通方法共用同一入口（按 method 分流） |

**客户端**（把任务派给外部 Agent）：复用 `packages/comm` 的 Transport 适配器，新增 `a2a` 一种，
`Guard` 照旧裁决隔离等级 —— 外部 Agent 一律 `L3`。

**contextId**：不是拼前缀，走映射表 `(tenantId, scope, scopeId) → ctx_<32hex>`；同一组合幂等复用，未知 id 直接报错、跨租户报 `CONTEXT_TENANT_MISMATCH`（见 §9）。

**扩展**：`metadata["dsh-roam"]` 携带 `tenantId / version / waitingOn / paused / approvalRef`，
URI 为 `https://dsh-roam.dev/a2a/extensions/governance/v1`；不声明也不影响互通（`required: false`）。

## 5. 两个协议怎么分工（别混）

| | MCP | A2A |
|---|---|---|
| 方向 | Agent ↔ 工具/上下文（纵向） | Agent ↔ Agent（横向） |
| 我们用它做什么 | 接 DSH 的工具、资源、提示 | 把任务联邦给外部 Agent / 接收别人的任务 |
| 状态机 | 无 | 有（Task） |
| 我们已实现 | `packages/comm/src/transport-mcp.ts` | `packages/a2a`（映射 + Agent Card） |

## 6. 已落地代码

`packages/a2a/src/index.ts`：

- `toA2ATask()` / `fromA2ATask()`：7 状态双向映射，PAUSED 靠扩展元数据无损往返；
- `buildAgentCard()`：协议版本、能力、技能、三种鉴权方案、治理扩展；
- `checkA2AVersion()`：缺头放行、同主版本放行、跨主版本拒；
- `A2A_TERMINAL_STATES`：四个终态，用于拒绝后续消息。

10 项测试覆盖：七状态往返、PAUSED 语义、REJECTED/AUTH_REQUIRED 归一、messageId 去重、
终态集合、版本头、Agent Card 三种鉴权、租户上下文隔离。

## 6.1 端点已落地（2026-12-27）

| 端点 | 行为 | 测试 |
|---|---|---|
| `GET /.well-known/agent-card.json` | 200，protocolVersion 1.0，技能 + oauth2 | `apps/roam-api/test/a2a-http.test.ts` |
| `POST /a2a` `SendMessage` | 建任务（SUBMITTED）或给已有任务追加消息（版本 +1，messageId 去重） | 同上 |
| `POST /a2a` `GetTask` | 返回映射后的状态；跨租户/不存在统一 -32001 | 同上 |
| `POST /a2a` `CancelTask` | QUEUED→CANCELED；终态再取消 -32002 | 同上 |
| `POST /a2a` `ListTasks` | 按租户隔离，支持 contextId 过滤（别人的 contextId → -32602） | 同上 |
| `POST /a2a` `SendStreamingMessage` | **已支持**：`text/event-stream`，每条事件一个 JSON-RPC 响应；终态 `final=true`，超时 `final=false, reason=timeout` | `packages/a2a/test/streaming.test.ts`、`apps/roam-api/test/a2a-stream.test.ts` |

任务落库在 `a2a-task` 集合，状态转换由 `MACHINES.RootTask` + `apply()` 裁决，非法转换不写库。

## 7. 风险与未决

| 编号 | 问题 | 影响 |
|---|---|---|
| Q-14 | `A2A-Version` 主版本升级策略（我们目前只接 1.x） | 联邦兼容 |
| ~~Q-15~~ | ~~`contextId` 是否承载租户~~ **已定：走映射表，`ctx_<32hex>`，不含租户明文、不可猜** | 已实现 `packages/a2a/src/context-map.ts` |
| Q-16 | Artifact 落地到我们的 Media 还是 SideEffect | 需与媒体治理对齐 |
| Q-17 | 外部 Agent 的 A2A 任务要不要进审批流（默认进） | 合规口径 |
| Q-18 | Push Notification 回调地址校验（防 SSRF） | 安全评审 |

## 8. 结论

- **能实现**：任务层（状态、流式、发现、派发）可以整套用 A2A 表达，且 `INPUT_REQUIRED` 与我们的
  `WAITING` 是同一个东西 —— 这说明我们当初的状态划分是对的。
- **不能替代**：A2A 是"Agent 之间怎么对话"的协议，不是"多租户怎么治理"的协议。
  Roam 的价值在后者，A2A 反而帮我们把前者的实现成本降到接近零。
- **建议**：v1.2 增加 A2A 服务端（3 个端点 + Agent Card），作为对外联邦能力；
  内部仍走控制面 + MCP，不因为接了 A2A 而放宽审批与隔离。

## 9. contextId 映射表（Q-15 定案）

A2A 的 `contextId` 是"对话上下文"的不透明标识，Roam 的真实维度是 `(租户, 范围, 对象)`。
直接拼 `tenant:<id>` 有两个问题：租户名外泄、且可被枚举。所以做成映射表：

```
(tenantId, scope, scopeId)  ──toContextId──▶  ctx_<32 hex>
ctx_<32 hex>  ──fromContextId──▶  { tenantId, scope, scopeId, createdAt }
```

规则与判据（`packages/a2a/test/context-map.test.ts`，9 项）：

| 规则 | 判据 |
|---|---|
| 同一组合反复转换 → 同一个 id | 幂等测试 |
| 不同租户/范围/对象 → 不同 id | 独立性测试 |
| 未知 id 一律报错，不按前缀猜 | `UnknownContextError` |
| 跨租户使用他人 id → 专用错误码 | `CONTEXT_TENANT_MISMATCH`，不泄露"存在与否" |
| id 不含租户明文、随机不可枚举 | 正则 `^ctx_[0-9a-f]{32}$` + 两次实例不同 |
| 存储可替换（内存 → PostgreSQL） | `ContextStore` 接口 + 自定义 store 测试 |

数据表（待迁 PostgreSQL）：

```sql
CREATE TABLE roam_a2a_context (
  context_id  text PRIMARY KEY,
  tenant_id   text NOT NULL,
  scope       text NOT NULL CHECK (scope IN ('task','session','workspace')),
  scope_id    text NOT NULL,
  created_at  timestamptz NOT NULL,
  UNIQUE (tenant_id, scope, scope_id)
);
```

## 10. 客户端与插件工具（2026-12-27 补）

`packages/a2a/src/client.ts`：`A2AClient`（fetch-only）

| 方法 | 说明 |
|---|---|
| `agentCard()` | 读对端 `/.well-known/agent-card.json` |
| `sendMessage({text, taskId?, contextId?, messageId?})` | 不带 taskId 即新建，带则追加 |
| `getTask(id)` / `cancelTask(id)` / `listTasks()` | 查询与取消 |

错误统一 `A2AError`（带 JSON-RPC code）：-32001 任务不存在、-32002 终态不可取消、
-32000 网络/非 JSON；`isTerminal()` 用于轮询退出。

插件侧：`roam_a2a_delegate` 工具让 DSH 会话直接把活派给外部 A2A Agent，
返回 `peerTaskId` 与状态；同一条链路在宿主加载测试里用假对端跑通。

### 流式语义（SendStreamingMessage）

- 入口：`POST /a2a`，`method: "SendStreamingMessage"`，响应 `Content-Type: text/event-stream`
- 每条事件：`event: task` + `data: {jsonrpc,id,result:{task,final}}`
- 先推当前快照（`final=false`），之后每次状态变化推一条
- 到终态（COMPLETED / FAILED / CANCELED / REJECTED）推 `final=true` 并结束
- 超时（默认 30s，`ROAM_A2A_STREAM_TIMEOUT_MS` 可调）推 `final=false, reason:"timeout"` 并结束，
  **不把超时伪装成完成**；订阅方继续 `GetTask` 轮询即可
- 任务不存在：推 `event: error` + `-32001`，不静默断开
- 非流式入口收到 `SendStreamingMessage`：返回 `-32004` 并提示走 SSE 通道
