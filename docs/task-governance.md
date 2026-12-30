# 任务的归属、跨用户批准与上下级

这三个问题是同一件事的三面：**共享板上的任务到底归谁、谁能动、动之前要不要别人点头**。

## 1. 任务带用户信息

每条任务从建立那一刻起就带：

| 字段 | 含义 | 谁写 |
|---|---|---|
| `owner` | 任务归属人（principal） | 建任务时写入，之后不可改 |
| `createdBy` | 创建者，目前与 owner 相同 | 建任务时写入 |
| `tenantId` | 租户，**只从令牌派生** | 认证层 |
| `deviceId` / `createdDeviceId` | 在哪台设备上创建 | 请求头 `x-device-id` |
| `assignee` | 谁接手（认领后写入） | 认领时写入 |
| `claimedDeviceId` | 在哪台设备上接手 | 认领时写入 |
| `approval` | `none / pending / approved / rejected` | 审批流程写入 |
| `parentTaskId` | 上级任务 | 建任务时可选 |

## 2. 同一个人的多台设备

**规则：人 = principal，设备只是发生地。**

- 你在笔记本和台式机上用同一个令牌，`owner` 都是你，所以两台设备**互相能认领**，不触发审批。
- 板子上能看出这条任务是在哪台机器上被接手的（`claimedDeviceId`）。
- 反过来，不同 principal 即使在同一台机器上，也算两个人 —— 审批照样要走。

这就是"同一个用户带地址信息"的处理方式：地址/设备进属性，**不进身份**。
身份只认令牌里的 principal + tenant，请求头里的 `x-device-id` 只做记录，不能用来冒充别人。

## 3. 不同用户之间的任务：要批准

**要。** 默认规则是"别人的任务，未经批准不许接手"：

```
bob 认领 alice 的任务
  → 422 POLICY_DENIED
  → "任务属于 alice，跨用户认领需要先获得批准（当前 approval=none）"
  → details: { owner: 'alice', approval: 'none', required: 'approval=approved' }
```

交接流程（`POST /tasks/{taskId}/approval`）：

| decision | 谁能发 | 效果 |
|---|---|---|
| `request` | 任何非 owner | `approval=pending`，记 `requestedBy/requestedTo/requestedAt` |
| `approve` | **只有 owner** | `approval=approved`，记 `approvedBy/approvedAt`，此后他方可认领 |
| `reject` | **只有 owner** | `approval=rejected`，他方仍认领不了 |

补充两条硬约束：

- `claimNext`（"给我下一条活"）**不会**把别人未获批的任务摊派过来；只有 owner 自己或已获批的接手人能拿到。
- 任务一旦被某人认领（`assignee` 有值），第三人认领直接 409，不存在"抢"。

## 4. 上下级关系

**可以。** `parentTaskId` 在创建时指定，规则：

1. 上级必须存在且在**同一租户**里，否则 404。
2. 上级已经 `COMPLETED / CANCELLED / FAILED` 时，不能再往上挂子任务（409）。
3. 不允许成环，层级最多 8 层（创建时向上走父链校验）。
4. **子任务没结束，父任务不能完成**：

```
POST /tasks/{parent}/transition {to: COMPLETED}
  → 422 POLICY_DENIED
  → "还有 1 个子任务未结束，父任务不能完成"
  → details.openChildren: [{ taskId, state }]
```

5. 查询子任务：`GET /tasks?parentTaskId=<id>`（列表已支持 `parentTaskId / owner / approval / assignee` 过滤）。

## 5. 还没做的

- 删除任务的路由（现在只能改成 `CANCELLED`，或直接改库）。
- 审批的过期时间（申请挂太久怎么办）与通知（谁该来批）。
- 组织级角色（管理员代批、跨租户审计）。现在是"只有 owner 能批"，没有管理员例外。
- OpenAPI 规格里还没登记 `decideTaskApproval` 这个操作（实现已注册，门禁 PASS，但对外契约文档缺一条）。
