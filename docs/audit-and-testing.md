# 多机协作的过程记录 / 日志 / 审计：怎么落地、怎么测

三件事要分清，混在一起就会做成"什么都记一点、什么都查不清"：

| 层次 | 回答什么 | 谁看 | 保留多久 |
|---|---|---|---|
| **过程记录**（任务 + 讨论） | 这件事到哪一步、为什么这样 | 参与者 | 长期（业务数据） |
| **日志**（运行日志） | 服务当时在干什么、为什么失败 | 运维 | 短（7~30 天滚动） |
| **审计**（审计链） | 谁在什么时候、用哪台设备、从哪个渠道、对什么做了什么，且**事后改不了** | 审计/追责 | 长期、只追加 |

本文只讲第三个，因为前两个已有（讨论版见 `task-discussion.md`，运行日志在进程输出）。

## 一、审计链的落地形态

集合 `audit_event`（文档在 `roam_document` 表里），每条：

```json
{
  "eventId": "aud_...",
  "seq": 19,
  "type": "task | approval | discussion",
  "action": "created | claimed | transitioned | requested | approved | rejected | comment | ...",
  "actor": "peer:agent:B",
  "deviceId": "DEV-PEER",
  "source": "a2a",
  "taskId": "task_...",
  "detail": { "from": "RUNNING", "to": "COMPLETED" },
  "at": "2026-12-30T06:09:44.745Z",
  "prevHash": "…",
  "hash": "sha256(prevHash + 规范化(本条内容))"
}
```

**跨进程分配 seq（0.1.35）**：seq 与"最后一条的 hash"存在一条 `audit_head` 文档里
（集合 `audit_head`，id `head`），追加前用**乐观并发**（`expectedVersion`）抢占：

```
读 head → 算出 seq = head.seq + 1、prevHash = head.hash、本条 hash
→ 用 expectedVersion 写 head（抢到就赢，抢不到抛 VERSION_CONFLICT，重读重试，最多 8 次）
→ 抢到后才写 audit_event
```

这样多个进程/多台机器同时追加，也只有一个人拿到同一个 seq。内存库与 PostgreSQL 都成立
（前者用版本号比对，后者用 `UPDATE ... WHERE version = $n`）。

**关键设计**：

1. **只追加**：没有 update/delete 接口。
2. **逐条哈希串链**：`hash = sha256(prevHash + canonical(payload))`，第一条 `prevHash = genesis`。
   改任意一条 → 该条 hash 对不上；删任意一条 → 下一条的 `prevHash` 对不上。两种情况都能定位到具体 seq。
3. **不记正文**：只记 action 与关键字段（状态迁移、审批决定、讨论 entryId），敏感内容仍在任务/讨论里，审计表可给更宽的人看。
4. **渠道可辨**：`source` 来自请求头 `x-channel`（`dsh` / `a2a` / `api` / `web`），由 `RequestContext.channel` 贯穿。

## 二、接口

```http
GET /api/roam/v1/audit?taskId=task_xxx&limit=100
→ { "data": { "items": [...], "count": 5, "total": 8, "verified": true, "brokenAt": null } }
```

`verified` 是对**整个租户**链的校验结果（不只是过滤出来的那几条），`brokenAt` 是第一条对不上的 seq。

## 三、实测证据（0.1.31，真实 PostgreSQL）

跨设备 + 跨用户 + 跨渠道，一次跑完：

```
同用户换设备认领 → 200 OK

【场景一：同一用户换设备】3 条 ｜ verified=true
  #1 task:created      dsh:desktop:JA093188@DEV-A   dsh
  #2 task:claimed      dsh:desktop:JA093188@DEV-A2  dsh
  #3 task:transitioned dsh:desktop:JA093188@DEV-A2  dsh  {"from":"RUNNING","to":"COMPLETED"}

对端申请 → 200 ｜ 本方批准 → 200 ｜ 对端认领 → 200 ｜ 对端讨论 → 201

【场景二：跨用户交接】5 条 ｜ verified=true
  #4 task:created        dsh:desktop:JA093188@DEV-A   dsh
  #5 approval:requested  peer:agent:B@DEV-PEER        a2a  {"note":"对端要接手"}
  #6 approval:approved   dsh:desktop:JA093188@DEV-A   dsh
  #7 task:claimed        peer:agent:B@DEV-PEER        a2a  {"approval":"approved"}
  #8 discussion:comment  peer:agent:B@DEV-PEER        a2a
```

篡改检测（直接改数据库，绕过接口）：

```
篡改前：20 条 ｜ verified=true
目标条目 #19 ｜ task:claimed ｜ id=aud_b5049e...
执行：update roam_document set data = jsonb_set(data,'{action}','"tampered"') where id='aud_b5049e...'
篡改后：verified=false ｜ brokenAt=19
  断点那条现在写的是：task:tampered
改回后：verified=true ｜ brokenAt=null          ← 内容复原，链也复原
删条后：verified=false ｜ brokenAt=20           ← 删一条，断点落在它的下一条
```

**这就是"能证明没被改过"和"指得出改在哪"的区别**——普通日志给不了第二句。

## 三之二、多进程实测（0.1.35）

两个 API 进程（7788 / 7789）连同一个 PostgreSQL，同时往同一个任务追加讨论：

```
7788 → store=pg ok=true
7789 → store=pg ok=true
并发写入 15 条：成功 15 条，失败 0 条
审计：295 条 ｜ verified=true ｜ brokenAt=null ｜ 重复 seq：0 ｜ 缺口：无

60 并发 → 状态 {"201":60} ｜ 审计 356 条 ｜ verified=true ｜ 重复 0
链头文档：seq=356 hash=0f8fe3fc7dbc（与最后一条一致）
```

**这里先说一个自己踩的坑**：第一版压测脚本没给第二个进程设 `ROAM_STORE=pg`，
它静默退回内存库，于是"两个进程"各写各的——15 条成功、15 条 404。
那次结论（"多进程没问题"）是错的，现在是先校验两边 `healthz.store.kind === 'pg'` 才继续。
脚本见 `tools/multi-process-audit.cjs`。

## 三之三、崩溃空洞：对账自愈（0.1.36）

CAS 的固有代价：抢到 seq 之后、写 `audit_event` 之前进程崩了，head 就指向一个不存在的 hash。
每次读 `/audit` 之前先对账（`reconcileAudit`），按三种情况处理：

| 情况 | 处理 | 返回 |
|---|---|---|
| head 超前（有空洞） | 逐条补 `action=recovered`、`actor=system:reconcile`，把链接回去 | `gap-repaired` |
| head 落后（旧版本升级/外部写入） | 把 head 推到最新事件 | `head-advanced` |
| 有事件无 head | 用链尾巴播种 head | `head-seeded` |

补的是**显式证据**（"这一段是补的"），不是假装没发生。

真库实测：把 head 从 359 推到 361（事件不写），再读 `/audit`：

```
造洞前：359 条 verified=true
已把 head 从 359 推到 361
对账后：361 条 verified=true brokenAt=null 动作={"action":"gap-repaired","repaired":2}
补记条目：#360:recovered(system:reconcile), #361:recovered(system:reconcile)
再读一次：361 条 verified=true（不重复补）
```

## 三之四、A2A 这条路以前完全不留痕（0.1.36 补路由层，0.1.39 补到状态级）

**0.1.39 起是状态级**：`auditedTaskPort` 装饰 `TaskPort`，逐条记
`a2a-created`（标题/初始状态/contextId）、`a2a-transition`（requested / from / to / evidence）、
`a2a-message`（messageId / 字数）。身份通过 `AsyncLocalStorage` 从路由带下来——
TaskPort 是进程内共享对象，用模块级变量会串号。读操作不记（审计是"谁改了什么"，不是访问日志）。

下面是 0.1.36 的第一版（只记路由层一条）：

A2A 的 `SendMessage` 走的是 `DocumentTaskPort`，直接写库、不经过领域路由，
所以以前"对端通过 A2A 建任务/改状态"在审计里**一条都没有**。

现在在 `/a2a` 路由层补一条 `type=task, action=a2a-rpc` 的审计，身份按**令牌表**解析
（不轻信请求头），实测：

```
A2A 审计：actor=peer:agent:B ｜ device=DEV-PEER ｜ source=a2a
        ｜ detail={"method":"SendMessage","authenticated":true} ｜ verified=true
```

## 三之四之二、读操作要不要审计（0.1.40）

默认**不记**：A2A 客户端通常是"发一条、然后每秒 GetTask 轮询"，把读也记下来，
一天能到几十万条，真正要查的写事件会被埋掉。

需要"谁查过我的任务"这种合规场景时，打开开关：

```bash
ROAM_AUDIT_A2A_READS=1
```

打开后 `GetTask / ListTasks / findByMessage` 会记为 `action=a2a-read`（带 method 与命中与否）。

## 三之五、保留期与归档（0.1.37）

审计只增不删，而链校验是全量遍历——几万条之后每次读 `/audit` 都在扫全表。
但直接删旧条目会把链接断，所以顺序严格是：

1. 把最老的 N 条写成 JSONL（一行一条），算整文件 sha256
2. 写 `audit_checkpoint`：归档到哪个 seq、那条的 hash、文件路径、文件指纹、累计归档条数
3. 才把这些条目从库里删掉

校验从检查点的 hash 往后接，响应里如实报告 `verifiedFrom`（从第几条起可校验），
而不是假装链还是从 genesis 开始的。

配置：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ROAM_AUDIT_MAX_EVENTS` | 5000 | 库内保留条数上限，超出的归档 |
| `ROAM_AUDIT_ARCHIVE_DIR` | `<cwd>/.roam-audit-archive` | JSONL 归档目录 |

真库实测（把上限临时设成 120）：

```
第一次读：库内 120 条 ｜ verified=true ｜ verifiedFrom=253
归档：upToSeq=252 ｜ 文件=dist/audit-archive/audit-tenant-default.jsonl（112.9 KB / 252 行）
保留期动作：{"trimmed":252,"limit":120}
第二次读：库内 120 条 ｜ verified=true ｜ 动作=null（不重复裁剪）
```

回复默认上限（5000）后：库内 123 条 ｜ verified=true ｜ verifiedFrom=253 ｜ 归档至 #252。

**归档后仍能抓篡改**：裁掉一段后修改保留下来的条目，校验照样报出 `brokenAt`
（有用例覆盖）。归档不是"删了就查不到"，改动仍然落在可校验区间里。

## 三之六、归档轮转（0.1.39）

单个文件一直追加会撑大：读一次就要把整个文件重算哈希。现在按大小切段：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ROAM_AUDIT_ROTATE_BYTES` | 8 MB | 当前分段超过它就切新文件 |
| `ROAM_AUDIT_KEEP_SEGMENTS` | 10 | 最多留几段；更老的整段删掉，并把"删到哪"记进检查点 |

分段名带序号（`audit-<tenant>-<时间戳>-<序号>.jsonl`）——只靠时间戳，同一秒连切两个会撞名，等于没切。
检查点里存 `segments[]`：每段的 `file / entries / fromSeq / toSeq / sha256`。

校验跨段也接得上：后一段第一条的 `prevHash` 必须等于前一段最后一条的 `hash`。
实测（上限 20 条、2 KB 就切）：分段 ≥ 2、哈希全一致、`chainVerified=true`、分段 seq 连续。

## 三之七、归档校验：把"有指纹"变成"能验证"（0.1.38）

指纹本身不会自己证伪，得有人重算。两个入口：

**接口**：`GET /audit?verifyArchive=1` 返回 `archiveIntegrity`：

```json
{
  "file": "dist/audit-archive/audit-tenant-default.jsonl",
  "exists": true,
  "entries": 252,
  "expectedSha256": "3b42e456…",
  "actualSha256": "3b42e456…",
  "hashMatches": true,
  "chainVerified": true,
  "brokenAtSeq": null
}
```

`chainVerified` 不只看文件里写的 hash 字段——它会**从内容重算**每条 hash，并检查 `prevHash` 是否首尾相接
（有多段时还会跨段比对）。`segments[]` 给出每一段的独立结论。
所以"改一条内容再顺手改掉它的 hash"也糊不过去（prevHash 会接不上）。

**离线工具**（不连服务，给合规/审计用）：

```bash
npm run audit:verify -- dist/audit-archive/audit-tenant-default.jsonl --sha256 <期望值>
# 文件      dist/audit-archive/audit-tenant-default.jsonl（112.9 KB）
# 条目      252 条（#1 → #252）
# 整文件哈希 3b42e456…
# 哈希比对   一致
# 链内校验   通过（每条 hash 与 prevHash 都能对上）
```

## 四、怎么测（分四层，都能自动化）

| 层 | 测什么 | 现有用例 |
|---|---|---|
| 单测 | 每次动作都留痕、seq 连续、`prevHash=genesis`、按 taskId 过滤 | `apps/roam-api/test/audit.test.ts`（4 条） |
| 篡改 | 改一条 → `verified=false` 且 `brokenAt` 精确；复原 → 恢复 | 同上第 3 条；真库脚本 `dist/audit-tamper.mjs` |
| 跨机 | 两个令牌、三台设备、两个渠道写入后，链仍连续、`source/deviceId` 正确 | 现场演示脚本 `dist/audit-demo.mjs` |
| 回归 | 95 条 REST 逐一可达 + 契约门禁 + 427 项清单 | `reachability` / `contract-gate` / `inventory` |

**还没自动化的**（诚实说明）：

- 篡改检测的**真库**用例只在演示脚本里，没有进 `npm test`（因为要 docker + PG，会拖慢回归）。建议后续加成一个 `--e2e` 标签的可选用例。
- ~~多进程并发会撞 seq~~ → 0.1.35 已用 `audit_head` + 乐观并发解决，两进程 60 并发实测通过。
- ~~崩溃空洞~~ → 0.1.36 已做对账自愈（见下节）。
- **分页**：`/audit` 校验前会翻页读全量链。曾经只读一页，导致"完好的链被误报为被篡改"
  （205 条里丢了几条最早的，第一条 prevHash 不是 genesis）。已修，并加了 250 条事件的回归用例。
- **保留期**没做：审计只增不删，表会一直长；需要按租户配置保留窗口（例如 2 年）+ 归档到对象存储。
- **A2A 直连路径**（对端直接用 task-port 写库、不经过我的 REST）是否留痕，取决于该路径是否复用领域层；目前 `packages/a2a` 的 `DocumentTaskPort` 直接写 store，**这条路径没有审计**，需要补。

## 四之二、真库进 CI（0.1.38）

以前"多进程并发、造洞自愈、归档裁剪"只能在本机手动跑，回归了没人知道。
现在 `tools/e2e-pg.mjs` 是跨平台的，CI 里起一个 PostgreSQL service 就能跑：

```yaml
e2e-pg:
  services:
    postgres: { image: postgres:16-alpine, ports: ['55432:5432'], env: {...} }
  steps:
    - run: npm ci
    - run: node db/migrate.mjs
    - run: npm run e2e:pg     # E2E_PG_URL=postgres://roam:roam@127.0.0.1:55432/roam
```

7 项检查（空白库跑出来的）：

```
✔ 两个进程都真的连到了 PG（不是内存库） — store=pg ×2
✔ 建 → 认领 → 完成 全链路
✔ 一进程建的任务，另一进程读得到（共享存储）
✔ 两进程并发写：全成功、审计无重复 seq、链可校验 — 20 写 / 审计 25 条
✔ 造一个空洞，读一次就自愈 — 补 2 条 recovered
✔ 超保留期自动归档，且归档文件可校验 — 库内 40 条 ｜ 归档 17 条 ｜ verifiedFrom=18
✔ 改动归档文件会被发现 — 哈希不一致被报出
```

**踩的两个坑**（都写进脚本注释了）：
1. 状态推进的请求体是 `{ to: 'COMPLETED' }`，不是 `{ action }`——第一次写错，报 400
2. psql 兜底分支把库名写死成 `roam`，对着另一个库改数据，害得"造洞自愈"检查假失败；
   现在库名/用户都从 `E2E_PG_URL` 解析

## 四之三、内存库与真库的用例重叠（0.1.40）

以前 `npm test` 全在内存库跑，真库只有 e2e 脚本覆盖，两边用例不重叠——
"内存里对、库里错"的 bug 只能靠 e2e 偶然撞到。

现在加了 `apps/roam-api/test/pg-store.test.ts`（`npm run test:pg`，没设 `ROAM_PG_TEST_URL` 就跳过），
刻意和内存库那套测同样的行为：建/认领/完成、审计链、讨论 seq、归档裁剪、幂等建任务。
每个用例用独立租户（`tenant-pg-<随机>`），可并行、可重复跑。

写这组用例立刻逼出一个**我自己写错的断言**：我以为"两人同时认领"应该是 200 + 409，
实际是 200 + 422 —— 因为 alice 建的任务带 owner，bob 认领属于**跨用户接管**，走的是审批策略，不是竞态。
改成"用 A2A 建无主任务，再让两人同时认领"才真的测到并发：
```
应一个成功一个冲突，实际 [200,409]
```

## 五、落地清单

1. ✅ 审计链（哈希串链、只追加、按任务过滤、整链校验）
2. ✅ 渠道贯穿（`x-channel` → `RequestContext.channel` → 审计 `source`）
3. ✅ 篡改/删除可定位（`brokenAt`）
4. ⬜ 并发安全 seq（换 PG 序列或行锁）
7. ⬜ A2A 的**状态变更细节**仍没有逐条审计（现在是"收到一次 RPC"级别）
8. ⬜ 真库测试进 CI（`--e2e` 标签）
9. ⬜ 审计导出（按时间窗导出 CSV/JSONL 给合规）
