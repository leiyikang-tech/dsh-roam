# 身份与审批：谁在操作，什么情况下才需要第二个人

> 2026-12-29 修订。起因：用户问"当前环境有身份信息，为什么 Roam 请求不带身份？同一用户还需要审批吗？"
> 结论先说：**之前确实没带，而且服务端也不校验——身份是"声明"的，不是"验证"的。同一个人做自己的事不需要审批；四眼审批只用于高风险/跨人操作，而那条链路目前还没接。**

## 1. 环境里本来就有身份

| 来源 | 值（本机实测） |
|---|---|
| 系统账号 | `JA093188`（域 `JASOLAR`） |
| DSH profile | `desktop` |
| DSH 会话 | `session-2d4ee695-…` |
| 设备 | 主机名 `251541077029` |

## 2. 之前错在哪

```js
// 插件（旧）
'x-principal-id': 'dsh-roam-plugin',   // 这是插件名，不是人
'x-tenant-id': 'tenant-default',        // 环境里有租户来源，却被写死

// 控制面（旧）
authenticated: bearer.length > 0,       // 只检查"Bearer 非空"
tenantId:    req.headers['x-tenant-id'],     // 全采信请求头
principalId: req.headers['x-principal-id'],  // 全采信请求头
scopes:      req.headers['x-scopes'],        // scope 自己报
```

后果：任何人只要带一个非空 token，就能声称自己是任何 principal、任何 tenant、要任何 scope。
单机单人时看不出来；一旦有第二个人、第二台机器，这就是提权。

## 3. 现在怎么做

### 3.1 插件侧：身份来自运行环境

```
principal = ROAM_PRINCIPAL_ID || `dsh:<DSH_PROFILE>:<系统用户>`
tenant    = ROAM_TENANT       || 'tenant-default'
device    = ROAM_DEVICE_ID    || 主机名
```

三者随每次请求发出（`x-principal-id` / `x-tenant-id` / `x-device-id`），
并在 `roam_diagnostics` 里显式回显：

```
身份：dsh:desktop:JA093188 ｜ 租户 tenant-default ｜ 设备 251541077029
```

### 3.2 控制面侧：配了令牌表就以令牌为准

```bash
ROAM_TOKENS="roam-local=dsh:desktop:JA093188|tenant-default|task.read,task.write; \
             tok-bob=dsh:laptop:zhangsan|tenant-default|task.read"
```

- 未知 token → `401 UNAUTHENTICATED`（实测）
- principal / tenant / scopes **一律取自映射**，请求头里的同名值被忽略（实测：
  带 `x-principal-id: someone-else` + `x-tenant-id: tenant-hacked` 仍只看到
  自己租户的任务，越权 scope 无效）
- 字段分隔用 `|` 而不是 `:`，因为 principal 常带冒号（`dsh:desktop:JA093188`）

未配 `ROAM_TOKENS` 时保持旧的宽松行为（本地开发），但**对 LAN 开放时会打印醒目告警**。
这是"能用"与"可信"的分界线：单机自测可以不配，跨机必须配。

### 3.3 还没做的

- **令牌与人的真实绑定**：现在是静态令牌表，没有登录、没有过期、没有轮换。
- **A2A 面的身份**：A2A 请求仍按 `x-tenant-id` 落库，未走令牌表。
- 因此现在的身份是"可信内网内的身份"，不是"互联网级身份"。

## 4. 同一个人，还需要审批吗？

**不需要。** 审批引擎的语义是四眼原则，不是给自己加关卡：

| 场景 | 需要审批？ | 依据 |
|---|---|---|
| 同一个人在自己的设备上建任务、推进状态、查看进度 | 不需要 | 这些是自助操作，`allowRequester` 语义下发起人就是受益人 |
| 同一个人在两台自己的设备间接续任务 | 不需要 | 同一 principal、同一 tenant，只是换了设备号 |
| 需要两个人签字才能做的事（导出、删除、跨租户、付款类） | 需要 | `requiredApprovals ≥ 1` 且 `allowRequester=false`；同一人重复批只算一次 |
| 跨 principal / 跨 tenant 的操作 | 需要 | 授权边界不同，不能由发起方单方决定 |

换句话说：**审批不该拦住"我自己做自己的事"，只该拦住"我要决定别人的事/不可逆的敏感事"。**
如果现在给你弹审批，那说明规则写错了，不是流程严谨。

### 4.1 现状（重要）

`packages/approval` 是一个**纯函数库**（四眼、N-of-M、职责校验、摘要绑定、时效升级、防重放、一票否决），
它**没有接进任务生命周期**：

- `roam_task_update` 的状态转换不走审批；
- 没有审批网关路由（`/approvals` 只在契约里占位）；
- 所以现在既不会"多此一举地审批"，也没有"该审的没审"的拦截——因为整条链路还没接。

要不要接、接在哪些转换上（例如 `CANCELLED` 由他人发起时、跨租户任务分派时），需要你定规则。

## 5. 实测记录（2026-12-29）

```
curl -H "authorization: Bearer token-does-not-exist" .../tasks      → 401
curl -H "authorization: Bearer roam-local"         .../tasks        → 200
curl -H "authorization: Bearer roam-local" \
     -H "x-principal-id: someone-else" \
     -H "x-tenant-id: tenant-hacked" \
     -H "x-scopes: security.write"                 .../tasks        → 200，但仍是自己的租户、自己的 scope
curl 不带 authorization                             .../tasks        → 401
```
