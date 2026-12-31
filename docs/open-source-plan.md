# 开源发布计划（GitHub + npm → dsh market）

> ⚠️ **历史快照（0.1.x）**：开源发布计划。本文保留当时的样子，不随版本更新。
> 当前状态请看 [README.md](README.md)（交付说明）与 [version-ledger.md](version-ledger.md)（版本账）。

> 状态：骨架已生成并自测通过（`D:\work\dsh-roam-comm`，24 项测试、`npm pack` 12.6 kB→17.7 kB 带 dist）。
> 本章写"怎么发出去"，以及发布前必须满足的门槛。

## 1. 两个仓库

| 仓库 | 内容 | 许可 | 依赖关系 |
|---|---|---|---|
| `dsh-roam/comm` | 通讯层（transport / discovery / guard） | MIT | **零依赖**，可独立使用 |
| `dsh-roam`（主仓库） | 控制面 + 插件 + 契约 | MIT | 依赖 `@dsh-roam/comm` |

关系原则：**主仓库可以依赖 comm，comm 不依赖主仓库**。反过来就是架构倒退。

## 2. 发布物清单

### 2.1 npm

| 包 | 版本策略 | 发布命令 |
|---|---|---|
| `@dsh-roam/comm` | 语义化；破坏性变更升 major | `npm publish --access public` |
| `@local/dsh-roam`（插件） | 每次改动必须 bump（同版本重装会被拒） | 改名为 `dsh-roam` 后 `npm publish` |

发布前检查：

```bash
npm run build          # tsc -p tsconfig.build.json → dist/
npm test               # 24 项
npm pack --dry-run     # 确认 files 只含 dist/src/docs/README/LICENSE
node -e "import('./dist/index.js').then(m=>console.log(Object.keys(m).length))"
```

`exports` 指向 `dist/*.js`（不是 `.ts`），否则使用者必须加 `--experimental-strip-types` 才能用——
这是发布前最容易踩的坑，已修正。

### 2.2 dsh market

DSH 的市场由 `dshmarket` 插件消费 `awesome-dsh-plugin.com` 的注册表（17,665 条索引，
字段 `name/owner/url/page/category/description`）。要出现在里面：

1. 包在 npm 上可安装（`dsh` 字段 + `keywords` 含 `dsh-plugin`）；
2. `package.json` 必须有 `dsh.bundle.patch`（我们已有）；
3. 仓库公开、README 有安装与验证步骤（我们已有 `plugin-install.md`）；
4. 向注册表提交（PR 或站点表单）——**具体提交入口〔待核验〕**，需在
   `awesome-dsh-plugin.com` 上确认当前流程。

> 结论：npm 发布是可自动化的；市场收录目前依赖人工提交，发布时按站点当下的说明走。

## 3. GitHub 仓库设置

| 项 | 值 |
|---|---|
| 默认分支 | `main`，保护：要求 CI 通过 + 1 个 review |
| CI | `.github/workflows/ci.yml`：`node --test` + `tsc --noEmit` + `npm pack --dry-run` |
| 议题模板 | bug / adapter proposal（新增协议必须先有 issue） |
| 标签 | `good-first-adapter`：mDNS、K8s、Consul、OPA、QUIC、gRPC |
| 许可 | MIT + `CONTRIBUTING.md` 里的四条硬规则 |

`CONTRIBUTING.md` 的四条规则（已写入）：

1. 零运行时依赖；
2. 适配器加文件、不加接口宽度；
3. 每个适配器必须有契约测试（成功 + 拒绝路径）；
4. 安全默认：拒绝优先、明文拒绝、跨租户拒绝；
5. 永不执行——不得出现 `exec/spawn/eval`。

## 4. 版本与兼容

- `@dsh-roam/comm` 0.x 阶段允许破坏性变更，但必须写 `CHANGELOG`；
- 进入 1.0 的条件：三个以上外部适配器合入、`GuardDecision` 与适配器接口半年无破坏性变更；
- 主仓库对 comm 用 `^0.x` + 精确锁定，避免被上游破坏。

## 5. 发布节奏

| 阶段 | 内容 | 出口 |
|---|---|---|
| P0 | comm 拆仓完成、CI 绿、npm 可安装 | `npm i @dsh-roam/comm` 能 import |
| P1 | 首批适配器：mDNS、K8s、Consul | 三个适配器各带契约测试 |
| P2 | 插件改名 `dsh-roam` 并上 npm | `npm view dsh-roam` 有结果 |
| P3 | 提交 dsh market | 市场页可搜到 |
| P4 | 主仓库开源 | README 有端到端演示 |

## 6. 开源前必须清掉的东西

| 项 | 原因 |
|---|---|
| `@local/` scope | 私有 scope，别人装不了 |
| 硬编码本机路径（`%APPDATA%`） | 改为环境变量 + 默认值 |
| 任何 token / 内网地址 | 用 `git secrets` 扫一遍 |
| `docs/` 里未核验的内网信息 | 设计文档按公开口径重写 |

## 7. 已完成 / 待办

| 项 | 状态 |
|---|---|
| comm 独立仓库骨架（src/test/docs/CI/LICENSE/CONTRIBUTING） | ✅ 已生成，24 项测试通过 |
| `dist` 构建 + `exports` 指向 js + `types` | ✅ `tsc` 通过，纯 node 可 import |
| `npm pack` 校验（17.7 kB / 19 文件） | ✅ |
| 插件改名 `dsh-roam` | ⬜ 需 bump 到 1.0 前完成 |
| GitHub 建仓并推送 | ⬜ 需要账号与 remote |
| npm 发布 | ⬜ 需要 token |
| 市场提交 | ⬜ 需确认提交入口〔待核验〕 |
