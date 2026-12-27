# 服务发布与发现设计（互联网 / 企业内网）

> 结论先行：**设计说明书 V1.0 里没有这一章**。全篇 5 处"发现"命中都是业务对象发现
> （TH-09 资源发现、PL-02 App 发现），不是网络层的"服务怎么被发布出去、别人怎么找到它"。
> 社区同类插件也没解决：`dsh-peer` 靠**手填 endpoint + token**，`dsh-market` 靠**中心目录**。
> 本章补齐这块，分互联网与企业内网两种形态，并把可用的标准协议列清楚。

## 1. 术语与边界

| 词 | 本文含义 | 不是什么 |
|---|---|---|
| **发布** | 让一个 Roam 服务/Host 可被寻址，并声明它能做什么（能力、版本、鉴权方式） | 不是"部署上线"，容器与进程不在本章 |
| **发现** | 从"我知道有个东西"走到"我拿到可用地址与凭证" | 不是"服务选路/负载均衡"（那是网关的事） |
| **注册表** | 集中记录"谁在哪、能力是什么、活得怎么样"的服务 | 不是配置中心（不存业务配置） |

一次完整的发现要给出四件事，缺一不可：

1. **地址**（endpoint）
2. **身份**（服务是谁、证书指纹/签名）
3. **鉴权**（怎么拿到 token，走哪个授权服务器）
4. **能力**（版本、支持的操作集、限制）

## 2. 四象限：先分清在哪发现

| | 人找服务 | 服务找服务 |
|---|---|---|
| **互联网** | 手机扫码/深链进入自己的 Host | 控制面按账号返回"我的设备清单" |
| **企业内网** | 输入内网域名（DNS-SD 单播） | mDNS/DNS-SD、K8s/Consul、`mcp.json` 自动生成 |

设计原则：**公网不做广播发现**（不可行也不安全）；内网优先**单播 DNS-SD**，
mDNS 只在"没有 DNS 的平层网段"兜底。

## 3. 互联网发布与发现

### 3.1 发布物（三份文档 + 一个端点）

| 路径 | 内容 | 标准依据 |
|---|---|---|
| `/.well-known/dsh-roam` | 本服务的发布文档：版本、endpoint、能力、租户、证书指纹 | 自定义（本章定义，见 §3.2） |
| `/.well-known/oauth-protected-resource` | 授权服务器地址与支持的 scope | **RFC 9728**（已核验：默认路径即此） |
| `/.well-known/agent-card.json` | 需要与 A2A 生态互通时的 Agent Card | **A2A 规范**（已核验：路径为 `{domain}/.well-known/agent-card.json`） |
| `POST /mcp` | MCP streamable-HTTP 端点 | MCP 规范（与 `dsh-peer` 一致） |

### 3.2 `/.well-known/dsh-roam` 文档结构

```json
{
  "schema": "dsh-roam.publish/1",
  "serviceId": "roam_7f3c…",
  "displayName": "研发一部的 Roam 控制面",
  "version": "0.5.1",
  "api": { "spec": "1.1.0", "baseUrl": "https://roam.example.com/api/roam/v1", "operations": 95 },
  "auth": {
    "type": "oauth2",
    "protectedResourceMetadata": "/.well-known/oauth-protected-resource",
    "scopes": ["workspace.read", "task.write", "session.read"]
  },
  "capabilities": ["sessions.events", "tasks.dispatch", "media.upload", "terminal.ws"],
  "transport": [{ "kind": "https" }, { "kind": "mcp", "endpoint": "/mcp" }],
  "tenant": { "mode": "multi", "hint": "x-tenant-id" },
  "identity": { "kind": "x509", "fingerprint256": "SHA256:…" },
  "updatedAt": "2026-12-27T01:00:00Z",
  "ttlSeconds": 300
}
```

规则：
- **只放公开信息**，不放内网地址、不放任何密钥；
- `ttlSeconds` 给缓存与注册表过期用；
- `identity.fingerprint256` 用于首次连接的**指纹固定**（TOFU），后续变更必须显式确认。

### 3.3 三条发现路径（按优先级）

**A. 账号内设备清单（主路径，覆盖 90% 场景）**

```
手机 DSH ──登录──▶ 控制面 ──▶ GET /devices（已有契约 API-SG-DEVICE）
                              └─▶ 返回每台 Host 的 {hostId, endpoint, lastSeen, caps}
手机 DSH ──▶ 直连 Host（HTTPS/mTLS）或经 Relay
```

优点：不需要公网 DNS、不需要端口映射、权限天然跟着账号走。
这也是 Pi Roam 一类产品的实际做法：**发现是"登录后的列表"，不是"网络上喊一声"**。

**B. 中心注册表（跨组织/公开服务）**

- 注册：`POST /registry/announce`（服务自报，签名 + TTL）
- 撤销：`DELETE /registry/services/{serviceId}`
- 查询：`GET /registry/services?capability=terminal.ws&q=…`
- 安全：注册必须**证明域名控制权**（DNS TXT 挑战或 ACME 账号），否则任何人都能冒充；
- 参考实现形态：MCP 官方注册表 `registry.modelcontextprotocol.io`（**API 细节〔待核验〕**）。

**C. DNS 记录（企业自有域名，公网也适用）**

```
_roam._tcp.example.com.        300 IN SRV 10 5 443 roam.example.com.
_roam._tcp.example.com.        300 IN TXT "v=roam1" "path=/api/roam/v1" "auth=oauth2"
roam.example.com.              300 IN TXT "roam-fp=SHA256:…"
```

依据 **RFC 6763**（DNS-SD，已核验）与 **RFC 2782**（SRV）。
一条 SRV 记录就能让企业把 Roam 服务"挂"在自己的域名体系里，不需要额外注册表。

**D. 扫码/深链（移动端首次配对）**

`dshroam://pair?endpoint=https%3A%2F%2F…&fp=SHA256%3A…&code=…`
二维码只承载"地址 + 指纹 + 一次性配对码"，**不承载长期凭证**。

### 3.4 连接模型：只出不进

| 模式 | 谁发起连接 | 适用 |
|---|---|---|
| 直连 | 客户端 → Host（443） | Host 有公网入口或同网段 |
| **反向隧道（推荐）** | Host → Relay（出站 WSS） | 家用/办公 NAT 后，无需端口映射 |
| 局域网直连 | 客户端 → Host（内网 IP） | 同网段，配合 §4 发现 |

**不要求用户开端口、不要求公网 IP**——这是能不能被人用起来的分水岭。

### 3.5 时序（A 路径）

```
手机            控制面                 Host
 │  登录+设备证明  │                     │
 │──────────────▶│                     │
 │               │◀──注册/心跳(出站)────│
 │  拉设备清单    │                     │
 │◀──────────────│                     │
 │  直连 / Relay 建立（mTLS + 指纹固定） │
 │────────────────────────────────────▶│
 │  95 项操作（Bearer + tenant 头）      │
```

## 4. 企业内网发布与发现

### 4.1 标准协议矩阵

| 协议 | 标准 | 传输 | 适用 | 我们的用法 |
|---|---|---|---|---|
| **DNS-SD（单播）** | RFC 6763 + RFC 2782 | DNS | 跨网段、有企业 DNS | **主路径**：一条 SRV + 若干 TXT |
| **mDNS** | RFC 6762 + RFC 6763 | UDP 5353 组播 | 无 DNS 的平层网段 | 兜底：`_roam._tcp.local` |
| SLP | RFC 2608 | UDP/TCP | 老企业网、打印服务生态 | 兼容层，非默认 |
| WS-Discovery | OASIS WS-Discovery 1.1 | SOAP/UDP | Windows 生态 | 不实现，记录为可选 |
| SSDP / UPnP | UPnP DA 2.0 | HTTP/UDP | 家庭网关 | 不实现（攻击面大） |
| Kubernetes | CoreDNS + Service/EndpointSlice | DNS | 容器化部署 | 直接复用，不加自研 |
| Consul / Nacos | 各自 HTTP+DNS 接口 | HTTP/DNS | 已有注册中心的国企/大厂 | **适配器**，作为 DiscoveryProvider 之一 |
| 静态配置 | `mcp.json` / `cordis.patch.yml` | 文件 | 单机、离线 | 自动生成（见 §4.4） |

### 4.2 服务类型与 TXT 字段（本章定义）

服务类型：`_roam._tcp`（明文内网）与 `_roam-tls._tcp`（mTLS）。

| TXT 键 | 必填 | 含义 |
|---|---|---|
| `v` | 是 | 协议版本，`roam1` |
| `path` | 是 | API 基路径，如 `/api/roam/v1` |
| `auth` | 是 | `oauth2` / `mtls` / `token` |
| `fp` | mTLS 时必填 | 证书 SHA-256 指纹 |
| `caps` | 否 | 逗号分隔能力，如 `terminal.ws,tasks.dispatch` |
| `tenant` | 否 | 租户提示头名 |
| `spec` | 否 | 契约版本，如 `1.1.0` |

### 4.3 内网安全底线

**内网不等于可信。** 三条硬规则：

1. 发现只提供**地址**，不提供授权；拿到地址仍要过 Bearer/mTLS。
2. mDNS/SSDP 广播内容视为**不可信输入**，解析前校验长度与字段白名单（防投毒）。
3. 默认要求 TLS：内网用企业 CA（step-ca / AD CS）签发，ACME 自动续期。

### 4.4 "发现即配置"：自动生成 MCP 配置

企业里 DSH 接 MCP 服务的实际动作是改 `mcp.json`。发现结果应直接产出这段配置：

```json
{
  "mcpServers": {
    "roam-lab": {
      "transport": "streamable-http",
      "url": "https://roam.lab.corp/mcp",
      "headers": { "Authorization": "Bearer ${ROAM_LAB_TOKEN}" }
    }
  }
}
```

这样"发现"落到用户手上不是一句"我找到了"，而是**一份能直接粘的配置**。

## 5. 统一抽象（代码落点）

```
DiscoveryProvider
  ├─ StaticProvider     // 读 mcp.json / 环境变量 / 命令行参数
  ├─ RegistryProvider   // 中心注册表（互联网 B 路径）
  └─ DnsSdProvider      // 单播 DNS-SD 查询 + mDNS 兜底（内网）
```

统一返回 `ServiceRecord`：

```ts
interface ServiceRecord {
  serviceId: string;
  endpoint: string;          // https://…
  caps: string[];
  auth: 'oauth2' | 'mtls' | 'token';
  fingerprint256?: string;
  spec?: string;
  source: 'static' | 'registry' | 'dnssd' | 'mdns';
  ttlSeconds: number;
}
```

冲突处理：同一 `serviceId` 来自多个来源时，**指纹一致才合并**，不一致以静态配置为准并告警。

## 6. 与 95 项契约的关系

本章**不改变冻结的 1.1.0 基线**。新增的三项操作作为 **v1.2 提案**：

| 提案操作 | 方法/路径 | 说明 |
|---|---|---|
| `getPublishDocument` | `GET /.well-known/dsh-roam` | 发布文档（公开，免鉴权） |
| `announceService` | `POST /registry/announce` | 向注册表自报（HMAC 签名 + TTL 夹取）**已实现** |
| `listRegistryServices` | `GET /registry/services` | 按能力/关键字查询，过期自动不可见 **已实现** |

走变更流程：先加 `contracts/openapi` 的 v1.2 草案 → 门禁计数更新 → 再实现。
**现在只实现 `/.well-known/dsh-roam`（免鉴权、无状态），不进 95 项统计。**

## 7. 验收标准

| 编号 | 判据 |
|---|---|
| D-01 | `GET /.well-known/dsh-roam` 返回 §3.2 结构，不含内网地址与密钥 |
| D-02 | 同一服务重复发布生成**相同** `serviceId`（幂等） |
| D-03 | DNS-SD 记录生成器输出 SRV/TXT，TXT 单条 ≤ 255 字节 |
| D-04 | 注册表：announce → list 可见；TTL 过期后不可见；无签名拒绝 |
| D-05 | 指纹变更时客户端拒绝自动连接（需人工确认） |
| D-06 | `StaticProvider` 能从 `mcp.json` 解析出 `ServiceRecord` |

## 8. 未决问题

| 编号 | 问题 | 阻塞 |
|---|---|---|
| Q-10 | 注册表是否自建，还是接入 MCP 官方注册表？ | 影响 D-04 的实现形态 |
| Q-11 | 反向隧道 Relay 自建还是复用企业现有（如 frp/Cloudflare Tunnel）？ | 影响部署成本 |
| Q-12 | 企业内网是否强制 mTLS，还是允许 Bearer + TLS？ | 影响接入门槛 |
| Q-13 | mDNS 兜底是否默认开启（有投毒面）？ | 安全评审 |

## 9. 标准依据（已核验）

| 标准 | 内容 | 核验方式 |
|---|---|---|
| RFC 6763 | DNS-Based Service Discovery | 取回 rfc-editor 原文，确认标题与 SRV/TXT 章节 |
| RFC 9728 | OAuth 2.0 Protected Resource Metadata | 取回原文，确认默认路径 `/.well-known/oauth-protected-resource` |
| RFC 6762 / RFC 2782 | mDNS / DNS SRV | 经典标准，本章引用的字段语义与之相符 |
| A2A | Agent Card | 取回规范页，确认 `https://{domain}/.well-known/agent-card.json` |
| MCP | streamable-HTTP 传输 | 与已装 `dsh-peer` 实现一致（`POST /mcp` + Bearer + `Mcp-Session-Id`） |
