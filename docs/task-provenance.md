# 任务来源（provenance）与"不误删别人的东西"

**结论先说**：以前"哪些是测试数据"只能按标题猜——标题谁都能起，所以迟早会删错。
现在每个任务落库时都记**来源**，删除只认来源：没来源的不删，不是自己造的不删，删错了还能捞回来。

## 一、来源是什么

任务写库时固定记三个字段：

| 字段 | 谁写的 | 例子 |
|---|---|---|
| `source` | 请求头 `x-channel`（缺省 `api`） | `dsh` / `web` / `a2a` / `api` / `probe` / `e2e` / `selftest` / `ui-acceptance` |
| `createdBy` | 认证身份 | `dsh:desktop:JA093188` |
| `createdDeviceId` | 请求头 `x-device-id` | `JA093188`、`web-3f2a91cc` |

各渠道的取值：

| 谁 | source |
|---|---|
| DSH 会话（插件工具） | `dsh`（可用 `ROAM_CHANNEL` 覆盖，探针用 `probe`） |
| 看板网页 | `web` |
| A2A 对端 | `a2a` |
| 脚本 / curl / 自动化 | `api`（显式带 `x-channel` 才变） |
| 端到端与自检 | `e2e` / `selftest` |
| 浏览器验收 | `ui-acceptance` |

## 二、删除只认来源（五条硬规则）

规则在 `apps/roam-api/src/purge-plan.ts`，13 条用例钉着：

1. **没有 `source` → 永远不删**（来路不明）
2. **`source` 不在白名单 → 不删**。默认白名单只有 `probe / e2e / selftest / ui-acceptance / test`；`dsh / web / a2a / api` 故意不在里面
3. 只删终态（COMPLETED / CANCELLED / FAILED）；要清"待办"必须显式 `--state QUEUED`
4. 有子任务要保留时，父任务不删（不留孤儿）
5. `--protect` 点名保护最高优先级；`--created-by` 可进一步收窄到"只删我自己建的"

## 三、删了还能捞回来

删除是**软删除**：任务连同讨论一起挪进 `task_trash`，留全量数据与删除原因。

```powershell
# 演练（默认，不动数据）
npm run purge:test-data -- --tenant tenant-default

# 真删（进回收站）
npm run purge:test-data -- --tenant tenant-default --apply --receipt dist/purge-receipt.json

# 后悔了：从回收站恢复
npm run purge:test-data -- --tenant tenant-default --restore --since 2026-12-30T00:00:00Z
```

审计事件永不删除：谁什么时候建过、推进过，删任务之后仍可查。

## 四、为什么这样才叫"不误删"

- 标题可以随便起，来源不能：来源是服务端从身份与渠道**盖章**的，客户端伪造不了（`x-channel` 也只影响自己的数据）
- 别人的任务带的是别人的 `createdBy` / 来源渠道，不在白名单里，规则层面就删不到
- 万一规则写错，还有回收站兜底，不是不可逆

## 五、已知边界（如实写）

1. **历史任务没有来源**：0.1.44 之前建的任务 `source` 为空，按规则**永远不删**。要清理它们只能人工指定 `--protect`/手工处理——这是有意的保守选择
2. `x-channel` 由调用方声明，恶意客户端可以自称 `probe`。真要防这个，得让服务端按令牌映射渠道，属于后续工作
3. 回收站目前没有自动清理策略，`task_trash` 会一直增长（可接受，它不是热路径）
