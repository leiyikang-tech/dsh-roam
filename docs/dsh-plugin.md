# DSH 侧插件：dsh-roam

> 位置：`plugins/dsh-roam/`　版本：0.1.3　已装入 desktop profile（`include:dsh-roam`，active）
> 相关决策：`docs/adr-001-dsh-as-host.md`（DSH 是 Host 节点，不是控制面）
> 适配的 DSH 版本见 §0。

## 0. 适配的 DSH 版本

**声明范围：`>=0.2.2-0 <2.0.0-0`**（`package.json` 的 `engines.dsh`，与 `kernel/k1.js` 的 `SUPPORTED_DSH` 同源，`engines.test.mjs` 守着两处一致）。

DSH 有**两条并行的版本线**，插件必须同时满足：

| 版本线 | 版本号长什么样 | 运行时自报 | min 来源 |
|---|---|---|---|
| Desktop 发行线 | `1.2.41` | `dsh-desktop` 的 app.asar 版本 | 本机实测 |
| npm 发行线（`@deepseek-ai/dsh` CLI） | `0.2.2-rc.5` / `0.3.0-rc.5` / `0.4.0-rc.1` | `dsh --version` 原样 | npm registry |

所以下限取 0.2.2-0、上限取 2.0.0-0：一条范围同时盖住 `0.2.2-rc.5`、全部 `0.3.x`/`0.4.x`、以及 Desktop 的 `1.x`。

### 实测矩阵（`docs/dsh-compat-matrix.md`，由脚本生成）

| DSH 版本 | 装 CLI | 装插件 | 组合配置 | 清单识别 | 结论 |
|---|---|---|---|---|---|
| 0.2.2-rc.5 | ✅ | ✅ | ✅ | ✅ | 可用 |
| 0.3.0-rc.5 | ✅ | ✅ | ✅ | ✅ | 可用 |
| 0.4.0-rc.1 | ✅ | ✅ | ✅ | ✅ | 可用 |
| Desktop 1.2.41 | — | 已装 0.1.3 代（待重启生效） | 组合中 | — | 可用（8 工具在跑） |

**阴性对照**：同一台机器上，一个 `engines.dsh` 写窄成 `>=1.2.41` 的探针包，在 0.4.0-rc.1 上被宿主当场拒绝——

```
dsh: installation rejected: Plugin @local/dsh-roam-narrow@0.0.0 is incompatible with dsh 0.4.0-rc.1:
requirements {"engines.dsh":">=1.2.41 <2.0.0-0"}. Running it may cause crashes or data loss.
```

这条拒绝就是"为什么必须把范围写宽"的实证：写窄不是保守，是直接装不上。

### 怎么复现 / 加新版本

```bash
node tools/dsh-matrix.mjs --install --write --control   # 装 CLI、跑矩阵、出表、带阴性对照
node tools/dsh-matrix.mjs --only 0.5.0-rc.1             # 只验一个新版本
ROAM_MATRIX_DIR=D:/work/dsh-matrix node tools/dsh-matrix.mjs --write   # 复用已装好的 CLI（省几分钟）
```

每个版本跑四步：装 CLI → 读 `dsh --version` → `dsh plugin --profile matrix add <tgz>` → `--dump-config` / `--dump-config-schema`。
装包用的是该版本自己的 CLI 与包管理器，不是我们猜的。

### 宿主怎么判（两处实现，语义一致）

1. **CLI / plugin-manager**：`inferPluginRuntimeCompatibility()`——有 `engines.dsh` 就只看它，peer 被忽略；`workspace:` 判不兼容；`engines` 非对象或 `dsh` 非字符串则整包被拒；范围只认 `||`、空格 AND、`^ ~ >= > <= < =`、裸版本（**不认 `1.2.x` 通配**）。
2. **app-boot 启动期**：`unmetRequirements()`——用真正的 `semver.satisfies(runtime, range, { includePrerelease: true })`，同样以 `engines.dsh` 为准。

不兼容时给出 `incompatible-version` 拒绝记录，并要求对**精确版本**显式豁免（`allow-version --dsh-version <v> --accept-risk`）才能装。

`plugins/dsh-roam/test/engines.test.mjs` 把第一套语义抄成断言，跑 14 个版本的矩阵：范围改错会红。

### 为什么上限是 `<2.0.0-0` 而不是 `<2.0.0`

`2.0.0-rc.1 < 2.0.0` 在 semver 里成立，写 `<2.0.0` 会**放行 2.x 的全部预发布**。加 `-0` 才是真正的"2.x 一概不装"。

### 为什么把范围卡这么紧

热升级链依赖四个具体能力——`ctx.tools.register`、`ctx.inject(['webServer'])`、`ctx.plugin`（重挂载）、`ctx.on('tools/pre-execute')`（守卫）。任何一项变形，插件不是"少个功能"，是"装上了但一片哑"。宁可安装期被 `engines.dsh` 拦下。

启动期还有一道**能力探测**（`kernel/k1.js` 的 `assertHostContract`，不依赖版本号）：

| 能力 | 缺失时 |
|---|---|
| `ctx.tools.register` | **拒绝挂载**并报错（没有它插件没有任何可做的事） |
| `ctx.inject` | 降级：无 HTTP 面、无会话面板（工具仍可用） |
| `ctx.on` | 降级：无 `tools/pre-execute` 守卫 |
| `ctx.plugin` | 降级：热升级退化为直接 `apply`，旧实现靠返回的 dispose 清理 |

降级会写一行 `logger.warn`，不静默。

## 0.1 装成 npm 包

```bash
cd plugins/dsh-roam
npm pack --pack-destination ../../dist      # 打包前自动跑 prepack 自检
# → dist/local-dsh-roam-0.1.3.tgz（12 个文件，23 KB）
```

### 三种"以文件安装"的方式

| 方式 | 命令 / 操作 | 实测 |
|---|---|---|
| **DSH Desktop 插件管理器** | 插件管理器 → 从本地 `.tgz` 安装（内部走 `install_local_workbench` / `installBundle`） | ✅ 已装 0.1.3，代际 `local+dsh-roam+0.1.3+…`，**需要重启 Harness 生效** |
| **DSH CLI（npm 发行线）** | `dsh plugin --profile <name> add ./dist/local-dsh-roam-0.1.3.tgz` | ✅ 0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.1 三版均装上并进入组合树 |
| **普通 npm 项目** | `npm install ./dist/local-dsh-roam-0.1.3.tgz` | ✅ 装上、`index.js` 与 `kernel/k1.js` 可 import；但**不会**注册成 bundle |

### Desktop 本地安装的硬性清单契约（宿主 `prepareLocalInstall` 逐条校验）

少任何一条都会被拒，报错原文：
`The archive must declare a named, versioned workbench with bundle and client entries.`

| 要求 | 我们的值 |
|---|---|
| 合法 npm 包名 | `@local/dsh-roam` |
| `version` 非空字符串 | `0.1.3` |
| `dsh.bundle.patch` 字符串 | `./cordis.patch.yml` |
| `dsh.client.platform === 'web'` | `web` |
| `dsh.client.inject` **包含 `dsh-desktop-workbenches`** | 已加（缺它必被拒） |
| `exports['./client']` 字符串 | `./client.js` |

`dsh-desktop-workbenches` 是"这是桌面工作台形态的客户端 bundle"的标记——本机已装的
`dsh-deck-workbench`、`dsh-workbench-project-console` 都只声明它一个。`prepack` 现在把
这六条做成断言，改清单改坏了打不出包。

包内容（12 个文件）：`index.js` `kernel/` `boot/` `impl/` `client.js` `cordis.patch.yml` `locale/` `icon.svg` `README.md` `LICENSE` `package.json`。

> 名称 `@local/dsh-roam` 是本地 scope。要发到公共 npm，需要改成你拥有的 scope（如 `@yourorg/dsh-roam`），否则 `npm publish` 会因 scope 无权限被拒。

## 1. 为什么是"插件 + 服务"两条腿

Roam 不是一个新的 Agent Runtime（说明书 ADR-01/ADR-02）。它拆成两半，边界由"谁持有事实"决定：

| | DSH 侧（本插件） | 控制面（仓库其余部分） |
|---|---|---|
| 形态 | Cordis bundle，装在 DSH profile 里 | 独立服务（Fastify + PostgreSQL） |
| 持有的事实 | 当前进程内的任务账本、后续的 Session 投影 | Workspace / 资源 / ACL / 设备 / 通知 / 审计 |
| 为什么不能颠倒 | Session 事件只有 DSH 一个事实源；工具拦截、审批、UI 槽位必须在进程内 | 手机端、企业 SSO、跨集群治理不能挂在某一个 DSH 进程上 |

所以：**跨端连续性相关的能力做成插件，组织级治理做成服务。** 两者用仓库里的 95 项契约通信，插件侧先走本地账本，S1 再接服务。

## 2. 工具清单（已装、已实测可用）

八个工具，注册在 DSH 的 tools 服务上：

| 工具 | 语义 |
|---|---|
| `roam_task_create` | 建任务，初始 `QUEUED`；`clientKey` 幂等（同一会话重复提交返回既有任务） |
| `roam_task_list` | 按状态查，带各状态计数 |
| `roam_task_view` | 读单个任务（状态、版本、最后一条进度说明） |
| `roam_task_update` | 推进状态；非法转换与守卫不满足一律拒绝且不改数据 |
| `roam_task_bind` | 把当前会话绑定到某任务（按 `sessionId` 存，重绑覆盖） |
| `roam_task_current` | 读回本会话绑定的任务；重启/压缩/换设备后用它接上原来那件事 |
| `roam_diagnostics` | 报告插件在本进程的运行状态：HTTP 面是否注册、webServer 的 host/port、自检结果、账本汇总 |

绑定是这一版的重点：**"这个会话在做哪件事"变成可查询的事实**，不再依赖对话记忆——这是跨设备连续性的最小可行底座，也是后续做任务面板与守卫的前置条件。

状态机照抄 `packages/state-machines` 的 RootTask，**包括守卫**：

- `RUNNING → WAITING` 需要 `waitingOn`
- `WAITING → RUNNING` 需要 `resolution`（决策 + 委托有效）
- `RUNNING → PAUSED` 需要 `safePoint: true`
- `WAITING → FAILED` 需要 `reason`
- `FAILED → QUEUED` 需要 `retryAllowlisted` 且 `sideEffectsReconciled`
- `COMPLETED` / `CANCELLED` 是终态，任何动作都被拒

存储：`$DSH_HOME/roam-ledger/tasks.json`，原子写（tmp + rename）。无网络请求、无遥测、不写 Session 事件。

## 3. 激活与验证（2026-12-27 实测结论）

**安装 ≠ 激活，重启才激活。** 这一条已被两次实测钉死：

| 时间点 | 现象 | 结论 |
|---|---|---|
| 安装后未重启 | 模块级探针无输出；诊断文件不存在 | 宿主不 import 新 bundle 的模块 |
| 重启后（05:59） | `diagnostics.json` 出现，`http.status = registered` | 模块已加载，`apply()` 已执行 |
| 重启后调用工具 | `roam_task_create` 返回 `task_1KAQ63L4701`，`bind`/`current`/`update` 全通 | **工具真实可用**（0.1.0 起 8 个） |

已验证可用（2026-12-27 实机）：

```
roam_task_create  → task_1KAQ63L4701 / QUEUED / v1
roam_task_list    → total 1, counts {QUEUED:1}
roam_task_bind    → 绑定到本会话 session-2d4ee695…
roam_task_update  → RUNNING / v2 / lastNote
roam_task_current → 返回任务 + boundAt + sessionId
roam_task_update  → COMPLETED / v3
```

**为什么"看起来什么都没发生"**：这些工具是**给模型用的**，界面上的可见部分是输入区上方的任务面板。DSH 的插件列表里只有一行条目，
不会在聊天窗口里多出按钮或面板。要"看得见"，必须做一个 Client 插件（Web 槽位渲染），那是另一件事。

**HTTP 面（仍未打通）**：`register()` 返回成功（诊断文件记 `registered`），但
`http://127.0.0.1:54035/roam/healthz` → 404，`/api/roam/v1/healthz` → 401。
推断：插件作用域里的 `webServer` 实例与 GUI 监听的 54035 不是同一个（或前者未 listen）。
0.4.0 起加了自检：加载后 1.5 秒向自己的 `getOrigin()` 发一次请求，把 `port`/`origin`/`selfRequestStatus`
写进诊断文件，并提供 `roam_diagnostics` 工具直接读——**下次重启即可定位**。

## 4. 验证到哪一步

| 项 | 证据 |
|---|---|
| 插件组合 | `list_plugins` 显示 `include:dsh-roam` → `@local/dsh-roam`，`enabled: true`，`fiberPhase: active`（**不等于已加载**，见第 3 节） |
| 安装结果 | `install_bundle` → `application: applied`，`warnings: []` |
| 工具定义合法 | 冒烟测试校验每个工具有 `output.schema` + `render`，`parameters` 是 object 根且 `additionalProperties: false`（注册表硬性要求） |
| 行为 | `node plugins/dsh-roam/test/smoke.mjs` → 30 项全过（状态机、守卫、幂等、版本冲突、终态拒绝、持久化） |
| 图标 | 36×36 与 288×288 栅格化目视检查；未在 Plugin Manager 页面实机确认渲染 |
| **未验证** | 模块是否被加载、工具是否真的出现在会话里、HTTP 路由是否注册（都需要重启 DSH 后才能看）；Plugin Manager 里的标题/描述显示 |

## 4. 怎么改、怎么重装

改完 `plugins/dsh-roam/` 后：先 `remove_bundle`，再 `install_bundle`（同版本会被判为 `already-installed`）。
装进去的是**副本**（junction 指向 profile 的 generation），工作区改动不会自动生效。
JS 变更需要**重启 DSH** 才换新模块代；只改图标/文案可以只重装。

## 5. 刻意没做的部分

- **不写 Session 事件**：DSH 只接受自己产生的 `plugin:` 记录，第三方插件写新事件类型会让 Session 打不开（见 dsh-doc 的 practices）。
- **没有自定义 UI**：Client 插件读 Host 数据要走 Remote 通道，当前环境没有 `cordis_inspect_query`，无法确认槽位 props 与命令注册的准确形状；先不做，避免"看着像但连不上"。
- **没有把 DSH 当控制面**：它可以当服务端（本 GUI 就跑在它上面），但它是单机单 owner 的 Host 节点；决策与反面证据见 `docs/adr-001-dsh-as-host.md`。
- **没有接控制面**：G2 核验已完成（5/5），真实签名见 `docs/dsh-verification.md`：
  进程内用 `ctx.sessions` / `ctx.sessionController`，跨进程走 Remote stream（`follow` 带 `lastCommittedSeq` 游标续传）。
  本插件目前只读写自己的账本，尚未接 `ctx.sessions`——这是下一步，不是"未核验"。
- **没有审批与凭证**：`ctx.approval` 只提供进程内一次性决定（无持久化/过期/幂等），
  跨设备审批必须由控制面承担（`API-MB-003/004` 已实现并测试）；插件侧接 `ctx.tools.guard` 属 S1 高风险面。

## 6. 下一步（按依赖排序）

1. 接 `tools/pre-execute`：把"高风险操作"与任务状态绑定（等待审批的任务不允许执行副作用工具）——Roam 最核心的价值点。
   G2 已确认该水位存在，且 `ctx.tools.guard()` 可做单调否决。
2. 接 `ctx.sessions` / `ctx.sessionController.follow`：把账本里的任务与会话事件对齐（任务状态由真实事件驱动，而不是只靠工具调用）。
3. 把账本换成 PostgreSQL 仓储（`db/migrations/0001_core.sql` 的 `root_task` 已就位），同一接口两种实现。

## 工具清单（0.6.0 起 8 个）

| 工具 | 作用 |
|---|---|
| `roam_task_create` | 建任务（幂等键可选） |
| `roam_task_list` | 列任务（按状态过滤） |
| `roam_task_view` | 看单个任务 |
| `roam_task_update` | 状态机推进（start/wait/resume/pause/complete/fail/retry/cancel） |
| `roam_task_bind` | 把当前会话绑到任务 |
| `roam_task_current` | 读当前绑定（重启/压缩后恢复上下文） |
| `roam_a2a_delegate` | **新增**：用 A2A SendMessage 把活派给外部 Agent |
| `roam_diagnostics` | 自证：HTTP 面、守卫状态、bundle 信息、账本统计 |

`roam_a2a_delegate` 只发一次请求、不轮询（节奏交给调用方）；对端不可达返回
`upstream_unavailable`，缺参返回 `invalid_input`。

## 会话面板（0.1.0）

面板挂在 `conversation.composer.dock`（**输入框下方**，实测位置），只读：

- 5 秒轮询 `/roam/tasks`（插件本机路由，不带凭证，只返回标题/状态/优先级）
- 展示进行中与等待中的任务（最多 3 条），没有则显示"暂无任务"
- 状态点颜色：进行中蓝、等待橙、完成绿、失败红
- 读取失败显示"离线"，不弹错、不阻塞输入

渲染验证：用 Playwright + 迷你 React 桩渲染 `client.js`，断言槽位注册为
`{name: conversation.composer.dock, id: roam-tasks, order: 20}`、文本与状态点数量，
截图见 `artifacts/panel-render.png`。真实 GUI 内的位置与主题继承需重启宿主后确认。

### 如何自证面板（不靠肉眼）

GUI 页面要带 token，裸请求 `http://127.0.0.1:<端口>/` 会得到 401。token 形式的 URL
写在 `%APPDATA%\dsh-desktop\logs\harness.log` 里，用：

```
node tools/check-panel-live.mjs <端口>
```

它会读日志里该端口的 token、用 Playwright 打开页面、断言 `[data-testid="roam-dock"]`
存在并打印面板文本，截图落 `artifacts/panel-live.png`。token 只在内存里使用，不打印。

> 注意：日志里可能同时存在多个历史端口，脚本按端口精确匹配；匹配不到就明确报错，
> 不会拿旧 token 去试。曾因为直接裸请求 401 页面，误判成"面板没渲染"。

## 热升级：换实现不需要重启宿主（0.1.0 起）

插件分成两层：

```
index.js        引导层（稳定，宿主启动时 import 一次）
impl/v1.js      实现层（业务逻辑：工具、守卫、HTTP、A2A）
impl/current.json  可选：{"file":"v2.js"} 钉住某个实现
```

引导层每 2 秒看一次实现目录：文件内容变了（按 sha1 比）就**先卸载旧实现、再挂新实现**，
工具名与 schema 保持不变，模型侧无感。所以升级 = 放入一个新的 `impl/vN.js`（或直接改
`v1.js`），最多 2 秒生效，**不需要重启，也不需要重装**。

安全边界：

- 新实现加载失败 → 自动回滚到旧实现，插件继续可用（不会因为升级挂掉）
- 先卸载后挂载：顺序反了会出现"旧实现的清理函数把新注册删掉"
- 引导层本身（`index.js`）改动仍需重启——但它只有约 200 行且基本不变

三种指定实现目录的方式（优先级从高到低）：

1. 环境变量 `ROAM_IMPL_DIR`
2. 指针文件 `<DSH_HOME>/roam-ledger/impl-dir.txt`（内容是一行目录路径）
3. 默认 `<插件目录>/impl`

开发时把指针指向工作区：

```powershell
"$env:APPDATA\dsh-desktop\harness\roam-ledger\impl-dir.txt" | Set-Content -Path { "D:\work\dsh-roam\plugins\dsh-roam\impl" }
```

之后改 `impl/v1.js` → 2 秒后宿主里的插件就是新逻辑。`roam_diagnostics` 会返回
`bundle.bootstrap.implVersion / hash / dir`，可以确认当前到底跑的是哪一版。

自检：`node plugins/dsh-roam/test/hot-reload.mjs`（用两个桩实现验证：2 秒内自动切版、
坏实现回滚、current.json 钉版本）。

## 调测回路：哪些改动要重启，哪些不用

宿主进程把插件当 ES 模块 `import` 一次，模块体已经在内存里；磁盘上换了新文件不会
重新求值。DSH 的安装是"代际（generation）"模型：安装只写一个新代际目录，
`staged ... on restart` 时才切指针，所以装坏了也不会污染正在跑的会话。
（我试过用目录安装，它同样是打包拷贝成 `file:source\*.tgz`，不是符号链接，
因此改工作区文件也不会自动生效。）

DSH 内部确实有热重载（cordis loader 的 watcher → partialReload），但那适用于
"宿主直接从可写源码目录加载"的开发场景；桌面版 profile 走代际安装，不在 watch 范围。

| 改动 | 生效方式 | 成本 |
|---|---|---|
| `index.js` 工具/守卫/路由 | 重新安装 + **重启宿主** | 安装约 3 秒 + 重启十几秒 |
| `client.js` 面板 | 同上（客户端模块也来自代际目录） | 同上 |
| 纯逻辑（状态机、守卫判定、A2A 映射） | **不重启**：`node plugins/dsh-roam/test/host-load.mjs` | 约 1 秒 |
| 面板外观/数据 | **不重启**：Playwright + 迷你 React 桩渲染 `client.js` | 约 3 秒 |
| 协议面（REST/A2A/注册表） | **不重启**：`npm test` | 约 6 秒 |

也就是说：**逻辑和渲染都不进宿主调，只有"真实宿主集成"这一层才需要重启**——
确认工具真的注册了、面板真的在输入框下方、守卫真的拦得住。这三件重启一次一起验。

快速自检顺序：

```
node plugins/dsh-roam/test/host-load.mjs     # 8 工具 + 守卫 + A2A + /roam/tasks
node plugins/dsh-roam/test/smoke.mjs         # 47 项断言
node tools/check-panel-live.mjs <端口>        # 真实页面里的面板（需 token，从日志取）
```

### 热升级后的诊断口径

热升级只换实现，不重新注册路由，因此注入给实现的 `webServer` 可能是"只读影子"：

- `bundle.bootstrap.dir / file / hash / implVersion` 是**权威**的（这就是当前跑的那份代码）
- `http.selfRequestError` 为"拿不到 origin"时只表示影子对象没有该方法，**不代表路由挂了**
- 路由是否可用，直接请求 `/roam/tasks` 或 `/roam/healthz` 验证（实测 200）
