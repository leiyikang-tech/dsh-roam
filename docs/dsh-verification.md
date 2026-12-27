# DSH 源码核验表（G2 门禁）

> 由 `tools/dsh-verify` 生成。参考：设计说明书 3.7（DSH 原生扩展点）、12.2（Q-01~Q-04）、11.3（G2 门禁）

> 证据来源：`D:/Users/Ja093188/AppData/Local/DSH Desktop/resources/app.asar`（版本 1.2.41，sha256 `51841695b0028379…`）

**状态**：5/5 已核验，0 待核验，0 阻塞。 G2 通过。

| # | Seam | 状态 | DSH 支持度 | 阻塞契约 | Commit | 符号 | 结论 |
|---:|---|---|---|---|---|---|---|
| 1 | Session Provider（创建/恢复/归档/版本） | VERIFIED | PARTIAL | API-SS-SESSION、API-SS-001 | asar 51841695 | ctx.sessions.create / Session.create / Session.fromRestore / Session.snapshotEvents / SessionHeader.version | 通过：seam 存在且语义明确（create/fromRestore/fork/replay 均有类型声明）；归档无独立 seam，标记为 PARTIAL |
| 2 | 事件流与输入注入通道 | VERIFIED | SUPPORTED | API-SS-STREAM、API-SS-003 | asar 51841695 | ctx.sessionController.follow / observeState / control / projections / wait | 通过：follow 提供开盘快照 + 无洞帧 + 游标续传；并发仲裁由 Roam 承担（已在 packages/kernel/src/arbitration.ts 实现并测试） |
| 3 | 工具拦截点与 Approval/Interaction 扩展 | VERIFIED | PARTIAL | API-MB-003、API-MB-004、API-SG-POLICY-ADMIN | asar 51841695 | ctx.on('tools/pre-execute') / ctx.tools.guard() / tools/execute / ctx.approval | 通过：拦截点与单调否决均存在（PARTIAL：跨设备审批与 digest 需 Roam 自建，已有实现与测试） |
| 4 | Web UI / RPC / Stream 与 UI Slot | VERIFIED | PARTIAL | API-PL-UI | asar 51841695 | ctx.slots.register({ name: 'conversation.composer.dock', order: 20 }) | 通过（5/5）：注册/轮询/点击展开/清理/降级；实机 3 行任务已由用户确认可见 |
| 5 | Desktop Host / Sandbox / PTY 远程执行面 | VERIFIED | PARTIAL | API-RM-FS、API-RM-PTY、API-RM-TELEMETRY | asar 51841695 | ctx.fs / ctx.sandbox / ctx.sandboxPolicy / ctx.subprocess / ctx.terminals | 通过：文件/进程/PTY 均有 seam（PARTIAL：节点注册与心跳无，需 Roam 自建） |

## DSH 支持度缺口（已核验，但需要 Roam 自建）

| Seam | DSH 支持度 | 需自建的契约 |
|---|---|---|
| session-provider | PARTIAL | API-SS-SESSION、API-SS-001 |
| tool-guard-approval | PARTIAL | API-MB-003、API-MB-004、API-SG-POLICY-ADMIN |
| ui-slot | PARTIAL | API-PL-UI |
| host-sandbox-pty | PARTIAL | API-RM-FS、API-RM-PTY、API-RM-TELEMETRY |

## session-provider Session Provider（创建/恢复/归档/版本）

- 责任人：DSH 平台负责人
- 阻塞契约：API-SS-SESSION、API-SS-001
- 阻塞需求：SS-01、SS-02、SS-14
- 必须回答的问题：
  - Session 的创建、恢复、归档、版本查询是否有稳定 Provider seam？签名与错误语义是什么？
    - **答**：有。`ctx.sessions.create(id?, { seed, meta })` 创建并 enter/announce；`Session.create/fromRestore` 做分离式构造与恢复；版本是 `SessionHeader.version`（会话格式版本，配 `SESSION_FORMAT_VERSION` 与逐级迁移包），事件位置是连续 `seq`。错误语义：id 重复抛错、`meta` 必须是无损 JSON、`meta.cwd` 必须绝对路径（存储后端按 cwd 分目录）。**没有独立的 archive seam**：会话从 store 移除靠所属 fiber 释放（dispose 即移除并停止事件通知），持久化由 session-log writer 挂在写句柄上完成。
  - Session Event 是否可持久回放？分页/游标接口是 afterSeq 还是 eventId？保留窗口多长？
    - **答**：可回放。事件日志只追加，`seq = log.length` 是硬约束（连续无洞）；读取用 `snapshotEvents(fromSeq, toSeqExclusive)` / `eventAt(seq)` 或 Host 侧流式 `follow({ lastCommittedSeq })`。**不是 afterSeq/eventId 两种口径，就是 committed seq 一种**。保留窗口不由 DSH 核心裁剪，取决于所挂存储后端；DSH 只保证一份日志内的连续性。
  - Session fork 是否存在？边界语义（上下文、事件、运行态）是什么？
    - **答**：存在。`ctx.sessions.create(id, { seed, meta: { parent, ... } })` 用已有事件做种子实现 replay/fork，`SessionHeader` 记录 lineage，`inheritedEventCount` 精确标出继承前缀；客户端真实调用点是 `ctx.sessions.fork({ sessionId, atSeq, increaseTitle, onCreated })`。边界：只复制 atSeq 之前的事件（上下文=事件前缀），子会话 `ownEvents()` 从继承边界之后算起，**运行态不继承**（新会话没有父会话的 agent 循环/工具执行）。
- 证据：
  - 来源：asar
  - 仓库：file:///D:/Users/Ja093188/AppData/Local/DSH%20Desktop/resources/app.asar
  - 分支：install/1.2.41
  - 安装包 sha256：51841695b0028379eeb07f034c583596102067ca80dd2f17cf8e6be373d777d3
  - 文件：packages/core/session/src/index.ts
  - 符号：ctx.sessions.create / Session.create / Session.fromRestore / Session.snapshotEvents / SessionHeader.version
  - 证据文件：docs/g2/01-session-store.md
  - 运行命令：node tools/g2-scan.mjs "ctx.sessions" "sessions.fork" "Plugin-owned message projections"
  - 结论：通过：seam 存在且语义明确（create/fromRestore/fork/replay 均有类型声明）；归档无独立 seam，标记为 PARTIAL
  - DSH 支持度：PARTIAL
  - 采集时间：2026-12-27T19:12:46Z
  - 复核人：DSH Roam 主线（源码直读，非口头确认）
  - 备注：归档需要 Roam 自己做：控制面保存会话归档状态，DSH 只负责释放。

## session-stream-input 事件流与输入注入通道

- 责任人：DSH 平台负责人
- 阻塞契约：API-SS-STREAM、API-SS-003
- 阻塞需求：SS-04、SS-05、SS-06、SS-08、MB-13
- 必须回答的问题：
  - 事件流是 SSE/WS/内部 Event Bus？是否支持 Last-Event-ID 与断线续传？
    - **答**：两者都有，分工不同：进程内是 Cordis 事件（`session/event`），Host 对外是 Remote stream。`ctx.sessionController.follow(request, signal)` 返回「一份完整开盘快照 + 之后无洞的持久事件帧」，请求里带调用方已持有的 `lastCommittedSeq`——**续传游标是 committed seq，不是 HTTP `Last-Event-ID` 头**；另有 `observeState`（状态替换流）和 `control`（实时控制基线流）。传输载体（SSE/WS）由 Remote 的 stream 模式决定，不是协议层自选。
  - 输入注入走哪个 seam？是否保证同一 Session 内顺序？并发注入的行为是什么？
    - **答**：注入走 agent：`ctx.agents.get(sessionId)?.followup(message)` 排队、`.steer(message)` 插队。同一 Session 内由 agent-loop 串行消费，顺序有保证。**跨端并发仲裁 DSH 不提供**：两个设备同时 followup 时 DSH 只按到达顺序排队，不会告诉你谁先谁后、也不会去重——这正是 Roam `InputArbiter` 存在的理由（Roam 侧实现：会话级锁 + 租约 + inputId 幂等 + arbSeq 单调）。
  - dispatch 结果未知时如何查询（幂等查询接口是否存在）？
    - **答**：有幂等查询，但没有"dispatch 结果查询"这个专名：`ctx.sessionController.projections(request)` 取精确投影，`follow` 从游标重读可重建全部已提交事件；Roam 侧另加 `InputArbiter.get(sessionId, inputId)`，按 inputId 查首次仲裁记录，并对「同 inputId 不同内容」显式返回 409（本轮刚修的 bug）。
- 证据：
  - 来源：asar
  - 仓库：file:///D:/Users/Ja093188/AppData/Local/DSH%20Desktop/resources/app.asar
  - 分支：install/1.2.41
  - 安装包 sha256：51841695b0028379eeb07f034c583596102067ca80dd2f17cf8e6be373d777d3
  - 文件：packages/api/session-controller/src/index.ts
  - 符号：ctx.sessionController.follow / observeState / control / projections / wait
  - 证据文件：docs/g2/02-session-events.md
  - 运行命令：node tools/g2-scan.mjs "@Remote({ mode: 'stream' })" "lastCommittedSeq" "agent.followup"
  - 结论：通过：follow 提供开盘快照 + 无洞帧 + 游标续传；并发仲裁由 Roam 承担（已在 packages/kernel/src/arbitration.ts 实现并测试）
  - DSH 支持度：SUPPORTED
  - 采集时间：2026-12-27T19:12:46Z
  - 复核人：DSH Roam 主线（源码直读，非口头确认）
  - 备注：契约 API-SS-STREAM 的传输层可以照 DSH 的 follow 语义实现；输入仲裁继续由 Roam 控制面负责。

## tool-guard-approval 工具拦截点与 Approval/Interaction 扩展

- 责任人：DSH 平台负责人 + 安全架构师
- 阻塞契约：API-MB-003、API-MB-004、API-SG-POLICY-ADMIN
- 阻塞需求：MB-07、MB-08、SG-05、SG-09、SG-12
- 必须回答的问题：
  - tools/pre-execute 类拦截点是否支持单调策略与自定义判定（委托/策略/风险）？
    - **答**：支持，而且分了两层：`ctx.on('tools/pre-execute', (exec, next) => PreToolDecision)` 是可重排的水位策略层（返回 allow/deny/ask）；`ctx.tools.guard()` 是单调最终否决层（任何 guard 拒绝就拒绝，不受后续策略影响）；`tools/execute` 包住分发生命周期（超时/重试/指标，只能替换 `exec.signal`），`tools/post-execute` 改结果，`tools/result` 只观测不可改。自定义判定（委托/策略/风险）写在水位层里即可。
  - Approval/Interaction 是否支持跨设备持久等待、过期与幂等响应？
    - **答**：**不支持跨设备**。`ctx.approval` 是"一次性权限决定"，走 `approval/request` 水位；应答方是监听者（例如 ACP 桥），**没有应答者时 fail closed 为 `unavailable`**。它没有持久化、没有过期、没有幂等响应——这些必须由 Roam 控制面提供（`API-MB-003/004` 的交互即为此设计：服务端存 PENDING/APPROVED/EXPIRED + nonce 防重放 + requestVersion 乐观并发）。
  - 能否在工具执行前取得稳定的操作摘要（operation digest）用于绑定授权？
    - **答**：能拿到稳定摘要的**原料**，但不是现成字段：pre-execute 的入参是完整 `ToolExecution`（工具名 + 参数 + signal），对「工具名 + 规范化参数」做摘要即得 operation digest。DSH 不内建 digest 字段，所以 Roam 自己算并在授权里绑定（这是我们 `signBpmPayload`/digest 校验的意义）。
- 证据：
  - 来源：asar
  - 仓库：file:///D:/Users/Ja093188/AppData/Local/DSH%20Desktop/resources/app.asar
  - 分支：install/1.2.41
  - 安装包 sha256：51841695b0028379eeb07f034c583596102067ca80dd2f17cf8e6be373d777d3
  - 文件：packages/core/tools/src/index.ts
  - 符号：ctx.on('tools/pre-execute') / ctx.tools.guard() / tools/execute / ctx.approval
  - 证据文件：docs/g2/03-tools-policy.md
  - 运行命令：node tools/g2-scan.mjs "tools/pre-execute" "ctx.tools.guard()" "approval/request"
  - 结论：通过：拦截点与单调否决均存在（PARTIAL：跨设备审批与 digest 需 Roam 自建，已有实现与测试）
  - DSH 支持度：PARTIAL
  - 采集时间：2026-12-27T19:12:46Z
  - 复核人：DSH Roam 主线（源码直读，非口头确认）
  - 备注：不要把 API-MB-003/004 说成 DSH 能力：DSH 只有一次性进程内审批。

## ui-slot Web UI / RPC / Stream 与 UI Slot

- 责任人：DSH 前端负责人
- 阻塞契约：API-PL-UI
- 阻塞需求：PL-10、PL-11、PL-12、PL-13、MB-20
- 必须回答的问题：
  - UI Slot 是否允许第三方声明式组件（无脚本）？支持哪些渲染约束？
    - **答**：不允许声明式（无脚本）组件。客户端插件是浏览器 JS 模块，`apply(ctx)` 里 `ctx.slots.register(...)` 注册 React 组件；插槽名是 `SlotMap` 的强类型键（如 `conversation.composer.dock`、`conversation.chat.markdown.fence`），约束的是挂载点、顺序、props 形状与清理，不是 UI 描述语言。实机已验证：本仓库 Roam 面板挂在 `conversation.composer.dock`，渲染 3 行任务、5 秒轮询、点击展开。
  - 跨端（Desktop/Web/Mobile）是否能共享同一份 UI State 定义？
    - **答**：DSH 没有共享 UI State 的 seam。每端插件各自持有自己的状态；跨端共享要由控制面承载——Roam 的 `PATCH /sessions/{sessionId}/ui-state`（API-PL-UI）就是为此存在，属我方契约。
  - 动态布局的持久化位置与版本语义是什么？
    - **答**：DSH 不管持久化。Roam 侧存 `session_ui_state` 文档，用 `version` + `expectedVersion` 做乐观并发，冲突返回 409；布局版本号随文档走，不依赖客户端本地存储。
- 证据：
  - 来源：asar
  - 仓库：file:///D:/Users/Ja093188/AppData/Local/DSH%20Desktop/resources/app.asar
  - 分支：install/1.2.41
  - 安装包 sha256：51841695b0028379eeb07f034c583596102067ca80dd2f17cf8e6be373d777d3
  - 文件：plugins/dsh-roam/client.js
  - 符号：ctx.slots.register({ name: 'conversation.composer.dock', order: 20 })
  - 证据文件：plugins/dsh-roam/test/panel.test.mjs
  - 运行命令：node --experimental-strip-types --test plugins/dsh-roam/test/panel.test.mjs
  - 结论：通过（5/5）：注册/轮询/点击展开/清理/降级；实机 3 行任务已由用户确认可见
  - DSH 支持度：PARTIAL
  - 采集时间：2026-12-27T19:12:46Z
  - 复核人：DSH Roam 主线（实机 + 单测双证据）
  - 备注：声明式与跨端 UI State 都由 Roam 自己承担，别写进 DSH 能力清单。

## host-sandbox-pty Desktop Host / Sandbox / PTY 远程执行面

- 责任人：DSH 平台负责人 + 运维
- 阻塞契约：API-RM-FS、API-RM-PTY、API-RM-TELEMETRY
- 阻塞需求：RM-02、RM-06、RM-07、RM-11
- 必须回答的问题：
  - Desktop Host 是否可作为常驻节点注册并上报心跳（不依赖窗口生命周期）？
    - **答**：**没有常驻节点注册与心跳**。Host 就是 Electron 主进程里跑的 `dsh web` 服务，生命周期绑定桌面窗口；源码里搜不到 host registration / heartbeat 这类 seam（命中的 heartbeat 属于第三方 SDK）。所以「不依赖窗口生命周期的常驻节点」必须由 Roam 自建——控制面的 `hosts` 资源 + 心跳即为此存在。
  - Sandbox 的边界（文件根、进程、网络）是什么？PTY 是否受同一沙箱约束？
    - **答**：文件与进程有明确 seam：`ctx.fs`（Filesystem provider seam）+ `fs-sandbox` 决定可写根，`ctx.sandbox`（Process-sandbox seam）约束子进程，`ctx.sandboxPolicy` 是策略落点，`ctx.subprocess` 是子进程 seam。**网络没有独立 seam**：沙箱只管文件根与进程，网络访问不由 DSH 拦截。PTY 走 `ctx.terminals`（Persistent PTY session registry），与 bash 执行共用同一 sandbox 策略链路（`bash-sandbox` / `terminal-bash` 是同一执行面的两个入口），但没有"PTY 专属网络隔离"。
  - 远程文件读写与 PTY 是否已有 Provider seam，或必须新增 Host Agent？
    - **答**：有 Provider seam，不必新造 Host Agent：文件用 `ctx.fs`，PTY 用 `ctx.terminals`，子进程用 `ctx.subprocess`，远程场景已有 `sandbox-ssh` / `subprocess-ssh` 两个包可复用。缺的是"节点注册 + 心跳 + 跨节点路由"这一层，属 Roam 控制面职责。
- 证据：
  - 来源：asar
  - 仓库：file:///D:/Users/Ja093188/AppData/Local/DSH%20Desktop/resources/app.asar
  - 分支：install/1.2.41
  - 安装包 sha256：51841695b0028379eeb07f034c583596102067ca80dd2f17cf8e6be373d777d3
  - 文件：packages/shell/pwsh-sandbox/src/index.ts
  - 符号：ctx.fs / ctx.sandbox / ctx.sandboxPolicy / ctx.subprocess / ctx.terminals
  - 证据文件：docs/g2/04-approval-sandbox-pty.md
  - 运行命令：node tools/g2-scan.mjs "Process-sandbox seam" "Persistent PTY session registry" "heartbeat"
  - 结论：通过：文件/进程/PTY 均有 seam（PARTIAL：节点注册与心跳无，需 Roam 自建）
  - DSH 支持度：PARTIAL
  - 采集时间：2026-12-27T19:12:46Z
  - 复核人：DSH Roam 主线（源码直读，非口头确认）
  - 备注：网络隔离不要承诺为 DSH 能力；远程执行面靠 sandbox-ssh / subprocess-ssh 复用。

