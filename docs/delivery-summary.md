# 交付说明：D1–D10 到底能干什么

> 由 `node tools/delivery-summary.mjs` 生成。每一条都指向真实存在的检查工具；
> 工具不存在或没在 verify-all 里跑，这份文件就生成不出来。

**17** 项能力，**17** 项「能演示 + 有自动检查」。

## 一张表

| | 能力 | 状态 | 限制 |
|---|---|---|---|
| D1/D3 | 项目容器与成员邀请 | ✅ 能用 | — |
| D4 | 角色与权限矩阵 | ✅ 能用 | — |
| D2 | 配置文档与插件注入 | ✅ 能用 | preset 的"注入到 DSH 会话"需要 DSH 桌面端配合，属手工验收项（11.x） |
| D7 | 资产库与配额版本 | ✅ 能用 | — |
| D8 | 动态流与通知 | ✅ 能用 | 推送是通用 HTTP webhook（带 HMAC 签名）；钉钉/企微的机器人地址直接填即可，不做各家的消息卡片适配 |
| D5 | 计划项 | ✅ 能用 | 计划项挂在任务上，不做独立甘特排期 |
| D6 | 分享与多人协作 | ✅ 能用 | 分享默认只读；可开协作链接留言（昵称 + 每链接每小时 30 条配额），但仍是「留言 + 刷新」，不做实时协同编辑 |
| D10 | 治理与成本归集 | ✅ 能用 | 只上传 token 计数，不上传提问内容（按用户要求） |
| P1 | 项目上下文（指令 / 记忆 / 钉住） | ✅ 能用 | preset 包能把记忆与钉住带进 Host，但需要重启 DSH；插件没有系统提示注入的钩子 |
| P2 | 线程视图（进度 / 步骤 / 静默 / 消掉） | ✅ 能用 | — |
| P3 | 线程模型策略（same / orchestrator / 白名单） | ✅ 能用 | 没有模型可用性数据源，列表不做假过滤 |
| P4 | Pull requests 唤醒（带额度与安全边界） | ✅ 能用 | 轮询由 agent/脚本触发，服务端不内置定时器 |
| P5 | 生成物与自定义视图 | ✅ 能用 | widget 不带 allow-same-origin，拿不到页面身份（刻意的） |
| P6 | 机器与项目默认 | ✅ 能用 | — |
| P7 | Agent 工具（6 个）与结论提示 | ✅ 能用 | 没有系统提示注入：靠工具主动读 + preset 导出（需重启） |
| — | 任务生命周期 / 断点续跑 / 无人值守 | ✅ 能用 | — |
| — | 断网与慢网 | ✅ 能用 | — |

## D1/D3 项目容器与成员邀请

- **能演示**：打开 `/projects-ui` → 新建项目、建空间、发邀请链接、用链接申请加入、管理员批准/拒绝、直接加人
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/project.test.ts`

## D4 角色与权限矩阵

- **能演示**：成员表显示角色；非 admin 删项目/改预算/审批邀请一律 403（页面与接口都拦）
- **怎么验**：`node apps/roam-api/test/project.test.ts`、`node packages/domain/test/domain.test.ts`

## D2 配置文档与插件注入

- **能演示**：项目页「配置」：改项目指令、挂 skills、导出 preset 文件；改动落库并能回读
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/project.test.ts`
- **限制**：preset 的"注入到 DSH 会话"需要 DSH 桌面端配合，属手工验收项（11.x）

## D7 资产库与配额版本

- **能演示**：项目页「上传」：单文件 ≤1 MiB、每人配额、版本号自增、列表可下载
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/assets.test.ts`

## D8 动态流与通知

- **能演示**：项目页「动态」看谁做了什么；顶栏「通知 N」红点、展开、标已读；配置里配出站 webhook，通知直接推到钉钉/企微/自建地址
- **怎么验**：`node apps/roam-api/test/project.test.ts`、`node apps/roam-api/test/push.test.ts`、`node tools/ui-tour.mjs`
- **限制**：推送是通用 HTTP webhook（带 HMAC 签名）；钉钉/企微的机器人地址直接填即可，不做各家的消息卡片适配

## D5 计划项

- **能演示**：项目页把任务加进计划、给计划项写标题、按顺序展示
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/project.test.ts`
- **限制**：计划项挂在任务上，不做独立甘特排期

## D6 分享与多人协作

- **能演示**：生成只读分享链接 `/share/:token`（零按钮零输入）；可另开「允许评论」的协作链接，外人在页面上留言（SSE 实时推给同一条链接的其他人）；多人接力包 + 跨机去重演练
- **怎么验**：`node tools/ui-tour-share.mjs`、`node tools/relay-drill.mjs`、`node tools/dedupe-drill.mjs`
- **限制**：分享默认只读；可开协作链接留言（昵称 + 每链接每小时 30 条配额），但仍是「留言 + 刷新」，不做实时协同编辑

## D10 治理与成本归集

- **能演示**：项目页成本表（按人/按任务/占比）、14 天趋势柱、预算面板（月度/单任务/强制刹车）、触发后 422 + 页面写明原因、刹车记录可查
- **怎么验**：`node apps/roam-api/test/usage.test.ts`、`node tools/budget-drill.mjs`、`node tools/ui-tour.mjs`
- **限制**：只上传 token 计数，不上传提问内容（按用户要求）

## P1 项目上下文（指令 / 记忆 / 钉住）

- **能演示**：项目页「上下文」：记一条记忆、钉一个文件、展开「看 agent 会读到的那段文字」——预览里写明记忆不是授权
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/project-context.test.ts`
- **限制**：preset 包能把记忆与钉住带进 Host，但需要重启 DSH；插件没有系统提示注入的钩子

## P2 线程视图（进度 / 步骤 / 静默 / 消掉）

- **能演示**：看板卡片显示一行进度、步骤 N/M、安静 N 分钟、等你判断；卡片上有「消掉/恢复」
- **怎么验**：`node tools/ui-tour-board.mjs`、`node apps/roam-api/test/thread.test.ts`

## P3 线程模型策略（same / orchestrator / 白名单）

- **能演示**：项目页「线程模型」选模式与允许的模型；不在白名单的模型建任务时被拒
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/thread-model.test.ts`
- **限制**：没有模型可用性数据源，列表不做假过滤

## P4 Pull requests 唤醒（带额度与安全边界）

- **能演示**：项目页「Pull requests」贴 repo#编号；检查失败/冲突/评审时唤醒线程，唤醒文本不含评论正文
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/pull-requests.test.ts`
- **限制**：轮询由 agent/脚本触发，服务端不内置定时器

## P5 生成物与自定义视图

- **能演示**：项目页「生成物」：文档/看板直接看，widget 只在沙箱 iframe 里跑；最多 12 个自定义视图
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/artifacts.test.ts`
- **限制**：widget 不带 allow-same-origin，拿不到页面身份（刻意的）

## P6 机器与项目默认

- **能演示**：项目页勾选可跑任务的机器（没勾的会被拒）；租户默认设置新建项目时复制，显式填的不被覆盖
- **怎么验**：`node tools/ui-tour.mjs`、`node apps/roam-api/test/machines.test.ts`、`node apps/roam-api/test/defaults.test.ts`

## P7 Agent 工具（6 个）与结论提示

- **能演示**：插件 17 个工具：读简报、写进度、记/改记忆、钉文件、看生成物；线程停下时工具返回 settle（问题 + 三个选项）
- **怎么验**：`node plugins/dsh-roam/test/fusion-tools.test.mjs`、`node tools/ui-tour-board.mjs`
- **限制**：没有系统提示注入：靠工具主动读 + preset 导出（需重启）

## 任务生命周期 / 断点续跑 / 无人值守

- **能演示**：看板 10 个操作巡检；断点续跑、接力包、无人值守、预算刹车、跨机去重五个演练
- **怎么验**：`node tools/ui-tour-board.mjs`、`node tools/continuity-drill.mjs`、`node tools/unattended-drill.mjs`

## 断网与慢网

- **能演示**：拦掉 `/api/roam/*` 后：看板给 toast 且不清空已有内容；项目页顶部横幅；恢复后自愈
- **怎么验**：`node tools/offline-check.mjs`

## 一条命令看全部

```
node tools/verify-all.mjs        # 全部检查（约 145 秒）
node tools/verify-all.mjs --fast # 跳过最慢的核心单测
```

## 还不能做的

- **外部推送**：站内通知不外发钉钉/企微（要测试群机器人地址）；
- **在线协同编辑**：分享是只读快照；
- **真机跨设备**：跨机去重与接力只有演练脚本，没有两台真机对照（手工验收 2.x/13.x）。