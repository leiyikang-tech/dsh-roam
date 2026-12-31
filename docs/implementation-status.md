# 实现状态（2026-12-28，版本 0.1.2）

> ⚠️ **历史快照（0.1.2）**：当时的口径分档（已验证/仅单测/未完成）。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

口径分三档，不混用：

- **已验证**：在真实宿主/真实进程里跑过，有输出或截图。
- **仅单测**：有代码有测试，但没和外部系统联调过。
- **未完成**：没有实现，或实现了但按设计不完整。

## 1. 一句话结论

**契约面 95 项已全部实现并通过门禁；插件在真实 DSH 里跑起来了（8 个工具 + 守卫 + 面板 + 热升级）；
PostgreSQL 集成已在真实库上跑通（6/6，含迁移幂等与事务边界）；
G2 五个 seam 已全部核验（5/5）；真正剩下的只有四个"协议未定"的
安全能力（BPM 验签、设备证明、Vault 租约、策略引擎）。**

## 2. 契约覆盖（`npm run gate` PASS）

| 层次 | 数量 | 状态 |
|---|---|---|
| REST 操作 | 85 | 已实现，方法/路径/契约标注与 spec 逐条比对 |
| 内部契约（INTERNAL） | 7 | 端口 + 进程内 Fake（未接真实 DSH） |
| SSE 流 | 2 | 已实现（会话流、遥测流） |
| WS 流 | 1 | 已实现（零依赖 RFC 6455） |
| 契约包 | 29 | schema 109 个 |
| 合计 | 95 | error 0 / warn 0 |

**仅单测**：这 95 项全部由 `apps/roam-api` 在进程内起服务验证过，没有对着真实 PostgreSQL、
真实 DSH 会话、真实移动端跑过。

## 3. 业务深度

**完整业务规则**（状态机 + 守卫 + 幂等 + 越权，18 个包）：工作区归档/层级/模板、会话增量补拉与输入仲裁、
移动端审批（版本冲突、摘要绑定、nonce 防重放、审批≠授权）、任务重试与截止时间与副作用三态、
工具生命周期、移动端分片上传与扫描门禁、凭证 TTL 与撤销、设备风险分级、RBAC、
BPM 适配器幂等、策略校验/模拟/回滚。

**记录级语义**（持久化 + 校验 + 生命周期字段，约 12 个包）：工具 schema/绑定/用量、工作区克隆与导入导出、
运行时文件与 PTY 与遥测、通知订阅、插件 UI。

## 4. 插件（DSH 侧，`@local/dsh-roam` 0.1.2）

| 能力 | 状态 | 证据 |
|---|---|---|
| 8 个工具（任务增删改查/绑定/当前/A2A 委派/诊断） | **已验证** | 真实宿主里 8 个工具可调用 |
| 写操作守卫（WAITING 时拦截） | **已验证** | 真实宿主 `guard.tools` 5 项；而拒绝路径有单测 |
| HTTP 面 `/roam/healthz`、`/api/roam/v1/*` | **已验证** | 真实宿主返回 200 |
| 会话面板（输入框下方，3 行状态） | **已验证** | 用户肉眼确认；Playwright 截图留档 |
| 换实现免重启（impl 热升级） | **已验证** | 真实宿主 implVersion 0.1.0 已热切，pid 未变 |
| 换目录免重启（指针文件） | **已验证** | 真实宿主 moduleUrl 从安装目录切到工作区 |
| 换引导层/加工具/加路由免重启 | **仅单测** | `hot-boot.mjs` 9 项通过，尚未在真实宿主验证 |
| 微内核自举（连 44 行也能热换） | **未完成** | 平台有 HMR 但桌面 profile 未启用，见 `restart-gate.md` §6 |

## 5. 协议面（不属于 95 项冻结契约）

| 端点 | 状态 |
|---|---|
| `GET /.well-known/agent-card.json` | 已实现（A2A 1.0、技能、oauth2） |
| `POST /a2a` SendMessage / GetTask / CancelTask / ListTasks | 已实现并测试 |
| `SendStreamingMessage` | **已实现（SSE）**：快照 → 状态变化 → 终态 `final=true`；超时标 `reason=timeout` |
| `POST /registry/announce`、`GET /registry/services`、`DELETE /registry/services/{id}` | 已实现（HMAC、TTL 夹取、撤销幂等） |
| `POST /tasks/{taskId}/dispatch` | 已实现（复用 dsh-peer，幂等键 = taskId） |
| `GET /.well-known/dsh-roam` | 已实现 |

## 6. 明确未完成（附真实阻塞）

| 项 | 状态 | 阻塞 |
|---|---|---|
| 真实 DSH 会话绑定（G2 五个 seam） | **5/5 已核验** | 源码直读 + 实机面板验证；缺口（归档/跨设备审批/节点心跳）由 Roam 自建，见 `docs/dsh-verification.md` |
| PostgreSQL 集成测试 | **已验证（6/6）** | `npm run test:db`：真实库上跑迁移幂等、PgDocumentStore CRUD/租户隔离/版本冲突、事务回滚、outbox 唯一约束、幂等记录主键；未配 `DATABASE_URL` 则显式跳过 |
| 多机协同 | **已验证（含双进程实测）** | 两节点共用一个库：任务/治理/版本锁/UI 状态跨节点生效；幂等、输入仲裁、事件全部落库；写请求走 `PgUnitOfWork`（事务内业务+事件同生共死）；**未做**：常驻投递进程、两台物理真机验证 |
| ~~A2A 流式~~ | **已完成** | SSE 绑定落地：5 项单测 + 2 项 HTTP 级测试 |
| BPM 回调验签/重放窗口 | **已完成（HMAC 方案）** | 配 `ROAM_BPM_SECRET` 后强制校验 `x-bpm-signature` + `x-bpm-timestamp`，时间窗默认 300s；Q-06 定了再换协议 |
| 设备证明（ADAS） | **已完成（可插拔）** | `hmacAttestationVerifier` + 默认 noop（一律未证明）；风险分级 fail-closed |
| Vault 租约 | **已完成（逻辑层）** | `redeemLease`：一次性、过期/撤销/受众不匹配各有错误码；只返回 `credentialRef`，未接真实 Vault 适配器 |
| 策略在线判定引擎 | **已完成（子集）** | deny 优先、未命中默认拒绝、条件 AND、通配符；已接入 `/policies/{id}/simulate` |
| 面板交互（点击展开详情） | **已完成** | 点击任务行展开目标/时间/ID，同一时刻只展开一个；`panel.test.mjs` 5 项 |
| npm 发布 | 未做 | token 与 scope 未定 |
| 远端推送 | 暂停 | 用户要求，`origin` 落后本地多个提交 |

## 7. 质量基线（当前实测）

```
npm test                 402 项（402 通过 / 0 跳过，配了本地 PostgreSQL）
npm run test:inventory   386 项 TAP + 关键模块 + 脚本（版本/免重启/热升级/引导层/面板/DB/可达性/生命周期/多机/事务与并发）
npm run gate             PASS（spec 1.1.0）REST 85 / 内部 7 / SSE 2 / WS 1 = 95，29 包，schema 109
npm run typecheck        0 error
npm run version:check    0.1.2（0.x 阶段，各包一致）
npm run no-restart       注册面 8 工具 / 1 钩子 / 3 路由未漂移
```

### 覆盖率（`npm run test:coverage`）

| 指标 | 数值 |
|---|---|
| 语句 | 91.88% |
| 分支 | 76.83% |
| 函数 | 85.66% |

domain 层受"必须先有父资源"影响，仍有部分分支没走到（任务类接口只能由 A2A 建任务后进入）。
补测试时顺带发现并修掉三个真 bug：`getHandler` 返回裸对象导致 7 个 GET 接口 `data: null`；
A2A 任务写 `a2a-task` 而 REST 读 `task`，两边对不上；媒体上传未校验分片是否齐就进扫描。
另外把 `MemoryDocumentStore` 的 createdAt/updatedAt 改成走注入时钟，测试时间不再随真实日期漂移。
第四个：仲裁器对"同 inputId 不同内容"返回 duplicate（200），把客户端缺陷当成幂等重放吞掉了；已改为 `digest_conflict` → 409 `IDEMPOTENCY_CONFLICT`。

## 8. 下一步建议（按价值排序）

1. ~~**G2 真实会话核验**~~：**已完成 5/5**（2026-12-27 源码直读 + 实机面板验证）。
   结论不是"DSH 全都有"：2 项 SUPPORTED、3 项 PARTIAL，缺口（会话归档、跨设备审批、
   节点注册心跳、声明式 Slot）明确由 Roam 自建，逐条写在 `docs/dsh-verification.md`。
2. **PostgreSQL 集成**：起 Docker 后跑 `db:migrate` + 同一套测试，验证 SQL 与事务边界。
3. **面板交互**：从只读升级为可操作（切换绑定、查看详情），这是用户每天看到的那块。
4. A2A 流式（补齐协议面最后一块）。
5. 四个"协议未定"项等标准，不先做。
