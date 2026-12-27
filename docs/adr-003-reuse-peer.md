# ADR-003：跨设备运输层复用 dsh-peer，不再自建

- 状态：已采纳（2026-12-27）
- 关联：`packages/transport-peer/`、`docs/market-scan.md`

## 背景

我们原本计划自己实现 Host↔控制面的传输（WS + HTTP + 心跳 + 租约），并已写了
`apps/roam-api/src/ws.ts`（RFC 6455 最小实现）。市场扫描发现 `dsh-peer` 0.5.5
（MIT，零依赖）已经做了同一层，而且更完整：

| 能力 | dsh-peer | 我们的 ws.ts |
|---|---|---|
| 传输 | 标准 MCP streamable-HTTP（`POST /mcp`） | 自研 WS 帧 |
| 鉴权 | Bearer token | Bearer（仅握手） |
| 会话 | `session` 槽位 + 回合历史 | 终端流 |
| 异步任务 | `peer_ask{mode:"async"}` + `peer_task` 轮询 | 无 |
| 幂等 | `idempotencyKey` | 无 |
| 制品校验 | `artifacts[{url,size,sha256}]` 执行前校验 | 无 |
| 能力预检 | `require{tools,sandbox,workdir,artifacts,async}` | 无 |
| 多机房间 | `room_say/sync/pending/ack`（投递回执、重投） | 无 |

继续自建的收益只有"完全可控"，代价是重复实现以上全部，且对端不通用。

## 决策

1. **跨设备运输层交给 dsh-peer**，我们做它的 MCP 客户端，不做服务端。
   实现见 `packages/transport-peer/src/index.ts`（`PeerClient` / `PeerDispatcher`）。
2. **Roam 保留的那一层**：任务状态机、审批/委托语义、审计、租户、契约门禁。
   dsh-peer 自己声明 `require` 是"能力检查，不是授权策略"——授权仍在 Roam。
3. **自我实现的 `ws.ts` 保留但降级**：只服务"远程终端流"这一个契约（API-RM-PTY），
   不再作为跨设备通道。

## 映射

| Roam 概念 | dsh-peer |
|---|---|
| 派发任务给某台设备 | `peer_ask{prompt, session:"roam-<taskId>", mode:"async", idempotencyKey:<taskId>}` |
| 等待完成 | `peer_task{taskId, waitMs}` |
| 设备能力 | `peer_status` → capabilities |
| 设备身份 | `X-Peer-Identity` 头 |
| 制品/产物回传 | `artifacts[{url,sha256,size}]` |
| 多机协作房间 | `room_*`（Roam 的 notification 契约可映射到此） |

## 后果

- **省掉**：自建 relay、心跳协议、重投、制品校验、MCP 兼容层。
- **新增依赖**：需要用户装 dsh-peer 并配置 token；这是"部署前置"，写进安装文档。
- **约束**：dsh-peer 是 trusted-LAN 明文 HTTP，不得暴露公网；Roam 的租户隔离
  必须在调用侧完成（我们已经在 `ApiRuntime` 里强制 tenant）。
- **测试**：`packages/transport-peer/test/peer.test.ts` 用假 MCP 服务器覆盖
  401、session 头、tools/call、异步轮询、错误透传、structuredContent 优先级（6 项）。

## 未采纳的替代

- 自建 WS/HTTP 传输：重复劳动，且对端要为我们写适配。
- 直接用 dsh-peer 的 12 个工具替代 Roam：它的世界里有"会话/回合/任务运行"，
  没有"任务状态机 / 审批 / 审计 / 租户"，这些正是 Roam 的差异点。
