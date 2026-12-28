# 双机协同：完整机制

> 这份文档描述的是**已经实现并在本机（用 LAN 地址模拟对端）实测通过**的机制。
> 每条保证后面标了验收用例编号，用例见 `tools/two-machine-suite.mjs`，跑法见文末。

## 1. 拓扑与角色

```
┌─────────────────────── A 机（控制面）───────────────────────┐
│  roam-api (Fastify)          PostgreSQL                      │
│   ├─ A2A  /a2a               ├─ roam_document（任务/会话/映射）│
│   ├─ REST /api/roam/v1/...    ├─ input_arbitration（输入仲裁） │
│   ├─ SSE  .../stream          ├─ idempotency_record（幂等）    │
│   └─ 名片 /.well-known/...     └─ outbox_event（事件）         │
└──────────────────────────────────────────────────────────────┘
                    ▲                        ▲
         A2A / REST / SSE            A2A / REST / SSE
                    │                        │
        ┌───────────┴──────┐      ┌──────────┴─────────┐
        │ B 机 DSH（插件）  │      │ C 机 DSH（插件）    │  ← 同一种包，装几次都行
        │ 8 工具 + 面板     │      │ 8 工具 + 面板       │
        └──────────────────┘      └────────────────────┘
```

三条铁律：

1. **控制面无状态**：roam-api 可起多份，进程里不存业务状态；唯一共享状态是 PostgreSQL。
2. **只有 A 机需要库**：B/C 机只装插件，不装 PG、不装服务端。
3. **插件账本仍是本机文件**（`$DSH_HOME/roam-ledger/tasks.json`）：单机可用；跨机共享任务板**未实现**，
   跨机协同目前走 A2A 委派与 REST 输入通道。这条边界别记错。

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

## 3. 状态机与取消

```
QUEUED ──start──▶ RUNNING ──wait──▶ WAITING ──resume──▶ RUNNING
   │                │                 │                  │
   └────────────────┴─────────────────┴──────complete────┴──▶ COMPLETED
                    └───────────────── cancel ──────────▶ CANCELED（终态）
```

- 终态（COMPLETED / CANCELED / FAILED）拒绝再收消息（`TaskNotCancelable`）。
- `CancelTask` 幂等：重复取消返回同一终态，不报错、不变版本。[A2A-4]

## 4. 三条并发保证（都在 A 机的库里落地）

| 保证 | 机制 | 用例 |
|---|---|---|
| **幂等** | 写操作必须带 `Idempotency-Key`（≥8 字符）。同 key + 同请求体 → 回放首次结果；同 key + 不同请求体 → `409 IDEMPOTENCY_CONFLICT` | REST-1、REST-2 |
| **输入仲裁** | `input_arbitration` 表 `(session_id, arb_seq)` 唯一；`pg_advisory_xact_lock(90751, hashtext(sessionId))` 串行化同会话提交，`arbSeq` 单调递增不重复 | REST-3 |
| **版本锁** | 文档乐观锁：`expectedVersion` 不匹配 → `409 STATE_CONFLICT`；Session 输入还可带 `expectedSessionVersion` | REST-4 |

同一条输入换内容必须 409，**不能**按首次内容静默执行——否则两台机器会各自算一次，任务板出现两条互相矛盾的进度。[REST-2]

## 5. 事件与流

- **A2A 流式**：`SendStreamingMessage` 返回 `text/event-stream`，事件逐条推送，收尾带 `final: true`；
  对端默认 30s 窗口。客户端可以随时断开，断开不影响任务落库。[A2A-5]
- **Session SSE**：`GET /api/roam/v1/sessions/{id}/stream`，需要 `Authorization: Bearer`，无凭证 401；
  `?once=1` 只回放最近 5 条后关闭（用于一次性拉取）。[REST-5]
- **Outbox**：业务写与事件在同一个事务里落库（`outbox_event`），派发器另有租约与重试；
  跨机 SSE 续传**未实现**（`Last-Event-Seq` 只在设计里）。

## 6. 失败模式与期望行为

| 情况 | 期望 | 用例 |
|---|---|---|
| A 机没起 / 端口不通 | 客户端在超时内失败并报错，不挂死 | A2A-7 |
| A 机只监听 127.0.0.1 | B 机得到 `ECONNREFUSED`（不是 401）——看到这个先查 `ROAM_BIND_HOST` | 文档 §7 |
| 名片里的 url 是 127.0.0.1 | 说明 `ROAM_PUBLIC_BASE_URL` 没设，对端拿到的是它自己 | PRE-3 |
| 网络抖动导致重发 | messageId 去重，仍有 1 条任务 | A2A-3 |
| 两台机器连了不同的库 | 幂等/仲裁各算一次，任务重复——这是配置错误，不是代码能兜住的 | 文档 §7 |

## 7. 验收套件

```bash
# 在 B 机（或任意能访问 A 机的机器）执行，装完插件即可跑
node tools/two-machine-suite.mjs --peer http://<A机地址>:7788

# 需要跑 REST 用例时补上对端的库连接（用来建 session 夹具）
node tools/two-machine-suite.mjs --peer http://<A机地址>:7788 \
  --db postgres://roam:roam@127.0.0.1:55432/roam
```

输出：控制台逐条 PASS/FAIL/SKIP，另存 `dist/two-machine-report.json` 与同名 `.md`（可直接贴进验收单）。

用例清单（16 条，分三组）：

| 组 | 用例 | 验的是什么 |
|---|---|---|
| 预检 | PRE-1/2/3 | 名片可取、对端不是回环、名片自报地址可用 |
| 夹具 | FIX-1 | 测试任务构建（run 级租户，反复跑不污染） |
| A2A | A2A-1..7 | 建/读/重试去重/取消/流式/租户隔离/不可达 |
| REST | REST-1..5 | 幂等回放、同 key 换内容 409、仲裁并发、版本锁、SSE 鉴权 |

运行约定：

- 每次运行生成 `runId`，租户为 `tenant-2m-<runId>`，夹具任务结束时自动取消；
- 没给 `--db` 时 REST 组标 `SKIP` 而不是伪装通过；
- 退出码：全过 0，有失败 1（SKIP 不计失败）。

## 8. 一句话总结

跨机协同 = **A 机的库 + A2A/REST/SSE 三个协议面 + 幂等/仲裁/版本锁三道并发闸门**，
B 机只需要装一个 24 KB 的插件包。共享任务板（面板里看同一批任务）还没做，那是下一块活。
