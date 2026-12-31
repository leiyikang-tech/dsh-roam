# DSH Roam

跨设备任务协作层（DSH 插件 + 独立控制面）。

**从这里开始读：[docs/README.md](docs/README.md)** —— 一条命令验全部、D1–D10 对照、安装与边界。

```bash
node tools/verify-all.mjs      # 12 项检查一次跑完
```

---

# DSH Roam（Sprint 0 骨架）

DSH Roam 是围绕 DSH Agent Runtime 的**跨端访问、远程执行、移动协作与企业治理**控制层，不是新的 Agent Runtime。
本仓库是《DSH Roam 系统设计说明书 V1.0》对应的 **Sprint 0 工程骨架**：先把"契约、内核、状态机、数据、核验"五件事立起来，再进入功能实现。

设计依据：《DSH Roam 系统设计说明书 V1.0》（内部文档，不随仓库发布；下文以「说明书 x.y」引用章节号）。

## 这一版做了什么（Sprint 0 五项）

| 项 | 内容 | 命令 | 当前状态 |
|---|---|---|---|
| S0-1 契约门禁 | 15 条项目级规则 + 快照破坏性变更检测 | `npm run gate` | ✅ 95 操作 / 29 契约 通过，0 error 0 warn |
| S0-2 平台内核 | 幂等、Outbox/Inbox、游标、输入仲裁、错误包络、ID/摘要 | `npm test` | ✅ 24 用例 |
| S0-3 状态机 | 12 个对象的状态转换表 + 穷举非法转换 | `npm test` | ✅ 79 用例（含 DB 一致性交叉校验） |
| S0-4 数据层 | 30+ 张核心表、唯一约束、部分索引、迁移器 | `npm run db:up && npm run db:migrate` | ✅ DDL 静态校验 + 与状态机一致 |
| S0-5 DSH 核验表 | 5 个 seam 的六要素证据表 + 门禁判定 | `npm run verify:dsh` | ✅ READY（5/5 已核验：2 SUPPORTED / 3 PARTIAL） |

另有 `apps/roam-api`：把内核串成可跑的 HTTP 骨架（包络/幂等/仲裁/SSE/交互响应/任务状态机），20 个端到端用例。

以及 `plugins/dsh-roam`：**已装进 DSH 的插件**（Cordis bundle），提供 `roam_task_create / list / update` 三个工具与跨会话任务状态机。详见 [docs/dsh-plugin.md](docs/dsh-plugin.md)。

```
217 tests / 0 fail   （node --test，零测试框架依赖）
78 页设计说明书 → 95 项操作 → 29 契约 → 12 状态机 → 30 张表  全链可机械核对
```

## 快速开始

```bash
npm install
npm run gate          # 契约门禁（CI 第一道关）
npm test              # 全量单测（含 DDL 与状态机一致性，内存库）
npm run test:pg       # 真库单测（要 ROAM_PG_TEST_URL；不设就跳过）
npm run e2e:pg        # 真库端到端（两进程 + 并发审计 + 造洞自愈 + 归档校验）
npm run audit:verify  # 离线校验审计归档文件
npm run plugin:doctor                                          # 插件体检（断链/代际/一致性）
npm run purge:test-data -- --tenant tenant-default            # 演练：只打印要删哪些
npm run purge:test-data -- --tenant tenant-default --apply    # 真删（建议带 --receipt）
npm run typecheck     # tsc --noEmit，strict
npm run dev           # 起本地 API：http://127.0.0.1:7788
npm run verify:dsh    # G2 门禁：未核验时退出码 1（--allow-pending 可放行）
```

数据库（可选，需要 Docker Desktop 运行中）：

```bash
npm run db:up         # postgres:16 on 127.0.0.1:55432
npm run db:migrate    # 应用 db/migrations/*.sql，记录 checksum
npm run test:db       # 真实库集成测试（需 DATABASE_URL，见下）
#   PowerShell: $env:DATABASE_URL="postgres://roam:roam@127.0.0.1:55432/roam"
#   bash:       export DATABASE_URL=postgres://roam:roam@127.0.0.1:55432/roam
```

不设 `DATABASE_URL` 时该文件显式跳过（不是假装通过）；配了但连不上会失败。
配好之后 `npm test` 会一起跑，跳过数归零。

## 目录结构

```
contracts/openapi/        冻结的 OpenAPI 3.1（唯一准据）+ .contract-snapshot.json 基线快照
packages/kernel/          幂等 · Outbox/Inbox · 游标 · 输入仲裁 · 错误包络 · ID/摘要
packages/state-machines/  12 个状态机（Workspace/Resource/Host/Runtime/Task/Interaction/
                          BpmApproval/SideEffect/Media/Delegation/CredentialLease/Device）
apps/roam-api/            Fastify 骨架：可信上下文、幂等插件、SSE、八步交互校验、状态机端点
plugins/dsh-roam/         DSH 插件（bundle）：跨会话任务账本 + 三个工具，已装入 desktop profile
db/                       migrations（核心表 + 平台表）、migrate.mjs、docker-compose、DDL 校验
tools/contract-gate/      契约门禁（规则 + 快照 diff）
tools/dsh-verify/         DSH 源码核验表（六要素 + 阻塞契约）
docs/                     Sprint 0 计划、DSH 插件说明、核验表、门禁说明
```

## 三条不可违反的工程约束

1. **Session 事件只有一个事实源**（DSH）：Roam 只保存游标与投影，`ON CONFLICT` 只用于游标推进，不用于事件内容（说明书 ADR-01）。
2. **未通过 G2 的契约只能写端口与 Fake**：`npm run verify:dsh` 会列出被阻塞的契约，CI 用它阻止"提前实现"。
3. **状态机与数据库 CHECK 必须一致**：`db/test/migrations.test.ts` 机械比对两边取值，改一边不改另一边会红。

## 下一步（S1 起）

- 接 DSH Session Provider / 事件流 / 输入通道（依赖 Q-01～Q-04 证据）
- 把 Store 的内存实现替换为 PostgreSQL 仓储（表已在 0001/0002 就位）
- 接入 ADAS / Vault / BPM 的 Adapter（先 WireMock，再真实协议）
- 把 93 条用例包挂在 `apps/roam-api/test` 下逐条点亮

详见 `docs/sprint0-plan.md` 与 `docs/dsh-verification.md`。
