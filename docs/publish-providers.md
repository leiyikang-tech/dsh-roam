# 互联网与局域网：谁能帮你"快速发布服务"

> 结论先给：**互联网别自建入口**，用现成的隧道/mesh 把内网服务挂出去；
> **局域网别自建发现**，一条 SRV 记录或 mDNS 就够。
> 本章只列**机制 + 提供方**，不写商务与价格；标〔待核验〕的需按你所在环境确认。

## 1. 互联网：五种现成机制

| 机制 | 你得到什么 | 谁提供 | 适用 |
|---|---|---|---|
| **反向隧道** | 一条公网 URL，内网服务主动外连 | Cloudflare Tunnel（cloudflared）、ngrok、Pinggy、localhost.run、Microsoft dev tunnels | 演示、评审、短期暴露；免公网 IP |
| **自建隧道** | 同上，但自己掌控中继 | frp、rathole、bore、chisel、zrok（OpenZiti） | 长期、内网可出站但不想依赖第三方 |
| **mesh VPN** | 每台设备一个稳定域名 + 内网互通 + 设备身份 | Tailscale（MagicDNS + Funnel）、NetBird、ZeroTier、Twingate、Nebula | **多设备长期接入**，最贴近 Roam 场景 |
| **云入口** | 固定域名 + TLS + WAF + 负载均衡 | AWS ALB/NLB + Route 53、Azure Front Door、GCP HTTPS LB、阿里云 CLB + 云解析 | 已有云资源的企业 |
| **托管注册表** | 服务目录与检索 | MCP 官方注册表（`registry.modelcontextprotocol.io`）〔API 细节待核验〕、npm registry、GitHub Container Registry | 想让别人"搜到"你的服务 |

### 推荐组合（按落地成本从低到高）

**A. 个人/小团队（今天就能用）**

```
DSH Host（内网）──cloudflared──▶ https://xxx.trycloudflare.com
                                   ├─ /.well-known/dsh-roam（发布文档）
                                   └─ /mcp（MCP 端点）
手机 DSH ──登录控制面──▶ 拿到该 URL ──▶ 直连
```

要准备的只有三样：一条出站连接、一个域名、一张证书（Cloudflare 自动签）。

**B. 多设备长期（最省心）**

Tailscale MagicDNS 给每台设备一个 `host.tailnet-name.ts.net`，配合 `tailscale cert`
拿证书，等于**免费得到一个私有 DNS + 设备身份 + 加密链路**。
Roam 的"设备清单"可以直接映射成 netmap，不必自己维护心跳。

**C. 企业对外**

云 LB 终结 TLS → 内网 Roam 控制面；域名下加 SRV/TXT 让外部可发现；注册表按需接入。

### 需要谁提供什么（清单）

| 能力 | 需要提供方 | 常见选择 |
|---|---|---|
| 公网入口 / 隧道 | 隧道服务或云 | Cloudflare、ngrok、frp、云 LB |
| DNS 解析 | 域名服务商 | Cloudflare DNS、Route 53、阿里云/华为云 DNS |
| 证书 | ACME CA | Let's Encrypt、ZeroSSL、企业 step-ca |
| 身份 | IdP | Entra ID、Keycloak、Auth0、Tailscale 身份 |
| 目录（可选） | 注册表 | 自建 / MCP 注册表 |

## 2. 局域网：三条现成路径

| 路径 | 机制 | 谁提供 | 前提 |
|---|---|---|---|
| **单播 DNS-SD** | `_roam._tcp` SRV + TXT | 企业 DNS（Windows DNS / BIND / CoreDNS / 阿里云 PrivateZone） | 有一条 A/AAAA 记录可指 |
| **mDNS** | `_roam._tcp.local` | Avahi（Linux）、Bonjour（macOS）、Windows 10+ 内建 | 同一广播域，不能跨 VLAN |
| **环境原生** | Service / EndpointSlice、Consul catalog、Nacos | Kubernetes、HashiCorp Consul、阿里 Nacos | 已经容器化/有注册中心 |

补充机制（默认不开，按需）：

- **WS-Discovery**：Windows 生态设备发现（打印机那套），OASIS 标准；
- **SSDP/UPnP**：家庭网关常见，攻击面大，默认关；
- **SLP**：老企业网（Novell/打印），仅兼容；
- **DHCP option 15/119**：给客户端下发域名与搜索域，让 `roam.lab.corp` 能被解析。

### 落地建议

1. **能改 DNS 就绝不靠广播**：一条 SRV 记录换来跨 VLAN、可审计、可缓存。
2. mDNS 只用于"没有 DNS 的实验网段"，且发现结果必须过校验（防投毒）。
3. 容器环境**不要**再叠一层自研注册中心，直接用 K8s/Consul。

## 3. 沙箱隔离在两种网络下的差异

| | 互联网 | 局域网 |
|---|---|---|
| 默认隔离等级 | **L3（microVM）** | L2（容器） |
| 网络出口 | 只允许到 relay，禁止横向 | 只允许到被声明的服务与端口 |
| 身份 | mTLS 或 OIDC + DPoP，指纹固定 | mTLS（企业 CA）或 Bearer |
| 发现结果可信度 | 注册表签名 + 域名证明 | DNS 可信、mDNS 不可信 |
| 审批 | 高风险操作必须人工确认 | 可配置免确认（仅 L1 内网） |

局域网"内网即可信"是历史上最大的误判。**发现只给地址，不给授权**这条在两种网络下都成立。

## 4. 一页决策表

| 你的情况 | 互联网 | 局域网 |
|---|---|---|
| 一个人，两台设备 | Cloudflare Tunnel 或 Tailscale | mDNS |
| 小团队，多设备 | Tailscale / NetBird | 企业 DNS 加 SRV |
| 企业内网 | 云 LB + 企业 DNS | K8s / Consul / Nacos |
| 对外提供服务 | 云 LB + 注册表 | — |
| 不能出公网 | — | 单播 DNS-SD（无外网依赖） |
