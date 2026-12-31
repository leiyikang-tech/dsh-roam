# 看板接单 → 执行 → 换机器接续

这篇回答三个问题：**执行过程怎么同步到服务端**、**输入输出件怎么同步**、**怎么在另一台机器接着干**。
完整性口径对齐 DSH 的 durable 定义：只增不改、seq 单调、链可校验、重放不重复、能按断点续。

---

## 一、一句话结论

接单之后，执行侧只做三件事：**追加事件**、**上传产物**、**写断点**。
三样都带幂等键和围栏代次；换机器时先 `takeover`（或同人换设备再 claim）拿到新代次，读断点 + 事件流对齐，然后从 `seq+1` 继续写。

```
看板接单                执行侧（任意一台机器）                    服务端
────────                ──────────────────────                    ──────
POST /claim     ──────► 拿到 leaseEpoch=3
                        ├─ POST /events      [{eventId,type,payload}] ──► 分配 seq 1..n（哈希链）
                        ├─ POST /artifacts   {sha256,contentBase64}   ──► 校验 sha256 后存
                        └─ POST /checkpoint  {seq:7,artifactIds}      ──► 写进任务的 resumePoint
                                                      （机器 A 断网/下班）
                        ┌─ GET /tasks/{id}          ──► 读 resumePoint
机器 B 开工     ──────► ├─ GET /events?after=7      ──► 补拉，integrity.ok 才继续
POST /claim     ──────► │   （同一人换设备：直接 claim；lease 过期才允许）
  leaseEpoch=4          └─ POST /events  seq 从 8 开始 ──► 链不断，旧机器写不进来
```

---

## 二、执行过程怎么同步（事件流）

### 写：`POST /tasks/{taskId}/events`

```json
{
  "events": [
    { "eventId": "dev-a-000123", "type": "tool.call",   "payload": { "tool": "pwsh", "cmd": "npm test" } },
    { "eventId": "dev-a-000124", "type": "tool.result", "payload": { "exit": 0, "ms": 4210 } }
  ],
  "epoch": 3
}
```

返回：`{ appended, duplicates, lastSeq, items: [{ eventId, seq, hash }] }`

规则（每条都有用例撑着，见 `apps/roam-api/test/continuity.test.ts`）：

| 规则 | 说明 | 违约时 |
|---|---|---|
| **幂等** | `eventId` 由客户端生成，同任务内唯一；重放只算一次 | 返回 `duplicates`，不重复写 |
| **单调 seq** | 服务端分配，从 1 连续递增；跨进程靠"链头文档 + expectedVersion"抢占 | 抢不到就重试，最多 12 次 |
| **哈希链** | `hash = sha256(规范化payload + 上一条的hash)`，键序无关 | 读的时候能算出断点 |
| **只增不改** | 事件不更新、不删除；改主意就追加一条更正事件 | 没有修改接口（不是忘了做） |
| **归属** | 记 `actor` / `deviceId` / `source` / `leaseEpoch` | — |
| **批量上限** | 单批 ≤100 条，单条 payload ≤16 KiB | 400 |

### 读：`GET /tasks/{taskId}/events?after=&limit=`

```json
{
  "items": [ { "seq": 8, "type": "tool.call", "payload": {...}, "hash": "…", "prevHash": "…" } ],
  "lastSeq": 8, "total": 8, "hasMore": false,
  "integrity": { "ok": true, "checked": 8, "brokenAtSeq": null }
}
```

`integrity` 是给接续方判断"这份过程能不能信"的：跳号会报 `seq 不连续：期望 X，实际 Y`，
内容被改会报 `hash 与内容不一致`。**不是"读出来像日志就算过"。**

### 为什么不是直接同步 DSH 的 session 事件

DSH 的 session 事件是内核自己的事实源，绑定在本地会话存储上；跨机器复用它意味着把 DSH 的存储层搬走。
这里的做法是**同一套口径、独立的事实源**：`task_event` 只记录"任务执行过程中发生了什么"，
粒度由执行侧决定（一次工具调用、一条结论、一次失败），既能跨设备读，也不依赖那台机器的会话库还在。

将来接 DSH：把 session 事件按 `seq` 映射成 task_event（`type: 'dsh.session.event'`，payload 带原始 seq），
映射是单向追加的，不回头改 DSH 那边。

---

## 三、输入输出件怎么同步（产物）

### 写：`POST /tasks/{taskId}/artifacts`

```json
{ "name": "report.md", "kind": "output", "contentType": "text/markdown",
  "sha256": "9f2c…（64 位十六进制）", "contentBase64": "IyDmiqXlkY4K…", "epoch": 3 }
```

- **sha256 是身份也是校验**：服务端自己算一遍，对不上直接 400（`expected`/`actual` 都给出来）。
- **重复上传同内容复用**：同任务 + 同名字 + 同 sha256 返回原 `artifactId`，`reused: true`。
- **上限 1 MiB**（解码后）：超过就 400 并提示走对象存储 —— 现在没有对象存储，这是明确的边界，不是暗坑。

### 读

- `GET /tasks/{taskId}/artifacts` → 清单（**不含内容**，只给 `sha256`/`size`/`kind`/`createdBy`/`downloadable`）
- `GET /tasks/{taskId}/artifacts/{artifactId}` → 内容（base64）+ `sha256`；下载时服务端再核一遍内容指纹

接续方先看清单，只下自己需要的那几个；下完自己再算 sha256，对不上就别用。

---

## 四、怎么接续（换机器 / 换人）

### 1. 认领即拿围栏代次

`POST /tasks/{taskId}/claim` 返回 `leaseEpoch`（每认领一次 +1）和 `leaseExpiresAt`。
之后所有写操作都可以带 `epoch`：**带了就必须等于当前值**，否则 409「租约代次不匹配」。

### 2. 同一个人换设备

租约过期后（`leaseExpiresAt <= now`），同一 principal 在**另一台设备**上再 `claim`：

- 允许，`leaseEpoch` 自增（3 → 4），`claimedDeviceId` 换成新设备
- 旧设备拿着 `epoch:3` 再写 → 409，两台机器不会交错
- 用例：`接续：同一个人换设备接着干——旧 epoch 立刻失效，新设备能续写`

### 3. 换人

不同 principal 想接管：**必须先有 owner 批准**（`approval=approved`），否则 422 `POLICY_DENIED`。
这是治理红线：共享看板不能变成"谁手快谁拿走"。租约过期只是必要条件，不是充分条件。

### 4. 断点（resumePoint）

`POST /tasks/{taskId}/checkpoint` `{ seq, note, artifactIds }` → 写进任务的 `resumePoint`：

```json
{ "seq": 7, "note": "测试跑完一半，换机器继续", "artifactIds": ["art_…"], "at": "…", "by": "alice", "deviceId": "device-A", "leaseEpoch": 3 }
```

只允许当前持有者写 —— 两台机器各写一个断点，就谁也说不清做到哪了。

### 5. 接续的完整动作序列（换机器的人照着做）

```bash
# 1) 拿任务与断点
GET  /tasks/{id}
# 2) 补拉断点之后的事件（并检查 integrity.ok）
GET  /tasks/{id}/events?after=7
# 3) 需要的话认领/接管，拿到新 epoch
POST /tasks/{id}/claim   { "takeover": true }   # 跨人需先获批；同人换设备可不带
# 4) 对齐产物清单，按需下载并校验 sha256
GET  /tasks/{id}/artifacts
# 5) 从 seq+1 继续写，带新 epoch
POST /tasks/{id}/events  { "events": [...], "epoch": 4 }
```

---

## 五、DSH durable 完整性定义下的对照

| durable 要求 | 这条链路怎么满足 | 在哪验证 |
|---|---|---|
| 只增不改 | 事件无更新/删除接口；产物按内容寻址，同内容不新增 | 契约里没有 PATCH/DELETE 事件路由 |
| 单调序号 | `seq` 服务端分配，链头 CAS 抢占 | `事件流：seq 连续…` |
| 可校验（链） | `hash = sha256(payload + prevHash)`，读时全量核 | `integrityOf：跳号与改内容都能定位` |
| 可重放 | `after` 断点续读，重放幂等 | `幂等：同一批事件重放` |
| 崩溃可续 | `resumePoint` + `leaseEpoch` + 租约 | `同一个人换设备接着干` |
| 多方不交错 | 围栏代次；跨人需审批 | `另一个 principal 不能直接接管` |
| 事实与内容分离 | 事件记"发生了什么"，产物记"产出是什么"，用 `sha256`/`seq` 关联 | `产物：sha256 对不上就拒` |

### 与审计链的关系

审计链（`audit_event`）记的是**治理动作**（谁认领、谁批准、谁接管），全局一条链；
任务执行事件（`task_event`）记的是**干活过程**，每个任务一条链。两条链都用同一套"链头 + expectedVersion"分配 seq，
互不干扰：审计链回答"谁动过"，执行链回答"做到哪了"。

---

## 六、边界（说清楚没做什么）

1. **产物只到 1 MiB**：再大要走对象存储（S3/MinIO），接口形状会变成"申请上传 → 直传 → 回报 sha256"。没做。
2. **事件不加密**：落库明文，靠传输 TLS + 存储权限；端到端加密没做。
3. **没有自动推送**：执行侧要主动调 `POST /events`；断线期间攒在本地，恢复后靠幂等重放补上（这是设计，不是缺陷）。
4. **插件侧还没有对应工具**：API 已可用（curl/脚本），`roam_session_sync` 这类工具还没做 —— 下一步。
5. **事件与 DSH session 事件尚未自动映射**：现在靠执行侧自己决定记什么；映射规则见第二节末尾。
6. **takeover 只解决"谁在写"，不解决"写到一半的副作用"**：外部副作用要靠 `side-effects` 那套 intent/reconcile 流程对账。
7. **单机存储**：内存存储下这些语义成立；PostgreSQL 下同样成立（`expectedVersion` 是 store 能力），但没有做跨库分片。

---

## 七、接口清单（都在 `API-TS-CONTINUITY` 契约包里）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/tasks/{taskId}/events` | 追加执行事件（幂等 + 链） |
| GET | `/tasks/{taskId}/events` | 补拉 + 完整性校验 |
| POST | `/tasks/{taskId}/artifacts` | 上传产物（sha256 校验） |
| GET | `/tasks/{taskId}/artifacts` | 产物清单（不含内容） |
| GET | `/tasks/{taskId}/artifacts/{artifactId}` | 下载产物 |
| POST | `/tasks/{taskId}/checkpoint` | 写断点 |

契约基线随之更新：REST 101 → 107，总操作 111 → 117，契约包 32 → 33。
