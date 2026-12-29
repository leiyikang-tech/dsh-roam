# 升级后为什么还要重启？（0.1.16 起不需要了）

## 现象（对方机器实测，2026-12-29）

装了 `0.1.15`，`roam_diagnostics` 仍然报：

```
implVersion: 0.1.5 ｜ 同一 pid 24312 ｜ 8 个工具 ｜ 输出是英文
A2A 失败分支仍报 "oneOf matched 0"
```

三层症状（英文、8 个工具、老 bug）其实是**同一件事**：进程里跑的还是 0.1.5。

## 根因：软链变了，已加载的路径不变

pnpm 的目录布局是每个版本一个真实目录 + 顶层软链：

```
<profile>/node_modules/@local/dsh-roam            → 软链
<profile>/node_modules/.pnpm/@local+dsh-roam@0.1.5/node_modules/@local/dsh-roam     ← 真实目录
<profile>/node_modules/.pnpm/@local+dsh-roam@0.1.15/node_modules/@local/dsh-roam    ← 新版本
```

插件管理器升级只改软链。而 Node 在 import 时已经把模块解析成**真实路径**（v0.1.5 那个），
`import.meta.url` 之后不会再变。旧内核每 2 秒只看那个旧目录里 `boot/*.js` 的 sha1 —
旧目录永远不会变，于是热重挂载永远不会触发。

浏览器刷新没用，因为宿主进程没变。

## 0.1.16 的修法

1. **内核每轮重新解析"现在装的是哪个目录"**：从当前目录向上找 `node_modules/@local/dsh-roam`，
   取**最高层**那个（profile 顶层的软链入口），用 `realpathSync` 跟随新软链。
   发现目录变了 → 从新目录加载 boot 并重挂，日志会打
   `[dsh-roam] 检测到新引导层（包目录切换：…），热重挂载`。
2. **诊断直接报漂移**：`roam_diagnostics` 输出带
   `version: { running, installed, stale }`；不一致时用中文写清楚：
   `⚠ 版本不一致：磁盘上装的是 0.1.16，这个进程里跑的是 0.1.5——重启 DSH 才会切到新版`。

这样即使某天热切失败（例如内核自身有破坏性改动），也不会再出现"装完了但看起来没好"的沉默状态。

## 边界（诚实说）

- 这次只解决 **boot/impl 层**的包替换。如果新版本改的正是 `index.js`（入口）或内核自身，
  热切只能切到新 boot，入口逻辑仍要重启才换 —— restart-gate 会明确告诉你属于哪一类。
- 升级后最多 2 秒生效（轮询间隔）。
- 同一进程里连续升级两次也能跟到（每次重新解析）。

## 怎么验证升级生效

```powershell
roam_diagnostics
# 期望：工具：9 个 ｜ 引导层：0.1.16 ｜ 实现：0.1.16
# 不应出现 "⚠ 版本不一致"
```

如果仍显示旧版本且带 `⚠ 版本不一致`，说明热切失败（会写 `console.warn`），此时才需要重启。

## 回归测试

```powershell
node --test plugins/dsh-roam/test/kernel-upgrade.test.mjs      # 软链切换 + stale 判定
node --test plugins/dsh-roam/test/diagnostics-version.test.mjs # 诊断字段
node --test plugins/dsh-roam/test/chinese-output.test.mjs      # 9 个工具输出必须中文
```
