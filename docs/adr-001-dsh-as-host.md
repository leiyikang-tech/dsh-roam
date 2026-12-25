# ADR-001：DSH 是 Host 节点，不是 Roam 控制面

- 状态：已接受（2026-12-25）
- 影响：dsh-roam 插件形态、S1 数据层、部署方案
- 依据：本机安装的 DSH 0.2.2-rc.5（Desktop，`app.asar`）包清单与运行事实

## 1. 问题

DSH 自己就在跑 HTTP 服务（本 GUI 的地址是 `http://127.0.0.1:54449`），还带鉴权 RPC、SSE、stdio JSON-RPC。
既然 DSH 能当服务端，Roam 的控制面（Workspace / 资源 / ACL / 设备 / 通知 / 审计，95 项契约）能不能直接住在 DSH 里，省掉一个独立服务？

## 2. 事实（本机安装版本可查）

| 能力 | 证据（包描述，`packages.md` 由 manifest 生成） |
|---|---|
| 浏览器面 + HTTP 服务 | `dsh-web-app`：frontend dist serving、URL line |
| 鉴权 RPC 传输 | `dsh-client-connection`：Authenticated RPC transport and generation lifecycle |
| Host 侧 RPC 分发 | `dsh-api-gateway`：Typert Remote Host dispatcher and Client API endpoint |
| 会话远程控制 | `dsh-api-session-controller`：Session Remote commands, cold reads, live control transport |
| 远程访问控制 | `dsh-api-remote-access`：Method-level Remote access control for non-owner Peers |
| 进程外服务端 | `dsh-acp`（JSON-RPC stdio）、`dsh-sdk-jsonrpc-server`（stdio JSON-RPC） |
| 会话持久化 | `dsh-session-persistence-jsonl`：JSONL 后端 |

结论：**"DSH 不能当服务端"是错的。** 它已经是服务端，而且同时有 HTTP、RPC、SSE 和 stdio 四种面。

## 3. 但它服务的是"自己"

上表每一项都以**单机、单 profile、单 owner** 为前提：

1. **绑定地址**：本机 GUI 在 `127.0.0.1`。能否对外监听、如何做 TLS 与账号体系，未在本机验证，包清单里也只有一个 `api-remote-access`（Peer 级），没有租户级鉴权。
2. **事实源是本机文件**：Session 是 JSONL 文件，单写者。多副本、跨机共享、迁移都要额外做。
3. **协议不是公开契约**：Typert Remote 的方法名与版本随 dsh 走；Roam 的 95 项 REST 契约要求版本冻结 + 快照门禁，两者节奏不同。
4. **进程即生命周期**：DSH 重启 = Roam 控制面重启；企业侧要求控制面在 DSH 升级、Desktop 关机、用户换机时继续服务。
5. **没有多租户/ACL**：Roam 的 Principal、Workspace、资源授权、审计是控制面的核心职责，DSH 的 `authorization` 是面向本机用户的。
6. **集成面在外部**：ADAS 设备证明、BPM 回调验签、Vault lease，都需要一个能对外暴露稳定回调地址的常驻服务。

## 4. 决策

**DSH 定位为 Roam 的 Host 节点（执行面），不是控制面。** 同时承认两种部署模式，共用一个契约：

| | 模式 L：嵌入式（本地） | 模式 S：独立服务（企业） |
|---|---|---|
| 谁提供 API | DSH 自己（插件即服务端） | 独立进程（Fastify + PostgreSQL） |
| 适用 | 单人、单机、离线、演示 | 多租户、移动端、BPM/Vault/ADAS、HA |
| 数据 | `DSH_HOME/roam-ledger`（当前实现） | PostgreSQL（`db/migrations`） |
| 插件角色 | 就是全部 | 适配器：把本机事实上报/下发 |
| 现状 | ✅ 已实现（v0.2.0） | 🚧 仓库中有 API 骨架与表结构 |

插件因此在两种模式下都是同一个：**它只负责"进程内才知道的事"**（Session、工具拦截、审批、UI 槽位、本机任务账本），控制面负责"跨进程才知道的事"（租户、权限、设备、通知、审计）。

## 5. 为什么不干脆只做模式 L

单人使用时模式 L 更简单，但一旦出现下列任一需求就必须有控制面：第二台设备要看同一批任务、手机上要收审批推送、企业要按部门隔离、要留审计、要在 DSH 挂掉时继续排队。这些都不是"再加一个插件"能解决的，因为插件随 DSH 进程生死。

反过来，只做模式 S 也不行：Session 事件、工具拦截、审批都发生在 DSH 进程内，进程外的服务看不到，只能靠插件上报——这正是模式 S 里插件仍不可少的原因。

## 6. 什么情况下会推翻这个决策

如果 DSH 后续提供：多租户鉴权 + 可对外监听的稳定 HTTP 面 + 共享存储 + 与 dsh 版本解耦的公开契约，那么模式 L 可以吞掉模式 S 的小型场景，本 ADR 需要重写。当前版本不具备这四项中的任何一项的完整形态（第 2 节已列证据）。

## 7. 落地影响

- 插件 v0.2.0 增加会话绑定（`roam_task_bind` / `roam_task_current`）：**绑定关系属于"进程内的知识"**，正好是插件该管的部分。
- S1 第一步把账本换成 PostgreSQL 仓储：模式 S 需要，模式 L 可继续用文件（同一接口两种实现）。
- 契约不变：两种模式对外都是那 95 项操作，只是 Host 不同。
