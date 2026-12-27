# 多机协同怎么验证

> 结论：**控制面的读写路径与一致性护栏都已多机安全**（幂等、输入仲裁落库），
> 并用两个真实进程验证过。剩下的只有 Outbox 投递未接入请求链路——它现在根本没跑，不是"跑错了"。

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

测试起**两个节点**：各自一个连接池、一个存储、一个幂等表、一个仲裁器，只共享同一个 PostgreSQL。它不问"服务能不能起"，只问四条性质：

| 性质 | 断言 | 现状 |
|---|---|---|
| 任务跨节点可见并可治理 | A 用 A2A 建任务 → B 读得到同一状态 → B 能挂副作用 → A 看得到 | ✅ |
| 乐观锁跨节点有效 | B 改过之后，A 拿旧 `expectedVersion` 写会被拒 | ✅ |
| 幂等跨节点唯一 | 同一 `Idempotency-Key`：A 创建、B 回放**同一条记录** | ✅ |
| 幂等跨节点冲突 | 同 key 不同内容 → 409 `IDEMPOTENCY_CONFLICT`，不静默按首次内容执行 | ✅ |
| 输入仲裁跨节点唯一 | 同一 `inputId`：一个节点 202 受理，另一个 200 回放，**arbSeq 相同** | ✅ |
| 事件不重复 | 幂等回放不再追加 `outbox_event`，同一聚合只有一条事件 | ✅ |
| 事务原子性 | 事件写失败 → 请求失败，业务数据、幂等记录、事件三者一起回滚 | ✅ |

## 3. 双进程实测（真实 HTTP，不是 inject）

除了上面的进程内注入测试，还用两个真实 `node` 进程跑过一遍（`ROAM_STORE=pg`，端口 7791 / 7792，同一数据库）：

```
进程A POST /api/roam/v1/workspace-templates  Idempotency-Key: realkey-xxxx
  → tpl_be7a611758d846fda927
进程B POST /api/roam/v1/workspace-templates  Idempotency-Key: realkey-xxxx
  → tpl_be7a611758d846fda927          ← 同一条记录

进程A POST /api/roam/v1/sessions/sess-live/input  inputId: in-live-2
  → 202 arbSeq=1 DISPATCHING
进程B 同一 inputId
  → 200 arbSeq=1                      ← 回放，不重复入队
```

启动方式（多机部署时每台机器都这么起）：

```bash
$env:ROAM_STORE="pg"
$env:DATABASE_URL="postgres://roam:roam@127.0.0.1:55432/roam"
$env:PORT="7791"
node apps/roam-api/src/index.ts
```

`ROAM_STORE=pg` 时**三个依赖同时走库**（存储 / 幂等 / 仲裁）。代码里刻意不提供"只把存储换成 PG、幂等仍用内存"的组合——那种半吊子配置正是重复执行副作用的来源。

## 4. 实现上改了什么

| 位置 | 改动 |
|---|---|
| `packages/kernel/src/idempotency.ts` | 抽出 `IdempotencyStore` 接口，`begin` 改为异步；内存实现同步语义不变 |
| `packages/kernel/src/idempotency-pg.ts` | 新增 `PgIdempotencyStore`：`INSERT ... ON CONFLICT DO NOTHING` 抢占；过期行用 `WHERE expires_at <= now()` 抢占；失败 `abort` 删行以便重试 |
| `packages/kernel/src/arbitration.ts` | `submit` 改为异步，抽 `InputArbiterLike` |
| `packages/kernel/src/arbitration-pg.ts` | 新增 `PgInputArbiter`：`pg_advisory_xact_lock(hashtext(sessionId))` 串行分配 `arb_seq`，主键 + `(session_id, arb_seq)` 唯一约束兜底 |
| `packages/api-runtime/src/index.ts` | 依赖类型改为接口，`begin/commit/abort` 全部 `await` |
| `packages/domain/src/index.ts` | `submitSessionInput` 传入 `tenantId` 并 `await` 仲裁 |
| `apps/roam-api/src/pg-wiring.ts` | 新增：一次装配存储/幂等/仲裁/Outbox，外加探活 |
| `apps/roam-api/src/outbox-mapping.ts` | 新增：REST 写操作 → Outbox 事件（按路径首段定事件族，只带 operationId/status/id） |
| `packages/kernel/src/outbox.ts` | 抽出 `OutboxStore` 接口并改异步；名称即 `Outbox`（内存实现），接口是 `OutboxStore` |
| `packages/kernel/src/outbox-pg.ts` | 新增 `PgOutbox`：落 `outbox_event`，待投递走 `ix_outbox_pending` 部分索引；`claim()` 用 `FOR UPDATE SKIP LOCKED` 支持多副本抢占 |
| `packages/api-runtime/src/index.ts` | 写成功后按 mapper 追加事件；**幂等回放不追加**；**在事务内事件失败必须上抛**（否则 COMMIT 变 ROLLBACK），非事务模式下才吞并记录 |
| `packages/kernel/src/pg-context.ts` | 新增：`PgUnitOfWork` + `AsyncLocalStorage`，让四个 PG 实现共用一条事务连接 |
| `apps/roam-api/src/index.ts` | `ROAM_STORE=pg` 时启用 PostgreSQL 模式 |

## 5. 还剩什么（如实列出）

1. **投递侧还没起进程**：`PgOutbox.claim()` 已带租约（`SKIP LOCKED` + `lease_owner/lease_expires_at`，迁移 0005），
   但还没有常驻 dispatcher 去调它——现在只是"写事件"，没有"发事件"。
2. **两台物理真机**：上面验的是"两个进程、一个库"。真机还要多验两条**网络与客户端**相关的：
   面板在另一台机器上 5 秒内刷新、断网后 SSE 从 `Last-Event-Seq` 续传。这两条需要两台机器同时在线，我这边只能给出步骤，给不出结论。
3. **跨节点 SSE 语义**：会话流读取的是共享库里的投影，理论上可跨节点续传，但没有用两个进程实测过断线重连。

## 5.1 这一轮抓出来的三个真问题（都已修）

多机验证的价值不在"证明能跑"，而在"逼出单机看不见的错"。这三个都不靠读代码发现，靠两个节点摆在一起跑出来的：

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 1 | 事务没生效，连接状态出现 `idle in transaction` | 在**连接池**上执行 `BEGIN`：池会给每条语句换连接，锁和写入分属两个事务 | `PgUnitOfWork` 借一条连接 + ALS 上下文，四个 PG 实现统一走 `currentPg()` |
| 2 | 接口返回 200，但库里没有数据（**最危险的一类**） | 事务内事件写入违反唯一约束 → 错误被吞 → 事务已 aborted → `COMMIT` 实际是 `ROLLBACK` | 事务内事件失败必须上抛（`if (this.deps.unitOfWork) throw error`） |
| 3 | 第二个租户写同 id 同版本事件失败 | `UNIQUE (aggregate_id, aggregate_version)` 少了租户维度，聚合 id 只在租户内唯一 | 迁移 `0004_outbox_tenant_scope.sql` 改成 `UNIQUE (tenant_id, aggregate_id, aggregate_version)` |
| 4 | 两个消费者先后抢到同一批事件 | 只有 `SKIP LOCKED`，它只防"同时"，不防"前后脚" | 迁移 `0005_outbox_lease.sql` 加租约（`lease_owner`/`lease_expires_at`），到期才允许接手 |

第 2 条的教训值得单独记：**在事务里 catch 异常等于把事务变成只读**。
第 4 条说明 `SKIP LOCKED` 常被当成"多副本去重"的银弹，它其实只保证同一瞬间的互斥。

这些都有测试守着（`db/test/transactions.test.ts` 8 项 + `db/test/integration.test.ts` 11 项）：

| 测试 | 防的是什么 |
|---|---|
| 同一事务里所有语句走同一条连接（比 `pg_backend_pid()`） | 事务静默失效 |
| 回滚后什么都不留 / 嵌套复用外层事务 | 内层提前提交导致回滚不彻底 |
| 一批请求跑完后没有 `idle in transaction` | 连接与锁泄漏（单测永远发现不了） |
| 两个消费者拿互不重叠的事件 + 租约期内不重复领取 | 事件重复投递 |
| 租约过期后可被接手 | 消费者崩溃导致事件永久卡住 |
| 同 Session 并发提交 arbSeq 为 1..5 不重不漏 | 乱序 / 串行化失效 |
| 同一幂等 key 并发只有一个 proceed | 重复执行副作用 |

## 6. 两台真机怎么验（手动）

1. 控制面起一份（或多份挂同一负载均衡），两台的 `ROAM_PUBLIC_BASE_URL` 指向同一地址。
2. 两台各装同一个插件 tgz，`ROAM_CONTROL_PLANE_URL` 指向同一控制面。
3. 两台各自 `POST /api/roam/v1/devices` 注册设备（`deviceId` 不同、`tenantId` 相同）。
4. 看四件事：
   - A 建的任务，B 的面板 5 秒内出现
   - A 推进任务状态，B 立刻看到 `version` 递增
   - A 发起的待审批，B 能批准；批准后 A 执行一次有效，B 再点报 `LEASE_ALREADY_REDEEMED`
   - B 断网 30 秒再恢复，SSE 从 `Last-Event-Seq` 续上、不丢事件
5. **反向验证**：把控制面杀掉，两台的写操作应明确失败（503/超时），**不能假装成功**。

## 7. 为什么单机测试曾经发现不了

单节点只有一个进程，内存态就是全局态，`InMemoryIdempotencyStore` 和 `InputArbiter` 的行为与"共享库"完全一致。
**只有把两个节点摆在一起、只共享数据库，缺口才显形**——这也是为什么多机验证必须单独做，不能靠"单机测试全绿"推断。

2026-12-27 之前，这两条缺口测试断言的是**旧行为**（两节点各执行一次）；落库之后改成正向断言，退化即变红。
