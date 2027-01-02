# 融合演示：一条命令走完八块能力

融合的九块（Context / Threads / Thread models / Pull requests / Artifacts+视图 / Machines /
项目默认 / Agent 工具与 settle / 刻意不做）**不是九个页面**，是一条路上的八件事。
这个脚本走的就是那条路。

```powershell
cd D:\work\dsh-roam
node tools/demo-fusion.mjs
```

- 约 8 秒，不启浏览器、不连外网：起一个内存控制面（`ROAM_STORE=memory`），用真实 HTTP 打。
- 每步都打印「做了什么 + 因此证明了什么」，失败退出码 1。
- `--json` 只输出结构化结论（`{ ok, steps[] }`），便于机器比对。

## 每步看什么

| # | 块 | 做了什么 | 证明了什么 |
|---|---|---|---|
| 1 | 项目默认 | 写租户默认，再建项目 | 新项目自动继承指令；显式填的字段不会被覆盖（单测守着） |
| 2 | Context | 记一条记忆（重复记一次）、钉一个文件 | 重复记复用同一条，不堆两份 |
| 3 | Context | 读 `/context` 那段文字 | 里面同时有「记忆不是授权」和「项目指令只有人能改」——边界写在 agent 真能看到的地方 |
| 4 | Threads | 开任务、报一行进度、两步打勾一步 | 分组、步骤数都是服务端现算 |
| 5 | settle | 把任务推到 COMPLETED，再读 | `thread.settle.needed=true` + 三个选项：该不该有结论是状态机算的 |
| 6 | settle | 消掉线程，再读 | `needed` 变 false——提示不会变成关不掉的横幅 |
| 7 | 线程模型 | 改成白名单，分别用名单外/内模型建任务 | 名单外 422 POLICY_DENIED，名单内 201；不会悄悄换默认模型 |
| 8 | 生成物 | 存一个 widget 并打开 | 服务端标 `sandboxed=true`：只在沙箱 iframe 里跑 |
| 9 | 生成物 | 加一个自定义视图 | 视图是「我关心的那几个」 |
| 10 | 机器 | 登记两台、勾上第二台 | 读回来带 `openThreads` 与最闲的那台（现算） |
| 11 | Pull requests | 登记 `acme/checkout#42` 并轮询一次「检查失败」 | `wake=true`；已消掉的线程不会被叫醒（`skip=resolved`） |
| 12 | Agent 工具 | 用工具同款接口报进度、读上下文 | 工具与页面打的是同一套 REST，没有第二套事实 |

## 它不证明什么

- 不证明页面长得好看：那是 `tools/ui-tour.mjs`（42 项）与 `tools/ui-tour-board.mjs`（18 项）的事。
- 不证明边界条件：那是 `apps/roam-api/test/*` 与 `packages/*/test/*` 的事。
- 不证明真机行为：跨机器同步、DSH 插件装载、真实身份源仍属手工验收项。

## 失败时怎么读

每步失败会打印 `✗ [块] 标题`，后面的括号里是**实际拿到的状态码或字段值**。
常见两类：

- 状态码 401/422：令牌或 scope 不对（脚本用的是 `tok-demo`，scope 见文件顶部）。
- 字段 undefined：接口形状变了。先看 `packages/domain/src/<模块>.ts` 的返回体，
  再改脚本；不要改断言去迁就实现。

这个脚本也接在 `node tools/verify-all.mjs` 里（第 23 项「演示·融合八块」），
它红了就是某块能力真的退化了。
