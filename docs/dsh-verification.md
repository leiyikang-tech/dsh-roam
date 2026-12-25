# DSH 源码核验表（G2 门禁）

> 由 `tools/dsh-verify` 生成。参考：设计说明书 3.7（DSH 原生扩展点）、12.2（Q-01~Q-04）、11.3（G2 门禁）

**状态**：0/5 已核验，5 待核验，0 阻塞。 **未通过 G2，相关契约只能写端口与 Fake。**

| # | Seam | 状态 | 阻塞契约 | 责任人 | Commit | 符号 | 结论 |
|---:|---|---|---|---|---|---|---|
| 1 | Session Provider（创建/恢复/归档/版本） | PENDING | API-SS-SESSION、API-SS-001 | DSH 平台负责人 | — | — | — |
| 2 | 事件流与输入注入通道 | PENDING | API-SS-STREAM、API-SS-003 | DSH 平台负责人 | — | — | — |
| 3 | 工具拦截点与 Approval/Interaction 扩展 | PENDING | API-MB-003、API-MB-004、API-SG-POLICY-ADMIN | DSH 平台负责人 + 安全架构师 | — | — | — |
| 4 | Web UI / RPC / Stream 与 UI Slot | PENDING | API-PL-UI | DSH 前端负责人 | — | — | — |
| 5 | Desktop Host / Sandbox / PTY 远程执行面 | PENDING | API-RM-FS、API-RM-PTY、API-RM-TELEMETRY | DSH 平台负责人 + 运维 | — | — | — |

## session-provider Session Provider（创建/恢复/归档/版本）

- 责任人：DSH 平台负责人
- 阻塞契约：API-SS-SESSION、API-SS-001
- 阻塞需求：SS-01、SS-02、SS-14
- 必须回答的问题：
  - Session 的创建、恢复、归档、版本查询是否有稳定 Provider seam？签名与错误语义是什么？
  - Session Event 是否可持久回放？分页/游标接口是 afterSeq 还是 eventId？保留窗口多长？
  - Session fork 是否存在？边界语义（上下文、事件、运行态）是什么？
- 证据：
  - 仓库：（待填）
  - 分支：（待填）
  - Commit：（待填）
  - 文件：（待填）
  - 符号：（待填）
  - 测试文件：（待填）
  - 运行命令：（待填）
  - 结论：（待填）
  - 采集时间：（待填）
  - 复核人：（待填）

## session-stream-input 事件流与输入注入通道

- 责任人：DSH 平台负责人
- 阻塞契约：API-SS-STREAM、API-SS-003
- 阻塞需求：SS-04、SS-05、SS-06、SS-08、MB-13
- 必须回答的问题：
  - 事件流是 SSE/WS/内部 Event Bus？是否支持 Last-Event-ID 与断线续传？
  - 输入注入走哪个 seam？是否保证同一 Session 内顺序？并发注入的行为是什么？
  - dispatch 结果未知时如何查询（幂等查询接口是否存在）？
- 证据：
  - 仓库：（待填）
  - 分支：（待填）
  - Commit：（待填）
  - 文件：（待填）
  - 符号：（待填）
  - 测试文件：（待填）
  - 运行命令：（待填）
  - 结论：（待填）
  - 采集时间：（待填）
  - 复核人：（待填）

## tool-guard-approval 工具拦截点与 Approval/Interaction 扩展

- 责任人：DSH 平台负责人 + 安全架构师
- 阻塞契约：API-MB-003、API-MB-004、API-SG-POLICY-ADMIN
- 阻塞需求：MB-07、MB-08、SG-05、SG-09、SG-12
- 必须回答的问题：
  - tools/pre-execute 类拦截点是否支持单调策略与自定义判定（委托/策略/风险）？
  - Approval/Interaction 是否支持跨设备持久等待、过期与幂等响应？
  - 能否在工具执行前取得稳定的操作摘要（operation digest）用于绑定授权？
- 证据：
  - 仓库：（待填）
  - 分支：（待填）
  - Commit：（待填）
  - 文件：（待填）
  - 符号：（待填）
  - 测试文件：（待填）
  - 运行命令：（待填）
  - 结论：（待填）
  - 采集时间：（待填）
  - 复核人：（待填）

## ui-slot Web UI / RPC / Stream 与 UI Slot

- 责任人：DSH 前端负责人
- 阻塞契约：API-PL-UI
- 阻塞需求：PL-10、PL-11、PL-12、PL-13、MB-20
- 必须回答的问题：
  - UI Slot 是否允许第三方声明式组件（无脚本）？支持哪些渲染约束？
  - 跨端（Desktop/Web/Mobile）是否能共享同一份 UI State 定义？
  - 动态布局的持久化位置与版本语义是什么？
- 证据：
  - 仓库：（待填）
  - 分支：（待填）
  - Commit：（待填）
  - 文件：（待填）
  - 符号：（待填）
  - 测试文件：（待填）
  - 运行命令：（待填）
  - 结论：（待填）
  - 采集时间：（待填）
  - 复核人：（待填）

## host-sandbox-pty Desktop Host / Sandbox / PTY 远程执行面

- 责任人：DSH 平台负责人 + 运维
- 阻塞契约：API-RM-FS、API-RM-PTY、API-RM-TELEMETRY
- 阻塞需求：RM-02、RM-06、RM-07、RM-11
- 必须回答的问题：
  - Desktop Host 是否可作为常驻节点注册并上报心跳（不依赖窗口生命周期）？
  - Sandbox 的边界（文件根、进程、网络）是什么？PTY 是否受同一沙箱约束？
  - 远程文件读写与 PTY 是否已有 Provider seam，或必须新增 Host Agent？
- 证据：
  - 仓库：（待填）
  - 分支：（待填）
  - Commit：（待填）
  - 文件：（待填）
  - 符号：（待填）
  - 测试文件：（待填）
  - 运行命令：（待填）
  - 结论：（待填）
  - 采集时间：（待填）
  - 复核人：（待填）

