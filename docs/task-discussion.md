# 任务讨论版（每个任务一条只追加的时间线）

看板回答"这件事到哪一步了"，讨论版回答"这件事为什么变成现在这样"。
一个任务的反馈来自多个渠道（DSH 会话、A2A 对端、看板网页、脚本），以前只能塞进"最近说明"一个字段，
后一条覆盖前一条——谁在什么时候说了什么、哪条被谁改了，全丢。现在改成**只追加**。

## 数据形状

每条讨论是一个独立文档（集合 `task_discussion`，前缀 `tdis`）：

| 字段 | 含义 |
|---|---|
| `entryId` | 条目 id，回复/更正时用它 |
| `taskId` | 属于哪个任务 |
| `seq` | 同任务内递增（从 1 开始），保证任何一端读到的顺序一致 |
| `kind` | `comment / update / feedback / decision / retract` |
| `body` | 正文，最多 4000 字 |
| `author` | 谁写的（principal） |
| `deviceId` | 在哪台设备写的 |
| `source` | 哪个渠道来的：`dsh` / `a2a` / `api` |
| `taskVersion` / `taskState` | 写下这条时任务的版本与状态 |
| `replyTo` | 可选：回应或更正哪一条 |
| `createdAt` | 时间 |

**没有"编辑"接口**。改口的方式是再写一条 + `replyTo` 指回原条目，原条目永久保留。
理由：多端协作时，"谁改了什么"比"当前最新说法"更重要，能回放才有责任。

## REST

```http
POST /api/roam/v1/tasks/{taskId}/discussion
{ "body": "...", "kind": "comment", "source": "api", "replyTo": "tdis_xxx" }

GET  /api/roam/v1/tasks/{taskId}/discussion?limit=50
```

写权限 `task.write`，读权限 `task.read`；任务不存在返回 404（不写孤儿条目）。
契约：`API-TS-BOARD`，总操作数 94（REST）/ 104（含内部与流式）。

## DSH 工具

| 工具 | 作用 |
|---|---|
| `roam_task_discuss` | 给任务追加一条（渠道记为 `dsh`，作者与设备自动带上） |
| `roam_task_thread` | 读任务时间线，按 `seq` 升序渲染 |

## A2A：对端消息自动入线

对端 `SendMessage` 发来的正文，会以 `source=a2a` 自动追加到对应任务的讨论里，
`author`/`deviceId` 来自请求头。这样"对端在 A2A 里说了什么"和"本机在会话里说了什么"
出现在同一条时间线上，而不是散在两个系统里。

## 实测（0.1.30，真实控制面）

```
任务：task_dc5139e086014ddf9b5c ｜ 讨论版演示：三方反馈同一个任务
#1 → 201 seq=1 source=dsh author=dsh:desktop:JA093188@DEV-A
#A2A → 建了任务 task_F52B593B5AE038E85AC8，正文自动进线
#3 → 201 seq=2 kind=decision
#4 → 201 seq=3 replyTo=有

时间线（3 条）：
  #1 ｜ comment ｜ dsh:desktop:JA093188@DEV-A ｜ dsh ｜ 1v
     DSH 侧补充：验收要先跑 452 条单测
  #2 ｜ decision ｜ dsh:desktop:JA093188@DEV-A ｜ api ｜ 1v
     脚本结论：先合入 0.1.30 再压测
  #3 ｜ retract ｜ dsh:desktop:JA093188@DEV-A ｜ dsh ｜ 1v → 回应 tdis_26ca...
     更正 #3：压测放到 0.1.31 之后，先补讨论版 UI

A2A 任务 task_F52B593B5AE038E85AC8 的讨论：1 条 ｜ 来源 a2a
```

## 并发更正：谁说了算

两条更正同时指向同一条时，**不做"选一个赢家"**，两个都留下：

- 被更正的条目带 `correctedBy: [2, 3]`（全部更正它的 seq，升序）、`superseded: true`、`latestCorrectionSeq`
- 更正条目带 `correctsSeq`（它更正的是第几条）
- 列表返回 `correctionCount`（更正总数）和 `contested`（被多个更正同时指着的条目数）
- **后到的那条更正**，响应里会带 `concurrentCorrections: { targetSeq, alsoCorrectedBy }`，
  调用方据此知道"这条已经有人改过了"

界面上的规则：**以序号最大的一条为准**，并在原条目上明说"这条存在多个更正版本"。
不自动挑赢家的理由：谁对谁错不是系统能判断的，系统只负责把"有分歧"标出来。

## 更正链折叠

一屏全是更正会把主线埋掉，所以：

- 更正默认挂在被更正条目下面、**收起**，只显示「已被 #5 更正（共 2 条）· 展开」
- 点条目自己的按钮展开这一条；抽屉顶部有「展开全部更正 / 收起全部更正」
- **展开状态跨 4 秒自动刷新保留**（最初没保留，正在读的时候被刷新收回去了，是测出来的）

## 还没做的

1. **看板网页没有讨论视图**——现在只能通过 API/工具看；`/board` 里还没有展开线程的界面。
2. **没有通知**：有人在任务下回复，相关人不会收到提醒。
3. **列表用 `limit` 截断**，没有游标分页；条目很多时要一次拉完。
4. 没有 @某人 / 指派：讨论目前是纯记录，不能从讨论里派生动作（回复、更正、更正折叠已有）。
5. **没有附件**：只能写文字。
