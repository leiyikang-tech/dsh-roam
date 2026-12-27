# 多机协同怎么验证

> 结论先说：**单节点已经开发完成；多机协同的正向性质已验证，但有两处共享缺口（幂等、输入仲裁）尚未落到数据库。**
> 这两处不是"可能的隐患"，是已经用测试证明会发生的行为，见文末。

## 1. "多机"在这个架构里指什么

```
  机器 A（DSH Host）          机器 B（DSH Host）        手机 / 平板（Web）
  plugins/dsh-roam  ──┐      plugins/dsh-roam ──┐            │
                      │                          │            │
                      └──────────┬───────────────┴────────────┘
                                 ▼
                    控制面 roam-api（无状态，可多副本）
                                 ▼
                          PostgreSQL（唯一共享状态）
```

协同的全部难度都在**最下面那一层**：控制面本身无状态，谁处理请求都一样；一旦有状态落在进程内存里，两台机器就会各算各的。

## 2. 自动化验证（现在就能跑）

```bash
npm run db:up && npm run db:migrate
$env:DATABASE_URL="postgres://roam:roam@127.0.0.1:55432/roam"   # PowerShell
node --experimental-strip-types --test apps/roam-api/test/multi-node.test.ts
```

这个测试起**两个节点**：各自一个 `PgDocumentStore`、各自一份内存态，只共享同一个 PostgreSQL——正是两台机器的真实形态。它不问"服务能不能起"，只问三条性质：

| 性质 | 断言 | 现状 |
|---|---|---|
| 任务跨节点可见并可治理 | A 用 A2A 建任务 → B 读得到同一状态 → B 能挂副作用 → A 看得到 | ✅ 通过 |
| 乐观锁跨节点有效 | B 改过之后，A 拿旧 `expectedVersion` 写会被拒 | ✅ 通过 |
| 数据真的在共享库 | 共享库里能查到两个节点写入的记录 | ✅ 通过 |
| 幂等键跨节点唯一 | 同一个 `Idempotency-Key` 在两个节点只执行一次 | ❌ **缺口** |
| 输入仲裁跨节点唯一 | 同一个 `inputId` 只被受理一次 | ❌ **缺口** |

## 3. 两处缺口的实测结果

### 缺口 1：幂等表在进程内存里

`apps/roam-api/src/runtime.ts` 里 `new InMemoryIdempotencyStore(clock)`——每个节点一份。
于是同一台手机重试到另一台机器，**副作用会执行两次**：

```
A: POST /workspace-templates  Idempotency-Key: shared-key → 201, ws_tpl_xxx
B: POST /workspace-templates  Idempotency-Key: shared-key → 201, ws_tpl_yyy   ← 又建了一条
```

这条直接违反治理语义：幂等的意义就是"重试不产生第二次效果"，跨节点重试恰恰是最常见的情况（手机切网络、请求超时重发到另一台）。

**修法（表已就绪，无需改 schema）**：`db/migrations/0002` 的 `idempotency_record` 主键就是
`(tenant_id, principal_id, operation_id, scope_key, idempotency_key)`，`request_digest` 有 `sha256:` 约束、`state` 有 `IN_FLIGHT/COMPLETED` 约束。
要做的是把 `IdempotencyStore` 接口改成异步（`begin/commit` 返回 Promise），加一个 `PgIdempotencyStore`：
用 `INSERT ... ON CONFLICT DO NOTHING` 抢占，抢不到再按 digest 判定"重放"还是"冲突"。

### 缺口 2：输入仲裁器在进程内存里

`new InputArbiter(clock)` 同理。同一 `inputId` 从两台机器提交，两边都受理：

```
A: POST /sessions/sess-x/input { inputId: in-shared } → 202 arbSeq=1
B: POST /sessions/sess-x/input { inputId: in-shared } → 202 arbSeq=1   ← 重复受理
```

**修法**：`0001_core.sql` 的 `input_arbitration` 表已就绪（主键含 `input_id`），
把 `submit()` 改成先落库抢位、再用数据库序列分配 `arb_seq`。

## 4. 两台真机怎么验（手动，可选）

自动化测试覆盖了"控制面多副本"，物理双机还要验网络与客户端两条：

1. **控制面只起一份**（或起两份放在同一负载均衡后面），两台的 `ROAM_PUBLIC_BASE_URL` 指向同一个地址。
2. **两台各装插件**：`install_local_workbench` 装同一个 tgz，`ROAM_CONTROL_PLANE_URL` 指向同一个控制面。
3. **设备注册**：两台各自 `POST /api/roam/v1/devices`，拿到的 `deviceId` 不同、`tenantId` 相同。
4. **看四件事**：
   - 在 A 建的任务，B 的面板 5 秒内出现（面板轮询 `/roam/tasks`）
   - A 上推进任务状态，B 立刻看到（`version` 递增）
   - A 发起的待审批操作，B 能批准；批准后 A 执行（一次有效，B 再点报 `LEASE_ALREADY_REDEEMED`）
   - B 断网 30 秒再恢复，SSE 会话流从 `Last-Event-Seq` 续上、不丢事件
5. **反向验证**：把控制面杀掉，两台的写操作应明确失败（503/超时），**不能假装成功**——这正是"控制面是唯一真相"的边界。

## 5. 为什么这两处缺口没在单节点测试里暴露

单节点只有一个进程，内存态就是全局态，`InMemoryIdempotencyStore` 和 `InputArbiter` 的行为与"共享库"完全一致。**只有把两个节点摆在一起、只共享数据库，缺口才显形**——这也是为什么多机验证必须单独做，不能靠"单机测试全绿"推断。

## 6. 现在能下的结论

- 控制面的**读写路径**已经多机安全：数据在库里、版本锁跨节点、A2A 任务跨节点可读可治理。
- 控制面的**一致性护栏**（幂等、输入仲裁、Outbox 投递）还是单节点语义，多副本部署时会失效。
- 这两处的表结构在设计阶段就已经落库，属于"实现没跟上设计"，不是设计缺陷。
