# A2A：要不要 AgentGateway，要不要注册 Agent Card

结论先行：

- **Agent Card：要，而且必须真的存在** —— 它是 A2A 的发现入口，对端靠它拿端点、协议版本、技能、鉴权方式。
- **注册（把卡片登记到目录）：不必须**，取决于"对方怎么找到你"。静态配置 URL 就不需要目录；动态多 Agent 才需要。
- **AgentGateway：A2A 规范不要求**，是部署选择。当前单机单租户内网直连时，控制面自己就扮演了 gateway。

## 1. Agent Card：现在有，但之前是"假"的

现状（`http://172.28.14.18:7788/.well-known/agent-card.json`）：

```json
{
  "protocolVersion": "1.0",
  "name": "DSH Roam",
  "url": "http://172.28.14.18:7788/a2a",
  "version": "0.1.29",
  "capabilities": { "streaming": true, "pushNotifications": true, "extendedAgentCard": true },
  "skills": [ { "id": "task.receive" }, { "id": "task.query" }, { "id": "task.cancel" } ],
  "securitySchemes": { "bearer": { "type": "http", "scheme": "bearer" } }
}
```

**踩过的坑**：0.1.28 之前卡片写的是 `oauth2`，还给了
`/a2a/oauth/authorize`、`/a2a/oauth/token` 两个地址——实测**两个都是 404**。
按规范跟着卡片走的对端会先去取令牌，然后卡死；而真正能用的静态令牌（`ROAM_TOKENS`）反而没写在卡片里。

0.1.29 修成：默认声明 `http bearer`（与 `ROAM_TOKENS` 一致），只有真的配了授权服务器
（`authorizationServer`）才写 oauth2，并加了一条测试：**卡片里声明的每个 URL 都必须真存活，不许声明 404 的地址**。

验过的 A2A 互操作（v1 方法用 PascalCase）：

```
POST /a2a  {"method":"SendMessage", ...}
→ 200 {"result":{"id":"task_708EE5B99827021C4877","status":{"state":"TASK_STATE_SUBMITTED"}}}
```

所以 `message/send` 这种 v0.2 写法会返回 `-32601 未知方法`，是对的——**先看卡片的 protocolVersion 再选方法名**。

## 2. 要不要"注册"卡片

分两种含义：

| 含义 | 现在 | 需不需要 |
|---|---|---|
| 提供卡片（serve `/.well-known/agent-card.json`） | 已有 | **必须**，A2A 的发现靠它 |
| 把卡片登记进目录（谁有哪些 Agent） | 没有 | 单对端不需要；多 Agent 互相找才需要 |

我们现在是**静态配置**：本机装插件后写 `ROAM_API_URL`（或账本目录 `remote.json`），
对端地址是人工给的。两个 Agent 之间不需要"注册"，因为彼此都知道 URL。

什么时候才需要注册表：

- Agent 数量 ≥ 3，且会增删；
- 需要按能力找 Agent（"谁能接审批类任务"）；
- 需要健康检查/版本淘汰（旧版本自动不再被选中）。

`packages/comm/src/registry-server.ts` 已经有签名发布/查询的雏形（`x-roam-signature`），
可以在这个基础上做，不必上 Consul/Etcd。

## 3. 要不要 AgentGateway

A2A 是点对点协议：调 `POST {agent.url}`。**规范里没有 gateway 这个角色。**
是否需要，看四个条件，命中任意两个就该加：

| 条件 | 现在的状态 | 加了 gateway 解决什么 |
|---|---|---|
| 要暴露到公网 | 现在是内网 IP | TLS 终止、只开一个入口、隐藏内网拓扑 |
| 多个 Agent 多租户 | 只有 1 个 Agent、1 个租户 | 按 card/tenant 路由到不同后端 |
| 外部用 OAuth，内部用静态令牌 | 全是静态令牌 | 令牌翻译、按 scope 收敛权限 |
| 需要统一配额/限流/审计 | 只有应用层日志 | 入口处限流、全量审计、熔断 |

**现在不加的理由**：单个控制面已经在做这些事——`ROAM_TOKENS` 做鉴权、`x-scopes` 判权、
租户隔离在领域层、`/healthz` 做就绪、92 条路由自己管。再加一层只会多一个故障点。

**什么时候必须加**：对方要从公网访问、或者接第三个 Agent 时。那时 gateway 的职责是：
终止 TLS → 校验令牌 → 按 `/.well-known/agent-card.json` 里的 `url` 路由 → 转发 `POST /a2a` →
统一记审计。**注意**：加了 gateway 之后，卡片里的 `url` 必须是公网地址（`ROAM_PUBLIC_BASE_URL`），
否则对端会绕过 gateway 直连内网。

## 4. 落地清单（按优先级）

1. ✅ 卡片说真话（0.1.29）。
2. ⬜ 卡片里的 `skills` 目前只有 3 个粗粒度 ID，没有描述输入/输出与鉴权要求，对端难以自动选择。
3. ⬜ 没有 `/.well-known/agent-card.json` 的签名或版本校验，无法防篡改。
4. ⬜ 没有目录/注册表；多 Agent 时需要。
5. ⬜ 没有 gateway；出公网或接入第三个 Agent 时需要。
