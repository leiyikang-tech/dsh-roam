# 双机协同：完整机制

> 这份文档描述的是**已经实现并在本机（用 LAN 地址模拟对端）实测通过**的机制。
> 每条保证后面标了验收用例编号，用例见 `tools/two-machine-suite.mjs`，跑法见文末。

## 1. 拓扑与角色

```
┌─────────────────────── A 机（控制面）───────────────────────┐
│  roam-api (Fastify)          PostgreSQL                      │
│   ├─ A2A  /a2a               ├─ roam_document（任务/会话/映射）│
│   ├─ REST /api/roam/v1/tasks ├─ input_arbitration（输入仲裁） │
│   ├─ REST /api/roam/v1/...    ├─ idempotency_record（幂等）    │
│   ├─ SSE  .../stream          └─ outbox_event（事件）         │
│   └─ 名片 /.well-known/...                                    │
└──────────────────────────────────────────────────────────────┘
                    ▲                        ▲
         A2A / REST / SSE            A2A / REST / SSE
                    │                        │
        ┌───────────┴──────┐      ┌──────────┴─────────┐
        │ B 机 DSH（插件）  │      │ C 机 DSH（插件）    │  ← 同一种包，装几次都行
        │ 8 工具 + 面板     │      │ 8 工具 + 面板       │
        └──────────────────┘      └──────────────────┘
```

三条铁律：

1. **控制面无状态**：roam-api 可起多份，进程里不存业务状态；唯一共享状态是 PostgreSQL。
2. **只有 A 机需要库**：B/C 机只装插件，不装 PG、不装服务端。
3. **插件账本是本机文件 + 对端只读合并**：设了 `ROAM_API_URL` 时面板显示"共享板"
   （本地任务 + A 机任务按 taskId 合并），没设或对端不可达时降级成本地并明确标记。

## 2. 跨机写路径（B → A）

```
B 机 roam_a2a_delegate
  └─ POST http://A/a2a  {jsonrpc, method:"SendMessage", params:{message:{messageId, parts[]}}}
       ├─ 校验 messageId 必填
       ├─ 按 (tenant, messageId) 查 a2a_message 索引
       │    ├─ 命中 → 回放那条任务（重试不产生第二条）        [A2A-3]
       │    └─ 未命中 ↓
       ├─ 分配 taskId + contextId（客户端不传 contextId 时由服务端算）
       ├─ 落 roam_document(collection='task', state=QUEUED, version=1)
       └─ 写 a2a_message 索引 (messageId → taskId)
  └─ 返回 { id, status.state: TASK_STATE_SUBMITTED, metadata.dsh-roam:{state:QUEUED, version} }
```

读路径 `GetTask` 直接按 `(tenant, id)` 取文档，返回 `metadata.dsh-roam` 里带 Roam 原生状态与版本号。

**租户隔离**：所有读写都带 `x-tenant-id`，取别人租户的任务返回 A2A 错误（-32001 族），不泄露内容。[A2A-6]

## 3. 共享任务板（B 的面板看得到 A 的任务）

```
B 机面板 GET /roam/tasks
  ├─ 读本地账本（离线也能用）                                [FIX-1、shared-board 单测]
  ├─ ROAM_API_URL 已配置 → GET http://A/api/roam/v1/tasks?limit=N
  │    headers: authorization: Bearer <ROAM_API_TOKEN>
  │             x-tenant-id: <ROAM_TENANT>
  │             x-scopes: task.read        ← 少了这个会 403（不是 401）
  ├─ 按 taskId 合并（本地标 source=local，对端标 source=remote），按 updatedAt 倒序
  └─ 返回 board: { mode: 'shared' | 'local' | degraded, peer, tenantId, remoteCount, localCount }
```

- 对端不可达 → `mode: 'local'` + `degraded: true` + 原因，**面板不会被打空**。
- 板是只读的：任务的**创建**走 A2A（`roam_a2a_delegate`），**状态推进**目前仍只在本机账本，
  跨机状态同步未实现（见 §8）。[BOARD-1/2/3]

## 4. 状态机与取消

```
QUEUED ──start──▶ RUNNING ──wait──▶ WAITING ──resume──▶ RUNNING
   │                │                 │                  │
   └────────────────┴─────────────────┴──────complete────┴──▶ COMPLETED
                    └───────────────── cancel ──────────▶ CANCELED（终态）
```

- 终态（COMPLETED / CANCELED / FAILED）拒绝再收消息（`TaskNotCancelable`）。
- `CancelTask` 幂等：重复取消返回同一终态，不报错、不变版本。[A2A-4]

## 5. 三条并发保证（都在 A 机的库里落地）

| 保证 | 机制 | 用例 |
|---|---|---|
| **幂等** | 写操作必须带 `Idempotency-Key`（≥8 字符）。同 key + 同请求体 → 回放首次结果；同 key + 不同请求体 → `409 IDEMPOTENCY_CONFLICT` | REST-1、REST-2 |
| **输入仲裁** | `input_arbitration` 表 `(session_id, arb_seq)` 唯一；`pg_advisory_xact_lock(90751, hashtext(sessionId))` 串行化同会话提交，`arbSeq` 单调递增不重复 | REST-3 |
| **版本锁** | 文档乐观锁：`expectedVersion` 不匹配 → `409 STATE_CONFLICT`；Session 输入还可带 `expectedSessionVersion` | REST-4 |

同一条输入换内容必须 409，**不能**按首次内容静默执行——否则两台机器会各自算一次，任务板出现两条互相矛盾的进度。[REST-2]

## 6. 事件与流

- **A2A 流式**：`SendStreamingMessage` 返回 `text/event-stream`，事件逐条推送，收尾带 `final: true`；
  对端默认 30s 窗口。客户端可以随时断开，断开不影响任务落库。[A2A-5]
- **Session SSE**：`GET /api/roam/v1/sessions/{id}/stream`，需要 `Authorization: Bearer`，无凭证 401；
  `?once=1` 只回放最近 5 条后关闭（用于一次性拉取）。[REST-5]
- **Outbox**：业务写与事件在同一个事务里落库（`outbox_event`），派发器另有租约与重试；
  跨机 SSE 续传**未实现**（`Last-Event-Seq` 只在设计里）。

## 6.5 已知缺陷与修复记录（跨机联调实测）

| 日期 | 缺陷 | 触发条件 | 修复 |
|---|---|---|---|
| 2026-12-29 | `roam_a2a_delegate` 的失败分支返回 HTTP 面信封 `{ error: { code, message } }`，而工具声明的输出是扁平 `{ code, message }` | 任何委派失败（对端不可达 / 非 JSON / 对端返回 error） | 0.1.6 改为扁平；新增 `tool-output-schema.test.mjs`（8 个工具逐个制造失败并校验 schema，已验证修复前失败、修复后通过） |
| 2026-12-29 | 改版本号（`BOOTSTRAP_VERSION` 在 `boot/v1.js` 里）→ 引导层哈希变化 → 热内核 import 新模块实例 → 模块级状态为空 → 重新注册路由 → 宿主抛 `duplicate prefix route "/api/roam/v1/"`，HTTP 面判 failed | 每次发版（0.1.6 实测踩到） | 0.1.10：路由寄主移到 `globalThis.__dshRoamHttpHost`，按 `(kind, path)` 去重，包装 handler 运行期读全局表；`boot-reregister.test.mjs` 用两个模块实例 + 会抛错的假宿主复现（去掉修复即失败） |
| 2026-12-29 | 全局路由寄主 `globalThis.__dshRoamHttpHost` 由旧版本模块创建（只有 `{registered, routes}`，没有 `keys`），新模块 `??=` 复用后 `keys.has` 抛错 | 0.1.7 → 0.1.8 热升级 | 0.1.10：取到全局对象后做形状迁移（补 `keys`/`routes`），不再假设它一定是新的 |
| 2026-12-29 | boot 的 duplicate 分支调用了只存在于 impl 的 `recordDiagnostic`，抛 `recordDiagnostic is not defined`，HTTP 面判注册失败 | 宿主已存在同前缀路由（0.1.8 实测踩到） | 0.1.10：boot 改用 `console.warn`；`boot-reregister.test.mjs` 增加"宿主直接抛 duplicate"的用例（该用例正是先前缺的那条路径） |
| 2026-12-29 | 对端观察到 `/api/roam/v1/tasks` 返回 401、且 7788 上没有 `/roam/healthz` | 把控制面误当成插件 | 不是缺陷：7788 是控制面（REST 需 Bearer），`/roam/healthz` 是插件在 DSH 宿主端口上的路由，两者不是同一个进程 |

## 7. 失败模式与期望行为

| 情况 | 期望 | 用例 |
|---|---|---|
| A 机没起 / 端口不通 | 客户端在超时内失败并报错，不挂死 | A2A-7 |
| A 机只监听 127.0.0.1 | B 机得到 `ECONNREFUSED`（不是 401）——看到这个先查 `ROAM_BIND_HOST` | 文档 §9 |
| 名片里的 url 是 127.0.0.1 | 说明 `ROAM_PUBLIC_BASE_URL` 没设，对端拿到的是它自己 | PRE-3 |
| 网络抖动导致重发 | messageId 去重，仍有 1 条任务 | A2A-3 |
| 插件拿板时缺 `x-scopes` | 403，不是 401——鉴权过了但没权限 | BOARD-1（踩过） |
| 两台机器连了不同的库 | 幂等/仲裁各算一次，任务重复——这是配置错误，不是代码能兜住的 | 文档 §9 |

## 8. 还没做的（别当成已通）

| 缺口 | 现状 | 影响 |
|---|---|---|
| ~~跨机状态同步~~ | **已补（0.1.14/0.1.15）**：remote-first + 离线 `outbox` 补推 + `expectedVersion` 冲突检测 | 插件与看板是同一份事实；断网改动恢复后自己上板 |
| ~~跨机创建走 REST~~ | **已补**：`POST /tasks` 与 `POST /tasks/{taskId}/transition`（契约包 API-TS-BOARD，91 REST / 101 操作） | 面板与看板页可以就地建任务、按状态机推进 |
| ~~任务认领~~ | **已补**：`POST /tasks/{taskId}/claim`、`POST /tasks/claim-next`、插件工具 `roam_task_claim` | 任务不再永远停在 QUEUED；但认领后仍需会话去干 |
| ~~插件工具读板~~ | **已补**：`roam_task_list` 合并共享板并返回 `board.mode` | 工具与面板口径一致 |
| **字段级合并** | 冲突只报 409，不自动合并 | 需要读最新状态再决定，不能盲写 |
| **认领后执行** | 没有执行器 | 板子不会自己干活，认领只是"谁来干" |
| **SSE 续传** | 只有 `once=1` 回放最近 5 条 | 断线重连会漏事件 |

细节与实测见 [cross-machine-sync.md](cross-machine-sync.md)。

## 9. 验收套件

```bash
# 在 B 机（或任意能访问 A 机的机器）执行，装完插件即可跑
node tools/two-machine-suite.mjs --peer http://<A机地址>:7788

# 需要跑 REST 用例时补上对端的库连接（用来建 session 夹具）
node tools/two-machine-suite.mjs --peer http://<A机地址>:7788 \
  --db postgres://roam:roam@127.0.0.1:55432/roam
```

输出：控制台逐条 PASS/FAIL/SKIP，另存 `dist/two-machine-report.json` 与同名 `.md`（可直接贴进验收单）。

用例清单（19 条，分四组）：

| 组 | 用例 | 验的是什么 |
|---|---|---|
| 预检 | PRE-1/2/3 | 名片可取、对端不是回环、名片自报地址可用 |
| 夹具 | FIX-1 | 测试任务构建（run 级租户，反复跑不污染） |
| A2A | A2A-1..7 | 建/读/重试去重/取消/流式/租户隔离/不可达 |
| 共享板 | BOARD-1/2/3 | REST 读面能列 A2A 建的任务、单条一致、匿名 401 |
| REST | REST-1..5 | 幂等回放、同 key 换内容 409、仲裁并发、版本锁、SSE 鉴权 |

运行约定：

- 每次运行生成 `runId`，租户为 `tenant-2m-<runId>`，夹具任务结束时自动取消；
- 没给 `--db` 时 REST 组标 `SKIP` 而不是伪装通过；
- 退出码：全过 0，有失败 1（SKIP 不计失败）。

## 10. 一句话总结

跨机协同 = **A 机的库 + A2A/REST/SSE 三个协议面 + 幂等/仲裁/版本锁三道并发闸门**，
B 机只需要装一个约 25 KB 的插件包；面板能读到同一块板，但任务的**状态推进**还没跨机同步。
