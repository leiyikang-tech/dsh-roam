# 文档体检结果（0.1.78）

`docs/` 下有 54 份文档，横跨 77 个版本。这份记录**哪些还准、哪些是快照、哪些已经不准**，
以及每份的处理方式。

跑法：

```bash
node tools/docs-audit.mjs            # 表格：每份文档最后提到的版本、落后多少个版本
node tools/docs-audit.mjs --check    # 只对"没复核过的旧文档"报错（可进 CI）
node tools/docs-audit.mjs --json     # 机器可读，写 dist/docs-audit.json
```

## 判定方法（以及它的局限）

只做一件事：**这份文档最后提到的版本号离当前版本多远**。
落后 ≥20 个版本 → `STALE`；8–19 → `DRIFT`。

它是个**发现器，不是判官**：一份 0.1.15 写的机制说明（比如"为什么用轮询而不是长连"）
到现在仍然完全正确——版本号只是当时的举例。所以"旧"不等于"错"，
每份被判旧的文档都要么更新、要么在 `docs/docs-review.json` 里记下"它为什么旧但仍然正确"。

`--check` 只对**没登记的**旧文档报错，就是这个道理。

## 处理结果

| 处理 | 份数 | 做法 |
|---|---|---|
| 加"历史快照"横幅 | 8 | 顶部标明写于哪个版本，并指回 [README.md](README.md) |
| 登记为"已复核，仍然正确" | 21 | 写进 [docs-review.json](docs-review.json)，附一句理由 |
| 更新数字 | 1 | [requirements-integration.md](requirements-integration.md) 的对照基线改为当前 152 操作 / 40 包 |

### 加了横幅的 8 份（它们是快照，不是活文档）

| 文档 | 停在 |
|---|---|
| implementation-status.md | 0.1.2 |
| deployment-status.md | 2026-12-29 |
| sprint0-plan.md | 开工前 |
| roadmap.md | 2026-12-25 |
| demo.md | 0.1.x |
| open-source-plan.md | 0.1.x |
| market-scan.md | 2026-12-27 |
| cross-machine-sync.md | 0.1.14 |

横幅长这样：

> ⚠️ **历史快照（0.1.2）**：当时的口径分档（已验证/仅单测/未完成）。本文保留当时的样子，不随版本更新。
> 当前状态请看 README.md（交付说明）与 version-ledger.md（版本账）。

### 登记为"仍然正确"的 21 份

分两类：

1. **活文档但版本号来自条目**：[mandatory-checks.md](mandatory-checks.md)（清单本体，里面的版本号是各条目的验证时间）
2. **机制/方法论说明**：architecture、why-polling、why-restart-again、audit-and-testing、testing-discipline、
   board-testing、restart-gate、plugin-recovery、task-provenance、task-discussion、a2a-gateway-and-card、
   upgrade-without-restart、two-machine、two-machine-mechanism、deploy-vps、multi-node、
   control-plane-startup、branch-and-release、npm-publish

这些的共同点：**里面的版本号只是举例，讲的事没变**。

## 审计工具自己先错了一次

第一版拿"小版本号"相减来判断新旧。但这个项目一直是 `0.1.x`——小版本号永远是 1，
于是所有文档都显示"落后 0 个版本"，等于什么都没查出来。

改成 `minor*10000+patch` 折算成可比的数（0.1.77 → 10077）之后才看出 23 份 STALE。

这条记在这里，是因为它很典型：**检查工具本身出问题时，它的输出看起来是"一切正常"**，
比直接报错更难发现。
