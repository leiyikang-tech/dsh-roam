# 免重启门禁与登记表

**要求**：改任何东西都不应该让用户重启宿主。凡是做不到的，必须在本文件登记一行，
写明"为什么这次做不到"和"什么时候消掉"，并且由 `tools/restart-gate.mjs` 自动拦截。

## 1. 为什么还存在"必须重启"这一类

宿主进程启动时把插件 `import` 一次，并在这时**注册**三类东西，之后就冻结：

| 冻结项 | 谁在用 | 改了会怎样 |
|---|---|---|
| 工具名 / description / parameters / output | 模型侧的 tool 列表 | 不重启就还是旧的 schema |
| `tools/pre-execute` 等钩子 | 守卫 | 不重启就还挂在旧实现上 |
| HTTP 路由 `(kind, path)` | 面板、外部调用方 | DSH 明确约束：重复 `(kind, path)` **直接抛错** |

其余全是**可热换**的：`impl/v*.js` 里的业务逻辑（工具行为、守卫判定、路由处理逻辑）。
引导层（`index.js`）用"注册一次、转发到 `current`"的写法，把这些冻结项与实现解耦，
所以换实现不需要重启（见 `docs/dsh-plugin.md` 的热升级一节）。

## 2. 已经登记过的"需要重启"（按时间倒序）

| 日期 | 改动 | 为什么必须重启 | 现状 / 消除动作 |
|---|---|---|---|
| 2026-12-28 | 版本常量从启动期指纹里归一化（发版只改版本号） | 本次是**基线重算**，不是真的要重启 | 已消：门禁现在先归一化 `KERNEL_ENTRY`/`*_VERSION` 再哈希，以后发版不再误报 |
| 2026-12-27 | 版本号统一为 0.1.0（stub 里的版本常量跟着变） | stub 是启动期代码 | 与安装 0.1.0 的那一次重启合并，不单独要求 |
| 2026-12-27 | **微内核拆分**：`index.js` 44 行（只负责加载热内核），策略全部搬到 `kernel/k1.js` | 微内核本身是启动期代码 | 一次性迁移；此后"改策略/改探测/改回滚"都只动内核 |
| 2026-12-27 | **stub 化**：`index.js` 改成永不改动的薄壳，引导层挪到 `boot/v1.js`，用 `ctx.plugin()` 子插件热挂载 | 薄壳本身是启动期代码，换薄壳必须重启 | 这是一次性的结构迁移：之后改工具名/schema/路由/钩子都能热重载，唯一冻结的只剩薄壳 |
| 2026-12-27 | 引导层热升级改用真实 webServer 的只读影子（修热升级后诊断端口显示 0） | 引导层是启动期代码 | 已随 stub 化一起进入热层（`boot/v1.js`），以后改它不用重启 |
| 2026-12-27 | 插件 引导层结构调整：引导层从"卸载再挂载"改成"注册一次、只换活体" | 引导层本身是启动期代码，换代际必须重启 | 已消：这是一次性的架构迁移，之后实现层改动免重启 |
| 2026-12-27 | 插件 拆出引导层与实现层：拆出引导层 + 实现层 | 同上，属于启动期结构变化 | 已消 |
| 2026-12-27 | 新增 /roam/tasks 与会话面板：新增 `/roam/tasks` 路由与会话面板 | 新路由属于注册面 | 已消；今后新增路由必须走登记 |
| 2026-12-28 | 诊断工具输出新增 `board`（共享任务板状态） | 工具 schema 变化属于注册面 | 已消：本次随 0.1.5 一起重启，之后仅 impl 改动可热升级 |
| 2026-12-27 | 每次 `install_bundle` 换版本 | 桌面版插件安装是代际模型，`staged ... on restart` | **未消**：这是 DSH 桌面版的安装语义，不是我方能改的；但日常升级不再走安装（改 impl 即可），只有引导层/面板/清单变化才需要 |

## 3. 还没消掉的类别（当前口径）

| 类别 | 触发条件 | 为什么暂时接受 | 消除条件 |
|---|---|---|---|
| **浏览器侧 `client.js`** | 面板代码改动 | 它由浏览器加载，不在宿主进程里 | **不需要重启**：刷新页面即可（client 插件按页面加载）。这是刷新，不是重启，不要混为一谈 |
| 新增/删除工具、改 tool schema 或 description | 注册面变化 | ~~启动期冻结~~ → **已解决**：引导层作为子插件重挂载，框架卸载时回收旧注册 | 已消除（`hot-boot.mjs` 验证：新增工具名也能热生效） |
| 新增/删除 HTTP 路由或改路径 | 注册面变化 | ~~重复 `(kind, path)` 抛错~~ → 旧路由随子插件一起被回收，再注册不撞 | 已消除（同上） |
| 发/删守卫钩子 | 注册面变化 | 同上 | 已消除 |
| 引导层 `boot/v*.js` 任何改动 | 启动期代码 | ~~必须重启~~ → 由 stub 每 2 秒比对并重挂载 | 已消除（`hot-boot.mjs` 验证：改成坏引导层会回滚） |
| **微内核 `index.js` 任何改动** | 它就是宿主 import 的那一份，无法自举 | 自举需要平台支持"重新 import 自身"，DSH 未提供 | **唯一剩余的冻结项**，已削到 44 行：只做"找 kernel/k*.js → import → 把 ctx 交给它"。挑文件、轮询、重挂载、回滚这些**策略全在热内核里**，改策略不用动它 |
| DSH 自身升级 | 平台换代 | 不是本插件范围 | 无 |

## 4. 门禁怎么用

```powershell
node tools/restart-gate.mjs                 # 检查注册面是否漂移（漂移则退出码 1）
node tools/restart-gate.mjs --print         # 打印当前注册面（工具/钩子/路由 + 哈希）
node tools/restart-gate.mjs --update "原因"  # 接受一次重启，原因写进入基线
```

基线文件：`plugins/dsh-roam/boot-surface.json`（工具 8 / 钩子 1 / 路由 3 + 引导层哈希 +
历次接受的重启记录）。

它拦的是"注册面"：工具集合与 schema 指纹、钩子集合、路由 `(kind, path)`、引导层文件哈希。
**不拦** `impl/v*.js` 的改动——那正是我们希望随便改的部分。

已经接入 `npm run test:inventory`（任一脚本失败则清单生成失败），改坏了会在提交前被拦住。

## 5. 版本号也归门禁管

- 成熟之前永远是 `0.x.y`，**不出现 1.0.0**；
- 没有用户明确指示只升补丁号（`0.1.0 → 0.1.1`），一次一个，不跳号；
- 各 `package.json` 与 4 处内部版本常量必须同号；
- `npm run version:check` 检查，`npm run version:bump 0.1.1` 是唯一允许的升法。详见 [versioning.md](./versioning.md)。

## 6. 下次真的需要重启时，按这四步做

1. 跑门禁，它会列出到底哪一项变了；
2. 判断能不能改成"不动注册面"的写法（优先，例如把新能力做成参数而不是新工具）；
3. 确实改不了，`--update "原因"` 接受，并把这一行补进上面第 2 节的表；
4. 在第 3 节写清消除条件，别让它变成永久状态。

> 这条规矩的目的不是"记录重启"，而是让每次重启都成为一次待消除的债务，
> 而不是习惯。

## 6. 平台能力核查：DSH 自带的 HMR 能不能替掉这 44 行

核查方式：直接读安装包（`app.asar`）里的源码与依赖清单，不靠猜。

**结论：平台有，但当前 profile 没开。**

| 事实 | 证据 |
|---|---|
| DSH 自带 `@deepseek-ai/cordis-plugin-hmr` v1.1.0（源码在 vendor/hmr） | asar 文件表里的 `node_modules/@deepseek-ai/cordis-plugin-hmr/lib/index.js`，以及依赖清单中 `direct: true` |
| 它暴露 `ctx.hmr` 服务与两个事件 | 源码里的 `interface Context { hmr: Hmr }`、`'hmr/change'(url)`、`'hmr/reload'(reloads)` |
| 它会在文件变化时**重新 import 入口并重挂载 fiber** | `const attempts = {}` 循环里 `await this.ctx.loader.import(filename, ...)`，随后 `oldFiber.parent.registry.plugin(plugin, oldFiber.rawConfig, ...)` |
| 它 watch 的是配置里的 `root`，支持 `ignored`/`debounce`/`base` | `const { root, ignored } = this.config`、`watch(root, { ...this.config, cwd, ignored, ignoreInitial })`、`this.ctx.debounce(..., this.config.debounce)` |
| 桌面版 profile **没有**启用它 | `profiles/desktop/package.json` 的 bundles 只有 base/web-app/插件，`cordis.patch.yml` 里没有 hmr 行 |
| 该包**随 DSH 安装包发布**，profile 里没有，但可以被 bundle 引用 | `resources/app.asar/node_modules/@deepseek-ai/cordis-plugin-hmr` 存在；profile 的 `node_modules` 里没有 |
| 浏览器侧另有 `dsh-client-hmr`（面板热更新） | asar 里有 `packages/client/hmr` 的文档与实现；接收器是常开的，但要它真正重编 bundle 需要同时跑 `pnpm run dev:web` |

所以"改入口文件也能生效"在平台层是成立的，只是桌面 profile 走的是"代际安装 + 启动装配"，
没有把插件目录纳入 watch 范围。这也解释了为什么我们现在需要那 44 行微内核：
它是在**没有 HMR**的前提下，用轮询 + 子插件重挂载模拟出同样的效果。

### 要用上它，需要什么

1. 在 bundle 的 `cordis.patch.yml` 里插入一行 hmr，`root` 指向插件源码目录
   （`ignored` 排除 `node_modules`、`dist`；`debounce` 200–500ms）；
2. 插件那一行也要指向**同一个源码目录**——否则 loader 的 entry 不在 watch 范围内，
   HMR 收不到它的变更；
3. 这属于"开发模式装配"，不适合随正式包发布；建议做成独立的 dev bundle
   （例如 `plugins/dsh-roam/dev.bundle.yml`），只在开发机安装。

### 已知代价（来自 DSH 文档原文）

> a hot reload, MCP reconnect, or skill reload that **re-registers a tool mid-step fails
> that step's unstarted calls** of it（该步骤中尚未开始的调用会返回 `UNKNOWN_TOOL`）

也就是说 HMR 重挂载期间，如果模型正好在调用我们的工具，那一次未开始的调用会失败。
我们的轮询方案有同样的窗口，只是当前实现里窗口更短（只在文件变化后触发一次）。

### 决策

- **现在**：保留 44 行微内核。它不依赖平台开关，任何部署都能用，改动只发生在平台契约变化时。
- **要彻底消掉它**：等 DSH 在桌面 profile 暴露 HMR 开关（或提供"重载某个插件 entry"的 API），
  届时把微内核换成 dev bundle 里的 hmr 行即可。这条作为待办，不假装已解决。
