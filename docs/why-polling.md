# 为什么是轮询？——以及现在为什么不是了（0.1.17）

## 短答案

因为**宿主没有"插件被换了"这个事件**。插件是进程外（npm / 插件管理器）装的，
进程内没有任何通知渠道，于是 0.1.x 早期只能每 2 秒自己看一眼文件变没变。

这是权宜之计，不是设计。0.1.17 换成了事件优先。

## 轮询当初的代价（实测，不是估算）

一次检查 = 解析包目录 + 列 boot 文件 + 算 sha1：

```
一次轮询耗时：0.339 ms（500 次平均）
2 秒一次 → 每小时 1800 次 ≈ 610 ms CPU/小时
```

单看 CPU 可以忽略（一个核的 0.017%）。真正的问题不是开销，是**它假设了一个不该假设的事**：
"文件内容变化"是唯一的升级信号。而 pnpm 升级时文件内容根本没变——变的是软链指向的目录。
所以 0.1.16 之前的轮询在真实升级场景下**永远看不到变化**，这才是"装了 0.1.15 还在跑 0.1.5"的根因。

## 现在：事件优先，轮询只做兜底

0.1.17 的内核 watch 四处：

| watch 目标 | 覆盖的场景 |
|---|---|
| 每一层 `node_modules/@local` | pnpm 重建软链（升级） |
| 包目录、`boot/`、`impl/` | 开发时直接改文件 |
| `boot-dir.txt` / `ROAM_BOOT_DIR` 指向的目录 | 开发指针模式 |
| `<DSH_HOME>/roam-ledger/` | 外部写 `reload.request`（安装脚本 / CI 主动触发） |

事件到达后 250ms 去抖，再检查一次（目录换了、启动文件变了、或者有新的 reload 标记）。

轮询保留两级，但都不是主路径：

- **watch 成功**：15 秒兜底一次（watcher 会漏事件，Windows 换 junction 尤其明显）
- **watch 失败**：退回 2 秒轮询，并在日志里说明哪些路径 watch 不了

`roam_diagnostics` 会显示 `watch: on / fallback / off`，能直接看出靠哪条路径在工作。

## 安装脚本也会主动通知

`tools/install-plugin.ps1` 装完之后写 `<DSH_HOME>/roam-ledger/reload.request`，
带时间戳。内核 watch 到就立刻重挂，不用等任何周期。

## 还剩哪些情况必须重启

| 改动 | 是否需要重启 | 原因 |
|---|---|---|
| `impl/*.js`（工具行为、守卫、路由处理） | 否 | 由 boot 重挂，包装读全局活体 |
| `boot/*.js`（工具/钩子/路由注册面） | 否 | 内核重挂子插件 |
| `kernel/*.js` | **是** | 入口 `index.js` 只在启动时 import 它一次，之后不会再导入 |
| `index.js` | **是** | 同上，且它就是入口 |

`restart-gate` 现在两条都能识别（以前只认 `index.js`，内核改了会被漏判成"不用重启"）。
内核这一类改动会被拦下来，要求用 `--update "原因"` 显式登记到 `docs/restart-gate.md`。

## 为什么不让宿主直接通知

如果宿主提供插件安装/启停事件（`ctx.on('plugin:installed')` 之类），内核就完全不需要 watch。
当前这套 DSH 没有这个 seam（见 `docs/dsh-plugin.md` 的适配矩阵），所以事件只能来自文件系统。
一旦宿主提供，替换点就在 `startWatching()` 一处。

## 回归

```powershell
node --test plugins/dsh-roam/test/kernel-watch.test.mjs   # 软链一换就重挂；reload.request 生效
node --test plugins/dsh-roam/test/kernel-upgrade.test.mjs # 版本漂移识别
node tools/restart-gate.mjs                               # 内核变了会被拦
```
