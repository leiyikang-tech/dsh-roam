# 为什么又重启了一次，以及怎么让它不再发生

## 这次的原因（一句话）

**我改的是内核。** 内核是启动期代码：`index.js` 只 `import` 它一次，之后不会再导入，
所以内核里任何一行改动，都必须重启才能生效。

## 但"改内核"只是症状，真正的病根有两层

### 病根一：把"布局知识"写进了冻结层

内核里有一段逻辑要回答"装好的包在哪个目录"。这段逻辑编码了一个假设：
**profile 顶层有一个 `node_modules/@local/dsh-roam` 软链，且它是自己目录的祖先。**

pnpm 布局满足这个假设。Desktop 的 generations 布局不满足：

```
profiles/desktop/node_modules/@local/dsh-roam      ← junction（升级时被重指）
  → profiles/.generations/live/local+dsh-roam+<ver>+<hash>/node_modules/@local/dsh-roam
```

从 generation 目录往上走，路过 `.generations`、`profiles`、harness 根，**永远不会经过 `profiles/desktop/node_modules`**。
所以"往上找"永远找不到入口，升级永远发现不了——这不是 bug 的偶然，是**把环境假设塞进了最不该变的地方**。

### 病根二：先有鸡还是先有蛋

内核正是"让升级不用重启"的那套机制本身。机制错了，只能靠重启来修机制。
这就是为什么连续两次重启都花在同一件事上：第 7 次把轮询换成事件，第 8 次修"事件在看哪个目录"。

## 怎么避免（已落地，不是承诺）

### 1. 布局知识从代码搬到数据

内核每次解析都会读 `<DSH_HOME>/roam-ledger/locator.json`：

```json
{ "packageDirs": ["D:/some/unusual/layout/node_modules/@local/dsh-roam"] }
```

以后再遇到没见过的布局，**写个文件就解决**，不改内核、不重启。
`desktop-generations.test.mjs` 里有一条用例专门钉这个：造一个内核猜不到的位置，写 locator.json，断言立即生效。

### 2. 三种布局都进测试矩阵

| 布局 | 用例 |
|---|---|
| pnpm（`.pnpm/@local+dsh-roam@<ver>`） | `kernel-upgrade.test.mjs` |
| Desktop generations（junction 重指） | `desktop-generations.test.mjs` |
| 任意自定义位置 | 同上（locator.json） |
| 事件路径（软链切换 / `reload.request`） | `kernel-watch.test.mjs` |

上一轮的错误正是"只在一种布局下验证过就宣布通用"。矩阵化之后，这类假设会被 CI 打掉，而不是等用户机器暴露。

### 3. 内核改动必须显式登记

`restart-gate` 现在能识别 `kernel/*.js` 变化（以前只认 `index.js`，会漏判成"不用重启"），
拦下来并要求：

```powershell
node tools/restart-gate.mjs --update "为什么必须重启"
```

原因写进 `docs/restart-gate.md` 的登记表。目的是让"又要重启"这件事**可见、可追溯**，
而不是每次都由你在最后一刻发现。

### 4. 内核改动攒批

内核越小越少动，重启就越少。规则：内核只放**布局无关的机制**（定时器、解析、挂载、回滚），
任何"这个环境长什么样"的知识 → 数据文件或 boot 层（可热换）。

## 还剩什么

- 内核自身的代码改动仍然必须重启，这一点无法消除（入口只在启动时 import 一次）。
  能做的是让内核不再需要改：现在的内核只剩机制，布局知识可外置。
- 如果哪天宿主提供"插件已安装/已启用"事件，`startWatching()` 可以整段删掉，替换点只有一处。

## 这次重启的账

| 项 | 内容 |
|---|---|
| 版本 | 0.1.19 → 0.1.20（locator.json 外置） |
| 原因 | 内核补布局解析 + 布局知识外置 |
| 是否最后一次 | 就"升级发现"这件事而言，是；就"内核代码"而言，不保证，但门禁会拦 |
| 记录位置 | `docs/restart-gate.md` 第 8/9 行 |
