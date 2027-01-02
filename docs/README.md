# DSH Roam 交付说明（从这里开始读）

一份跨设备、跨人的任务协作层：任务在 DSH 里被建、被认领、被执行、被交接，
换台电脑或换个人都能接着干，成本能归到人和项目上，超预算会真的停下来。

这份文档是**入口**。想深入某一块，看文末的"深入阅读"。

---


> 想先看效果：`node tools/demo-fusion.mjs`（约 8 秒，12 步，每步说清证明了什么）。
> 细节见 [fusion-demo.md](fusion-demo.md)。

## 一条命令看它到底绿不绿

```bash
node tools/verify-all.mjs          # 全部 22 项（约 145 秒）
node tools/verify-all.mjs --fast   # 跳过核心单测（约 40 秒）
```

输出是一张表：类型检查、契约门禁、核心单测、插件单测、一致性、六个演练、工具渲染。
任何一项失败退出码 1。

当前状态（0.1.117）：

```
15/15 项通过（60 秒）
类型检查 0 错误 ｜ 契约门禁 PASS（158 / 168 / 41）｜ 核心 699 / 0 ｜ 插件 79 / 0
清单·一致性 7 项 ｜ 文档审计通过 ｜ 六个演练 ｜ 工具渲染 6 项 ｜ 清单·行为 48 通过 / 0 失败 / 6 跳过
```

---

## 它能干什么（D1–D10 对照）

| 需求 | 做成了什么 | 怎么验 |
|---|---|---|
| **D1/D3** 项目容器与成员邀请 | 项目空间（选择/新建）、建项目、**直接加人**、生成邀请、用令牌加入、待审批列表、批准→成为成员、动态 | `project.test.ts`（18 例）+ `ui-click-check.mjs`（17 项真点）|
| **D4** 角色与权限矩阵 | admin > editor > viewer；最后一个 admin 不能降级；不能移除自己 | 同上 + 页面「我的角色」 |
| **D2** 配置与注入 | 项目指令可读可改（If-Match 防覆盖）；导出 DSH preset 包（**需重启生效**）| `project-config.test.ts` + 页面「项目配置 / 导出 preset」|
| **D7** 资产库与配额 | 上传/版本/软删/配额，超额明确拒 | `assets.test.ts`（9 例）|
| **D5** 计划项 | 建计划项（项目页可选任务）、状态机、逾期红标、项目聚合 | `plan.test.ts` + `ui-tour.mjs` |
| **D8** 动态流与通知 | 项目动态 + 未读水位（单调、不倒退）| `feed.test.ts` |
| **D6** 分享与多人协作 | 接力包 zip（可校验）、公开只读页（真点过：只读、计数、410）、**多人接力** | `handoff-drill.mjs` 16/16、`relay-drill.mjs` 12/12、`ui-tour-share.mjs` 7/7 |
| **D10** 治理与成本 | token 归集（只收计数不收内容）+ **预算硬刹车** | `budget-drill.mjs` 7/7 |
| 任务接续 | 事件链（可校验）+ 检查点 + 租约围栏 | `continuity-drill.mjs` |
| 无人值守 | 一次授权后会话可把任务从头跑到尾 | `unattended-drill.mjs` 9/9 |

---

## 装起来

```bash
# 1. 装插件（Windows PowerShell）
dsh plugin add dist/local-dsh-roam-0.1.90.tgz

# 2. 起控制面（可选；不起就是纯本机模式）
node apps/roam-api/src/index.ts        # 默认 7788
```

完整步骤（含公司 IDaaS 登录、PostgreSQL、多机）见 [install-one-step.md](install-one-step.md)。

装完自查：让会话跑 `roam_diagnostics`，应看到 **11 个工具**、版本号与安装包一致。

---

## 三条边界（先说清，别指望它做不到的事）

1. **完全无人工的自动开跑做不到**：`dsh --profile desktop` 被 Electron 独占，
   `--profile web` 只有 UI 没有 headless prompt 入口，插件只暴露 `tools/pre-execute` 一个钩子。
   现实形态是**一次人工授权 + 循环驱动**（见 [program §十五](project-collaboration-program.md)）。
2. **配置注入要重启**：preset 是 Host 启动时读的，热加载未验证。所以导出的是"包 + 说明"，
   不是"实时生效"（见 §十四）。
3. **token 模式页面会嵌只读令牌**：已知取舍。OIDC 模式下不嵌（见 [checks-status.md](checks-status.md)）。

---

## 怎么确认它真的能用

机器能跑的都自动跑了（61/72 项 AUTO）。剩下需要人看的，整理成
[manual-checks-handout.md](manual-checks-handout.md)：五组，约 10 分钟，每项写清
"在哪看 / 看什么 / 什么算通过"。

```bash
node tools/checklist-run.mjs --base http://127.0.0.1:7788 \
     --token "Bearer <令牌>" --board-token "Bearer <只读令牌>"   # 行为 54 项
node tools/checklist-static.mjs                                  # 一致性 7 项
node tools/tool-layer-check.mjs                                  # 工具渲染 6 项
```

---

## 版本纪律

- 只升小版本：`0.x.y`，**没有明确指示不进 1.x**
- 每次发版记 [version-ledger.md](version-ledger.md)：版本、时间、改了什么、验证结果
- 当前 **0.1.90**，已用 89 个版本号

---

## 深入阅读

| 想知道什么 | 看哪 |
|---|---|
| 每个阶段怎么做的、踩了什么坑 | [project-collaboration-program.md](project-collaboration-program.md)（20 节）|
| 必测清单本体 | [mandatory-checks.md](mandatory-checks.md)（72 AUTO + 22 MANUAL）|
| 自动化覆盖到哪、还差什么 | [checks-status.md](checks-status.md) |
| 要人点的部分 | [manual-checks-handout.md](manual-checks-handout.md) |
| 版本账 | [version-ledger.md](version-ledger.md) |
| 任务接续与事件链 | [task-continuity.md](task-continuity.md) |
| 五份研究材料怎么合的 | [requirements-integration.md](requirements-integration.md) |
| 哪些文档旧了、为什么还留着 | [docs-audit.md](docs-audit.md) |

---

## 目录速览

```
apps/roam-api/          控制面（Fastify）+ 看板页 + 项目页 + 公开分享页
packages/domain/        业务规则（项目/任务/计划/资产/动态/用量/接力/配置/预算）
packages/api-runtime/   HTTP 适配层（鉴权、幂等、错误语义）
contracts/openapi/      OpenAPI 1.1（142 REST / 152 总操作 / 40 契约包）
plugins/dsh-roam/       DSH 插件（kernel 冻结层 → boot 热层 → impl 实现层）
tools/                  演练与检查脚本（verify-all 是总入口）
docs/                   说明、清单、版本账、截图
```
