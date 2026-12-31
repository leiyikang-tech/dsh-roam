# 市场扫描：DSH 生态里有没有 Roam 这类插件（2026-12-27）

> ⚠️ **历史快照（2026-12-27）**：生态里的同类插件扫描。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

数据源：
- 官方 catalog：`plugin_manager list_bundles` → 42 条（其中 27 条 `@deepseek-ai/*` 官方 bundle）
- 社区市场：dshmarket 1.85.1 的注册表 `https://awesome-dsh-plugin.com/plugins.json`
  → 17,665 条索引（含非插件 npm 包），字段 `name / owner / url / page / category / description{en,zh}`

## 1. 同名情况：没有同物

| 名字 | 是什么 | 与 Roam 的关系 |
|---|---|---|
| `dsh-roam-planner` | 行程工作台，`roam_*` 工具起草/审阅/采用行程 | **同名不同域**（旅游），工具前缀撞了 |
| `roam-plugins#dsh` | 通过 Roam 官方 MCP 连到 Roam 虚拟办公室 | 同名不同域（Roam Research/办公） |

结论：没有叫 dsh-roam 的任务板/接续类插件。我们若要进市场，**名字里的 roam 会造成检索混淆**，
建议上架名用 `dsh-roam`，描述首句就写明「跨设备任务接续与治理」，不要只说"任务板"。

## 2. 官方 catalog：没有任务板/接续类

42 条里最接近的只有 `@xiangyixie/dsh-superagent`（长周期自主执行、重启后可继续，但是工单化编码智能体，
不是任务板）与 `dsh-workbench-project-console`（项目总控台，偏展示）。

## 3. 社区近似者，分三类

### A. 任务板 / 看板（UI 强，治理弱）

| 插件 | 差异点 |
|---|---|
| `dph-taskboard` | 侧边栏四列看板，拖拽会话到待办/进行中/评审/完成，回收站可恢复 |
| `dsh-task-board` | 左右双入口看板、周报复制、JSON 文件同步 |
| `dsh-today-taskboard` | 可拖动缩放的今日任务栏，按任务估算 token；**自述 HTTP 路由未接 DSH 准入** |
| `dsh-dailyboard` | 日历/周视图/24 小时时间轴，功能最全 |
| `dsh-task-console` | 把页面翻成玻璃任务台 + 无限画布 |
| `dsh-attention-board` | 会话头部胶囊：几个会话在等你；**自述 HTTP 路由无访问检查** |
| `dsh-bot-board` | DS Bot 团队的只读看板 |

共同点：**数据纯本地、单机、没有跨设备**，也没有状态机与审计；多数写 JSON 或 localStorage。

### B. 会话续跑（补的是"中断"，不是"跨设备"）

`dsh-auto-continue`（网络/崩溃后自动发"继续"）、`dsh-client-resume-button`（模型选择器左边加"继续"）、
`dsh-loop-continue`（轮次提前结束就再推一步）。

这类解决"同一台机器、同一个会话断掉"，不解决"换一台设备接着干"。

### C. 跨设备 / 多机（真正的近邻）

| 插件 | 说明 | 与 Roam 的差别 |
|---|---|---|
| **`dsh-peer`** | 多台 DSH 连成一张网：悬浮状态球、跨设备会话对话、任务归属路由、共享台账、SSH 派活 | **正面重叠**。但它是点对点/SSH 派活，没有契约化的控制面、没有 95 项操作、没有幂等与审计 |
| `dsh-chatroom` | 局域网多人 + 多个 agent 的群聊房间 | 协作聊天，不是任务状态 |
| `dsh-tweakeroo` | 含局域网访问 + 二维码跨端同步 | 设置面板附带能力 |
| `dsh-superagent` | 工单化长周期执行，重启后可继续 | 单机、无跨设备 |

## 4. 我们的位置：稀缺组合，但短板明显

| 维度 | 市场现状 | DSH Roam 现状 |
|---|---|---|
| 任务状态机 + 守卫（WAITING 时拦副作用工具） | 没有同类 | **有**（`tools/pre-execute` 已实现） |
| 契约化控制面（95 操作 / 29 契约 / 门禁 / 幂等 / 审计） | 没有同类 | **有**（178 项测试） |
| 跨设备 | `dsh-peer` 用点对点 + SSH | 有设计（Host/控制面 + 租约/委托），未联调 |
| 界面 | 上述看板类全部有面板 | **没有**（只有工具卡片） |
| 分发 | 都在 npm / market 上架 | 只有 tarball，未上架 |

## 5. 三个可执行结论

1. **定位不要写成"任务板"**：那一格有 7 个成熟插件，拼 UI 我们输。写成「跨设备任务接续 + 治理
   （状态机 / 审批 / 审计 / 守卫）」，才是空档。
2. **`dsh-peer` 是唯一正面对手**，它的弱点是"点对点 + SSH"，没有租户、没有契约、没有审计。
   我们的控制面正好补这一块；但要在它之前先把「面板」补上，否则用户看不到。
3. **上架前要解决两件事**：npm 发布（改名去掉 `@local/`）+ 一个能看的 UI 槽位（`conversation.composer.dock`）。

## 6. 顺带发现：生态里的安全缺口

至少三个插件在描述里自己声明「HTTP 路由未接入 DSH 的访问检查」（`dsh-today-taskboard`、
`dsh-attention-board`、`dsh-screen-pet`）。对比之下，本插件的 HTTP 面在宿主 401 之后才可达，
且只读——这一点可以写进 README 当作差异点。
