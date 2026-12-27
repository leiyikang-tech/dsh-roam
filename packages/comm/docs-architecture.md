# 通讯层架构（开源形态）

> 定位一句话：**这是一层通讯平面，不含任何业务。** Roam、其他 Agent 产品、
> 第三方工具都可以依赖它；它不认识"任务""审批""工作区"这些词。
> 目标：尽可能支持标准协议，用适配器扩展，不改核心架构。

## 1. 为什么独立成层

现在的实现把通讯散在三处：`apps/roam-api/src/ws.ts`（终端流）、`packages/transport-peer`
（MCP 客户端）、`packages/discovery`（发布/发现）。这有三个问题：

1. 想换传输（MCP → QUIC/WS/gRPC）要动业务仓库；
2. 外部项目想复用通讯能力，得连业务一起拷；
3. 沙箱隔离无从下手——它横跨"谁能连进来"和"连进来能干什么"。

所以拆成独立包 `@dsh-roam/comm`，开源为独立仓库，业务仓库只依赖它。

## 2. 分层（四平面 + 一条红线）

```
┌──────────────────────────────────────────────────────┐
│ 业务层（不在本仓库）：Roam / 其他 Agent 产品           │
└───────────────────────┬──────────────────────────────┘
                        │ 只依赖接口，不依赖实现
┌───────────────────────▼──────────────────────────────┐
│ 通讯层 @dsh-roam/comm                                 │
│                                                      │
│  Identity   谁能证明自己是谁（mTLS / OIDC / DPoP / 指纹固定）│
│  Transport  消息怎么走（MCP-HTTP / WS / QUIC / stdio / 自定义）│
│  Discovery  怎么被找到（DNS-SD / mDNS / 注册表 / 静态 / K8s）│
│  Relay      怎么穿透 NAT（反向隧道 / mesh VPN / 中继） │
│  Guard      连进来之后能干什么（策略评估点，**不执行**） │
└───────────────────────┬──────────────────────────────┘
                        │ 只下发"凭证引用 + 能力声明"
┌───────────────────────▼──────────────────────────────┐
│ 执行层（Host 自己的沙箱）：容器 / microVM / 受限进程    │
└──────────────────────────────────────────────────────┘
```

**红线：通讯层永不执行任何被调用方的代码。** 它只做三件事——认证、转发、裁决。
执行永远发生在 Host 的沙箱里，凭什么执行由 Guard 裁决、由执行层落实。

这条线如果不划，沙箱隔离就是空话：一个会"顺手执行一下"的通讯层，迟早把宿主机交出去。

## 3. 五个扩展点（SPI）

| 扩展点 | 接口 | 内置实现 | 社区可实现 |
|---|---|---|---|
| Identity | `verify(peer, proof) → PeerIdentity` | 指纹固定（TOFU）、Bearer、mTLS | OIDC、DPoP、SPIFFE、did:web |
| Transport | `listen()/connect()/send()/onMessage()` | MCP streamable-HTTP、WS、stdio | QUIC、gRPC、NATS、Redis Streams |
| Discovery | `publish(doc)/resolve(query)` | DNS-SD 记录生成、静态（mcp.json）、注册表客户端 | mDNS、Consul、Nacos、K8s API、Eureka |
| Relay | `expose(service)/dial(serviceId)` | 无（默认直连） | 反向隧道、mesh VPN、Cloudflare Tunnel |
| Guard | `evaluate(call, peer, caps) → allow/deny/ask` | capability 白名单、租户隔离、路径约束 | OPA/Rego、Cedar、自研策略 |

注册方式：`comm.use(adapter)`，按 `kind` + `capabilities` 协商选择；业务只写
`comm.resolve({ capability: 'terminal.ws' })`，不关心底层是 WS 还是 QUIC。

## 4. 标准协议矩阵（尽量支持，且都不改核心）

| 层 | 协议/标准 | 状态 | 备注 |
|---|---|---|---|
| 消息 | **MCP streamable-HTTP** | 内置（已实测 dsh-peer） | 事实标准，优先 |
| 消息 | WebSocket（RFC 6455） | 内置（已有最小实现） | 终端流、流式事件 |
| 消息 | stdio JSON-RPC（MCP） | 内置 | 本地子进程 |
| 消息 | QUIC / HTTP3 | 适配器位 | 移动网络切换更稳，非必需 |
| 消息 | gRPC / Connect | 适配器位 | 企业已有 gRPC 网关时用 |
| 发现 | **DNS-SD（RFC 6763）+ SRV（RFC 2782）** | 内置（记录生成已实现） | 内网主路径 |
| 发现 | mDNS（RFC 6762） | 适配器位 | 平层网段兜底 |
| 发现 | 中心注册表（HTTP） | 内置客户端 | 互联网跨组织 |
| 发现 | Kubernetes / Consul / Nacos | 适配器位 | 容器与企业环境 |
| 发现 | SLP（RFC 2608）/ WS-Discovery / SSDP | 适配器位 | 仅兼容，不默认开 |
| 身份 | 指纹固定（TOFU）+ 证书 | 内置 | 首次连接 |
| 身份 | mTLS（X.509）/ OIDC / DPoP | 内置 + 适配器 | 企业强制 mTLS 时启用 |
| 身份 | SPIFFE/SPIRE、did:web | 适配器位 | 大型企业零信任 |
| 穿透 | 反向隧道（WSS 出站） | 适配器位 | 不要求公网 IP |
| 穿透 | WireGuard mesh | 适配器位 | Tailscale/NetBird/ZeroTier |
| 授权 | OAuth 2.1 + RFC 9728 元数据 | 内置 | 已发 `/.well-known/oauth-protected-resource` |
| 授权 | OPA / Cedar | 适配器位（Guard） | 企业策略复用 |

"尽量支持"的边界：**任何协议都只能作为适配器接入，不允许反向要求核心改结构**。
判断标准很简单——加一个协议只应该新增一个文件 + 一条注册，不改 `Guard`、不改 `Transport` 契约。

## 5. 沙箱隔离：通讯层提供什么、不提供什么

| 关注点 | 通讯层做 | 执行层做 |
|---|---|---|
| 谁能连 | Identity + 租户校验 | — |
| 连上能调什么 | Guard：能力白名单、路径与操作约束 | — |
| 能不能跑代码 | 只下发 **lease 引用 + 能力声明** | 在容器/microVM 里跑，永不在通讯进程里跑 |
| 网络隔离 | 告诉执行层"这个会话只允许出站到 relay" | netns / 防火墙落实 |
| 文件隔离 | 声明允许的工作区子路径 | 只读挂载 + 子目录 bind |
| 凭证 | 只传 `vault://` 引用，不传秘密 | 沙箱内短期换取 |
| 审计 | 每次跨边界调用记 `audit`（人、设备、能力、决定） | — |

隔离等级（`isolationLevel`，由 Guard 按对端风险给出）：

| 级别 | 含义 | 适用 |
|---|---|---|
| `L0 none` | 同进程共享（仅本机回环） | 开发 |
| `L1 process` | 独立进程 + 受限环境变量/工作目录 | 可信内网 |
| `L2 container` | 独立容器、只读根、无宿主 FS | 默认 |
| `L3 microvm` | gVisor / Firecracker / Windows AppContainer | 公网来源、移动端 |

原则：**公网入口默认 L3，内网默认 L2，L0/L1 必须显式开启并写审计。**

## 6. 开源结构

```
packages/comm/            @dsh-roam/comm（MIT）
  src/identity/           TOFU、Bearer、mTLS 校验
  src/transport/          mcp-http、ws、stdio
  src/discovery/          dns-sd、static、registry
  src/relay/              反向隧道客户端（可插拔）
  src/guard/              能力白名单 + 租户隔离 + 隔离等级判定
  src/policy/             策略接口（OPA/Cedar 适配器留给社区）
  test/                   协议一致性 + 隔离策略测试
```

约束（写进 CONTRIBUTING）：

- 零运行时依赖（Node 内建即可），与现有插件保持一致；
- 不 import 任何业务包，也不 import DSH 内部包——宿主能力通过注入传入；
- 每个适配器必须有契约测试，且不得让核心接口变宽；
- 安全默认值：拒绝优先、明文拒绝、跨租户拒绝。

## 7. 与现有代码的迁移

| 现在 | 迁移到 | 时机 |
|---|---|---|
| `packages/discovery` | `comm/src/discovery` | 下一次重构，接口不变 |
| `packages/transport-peer` | `comm/src/transport/mcp-http` | 同上 |
| `apps/roam-api/src/ws.ts` | `comm/src/transport/ws` | 同上 |
| `/.well-known/dsh-roam` | 保留在业务（发布文档含业务字段） | 不迁 |

## 8. 验收

| 编号 | 判据 |
|---|---|
| C-01 | 业务只依赖 `comm` 接口，换 Transport 不改业务代码 |
| C-02 | 新增一个协议 = 新增一个适配器文件 + 一条注册，核心零改动 |
| C-03 | 无凭证/跨租户/超能力的调用一律拒绝，且有审计记录 |
| C-04 | 公网来源的调用默认 `L3`，未声明隔离等级时拒绝执行 |
| C-05 | 通讯进程内不存在任何执行入口（代码审查 + 测试断言） |
