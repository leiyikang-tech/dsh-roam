# 协作平台落地路线（用户选定：全量 C）

这份是执行文档，不是分析文档。分析在 [requirements-integration.md](requirements-integration.md)，这里只记：
**按什么顺序做、每步怎么算做完、现在在哪。**

范围：WorkBuddy 的 D1–D10 全部（60 条需求），但按 Roam 的定位改写为"控制面 + 协作记录"，
不做内容协同编辑、不做 IM、不做甘特。

---

## 一、阶段划分与判定标准

| 阶段 | 内容 | 做完的判定（可验收） | 状态 |
|---|---|---|---|
| **P1** 地基 | D1 项目容器、D3 成员与邀请、D4 角色矩阵 | 建项目→发邀请→申请→审批→入组→改角色→移除，全链路有测试；最后一名 admin 不能被弄没；**页面能点开** | **0.1.62 接口 + 0.1.63 页面** |
| **P2** 配置与资产 | D2 配置文档 + 插件注入、D7 资产库（配额/版本） | 项目配置能变成 DSH 侧 preset；产物能入库、能算配额、能查版本 | **D7 0.1.64；D2 配置+导出 0.1.70（注入需重启，热加载未验证）** |
| **P3** 动态与通知 | D8 三流动态、消息中心、D5 计划项 | 新人进项目第一眼能看见"最近谁动了什么"；待办能挂到任务 | 部分（项目动态已随 P1 落地） |
| **P4** 协作与分享 | D6 分享链接、多人同会话、交接包导出 | 甲干完的活，乙从链接看到全过程与产物并校验 | 部分（接续包 0.1.61 已可用） |
| **P5** 计量与治理 | D10 成本归集（token 计数）、配额、导出 | 项目卡片显示本月 token/调用/产物，每个数能追到事件 | 未开始 |
| **P6** 无人值守 | 插件收到派单自己起轮（绕开 goal 授权门） | 关闭 IDE，看板派单，机器自己干完并推事件 | 未开始（先决条件见分析文档 5.2） |

---

## 二、P1 已落地的内容（0.1.62）

### 数据模型

| 集合 | 关键字段 | 说明 |
|---|---|---|
| `project` | `projectId` `name` `instruction` `mountedSkills` `mountedConnectors` `visibility` `status` `assetQuotaBytes` | 配置字段先留好，注入在 P2 由插件做 |
| `project_member` | `memberId` `projectId` `principalId` `role` `status` `joinedAt` `invitedBy` | 角色 admin/editor/viewer；移除只改 status，留痕 |
| `project_invite` | `inviteId` `projectId` `token` `role` `status` `applicantId` `decidedBy` | 两段式：成员发链接、admin 放人 |
| `project_activity` | `projectId` `action` `actor` `detail` `at` | D8 动态流的第一块，不另造审计链 |

### 接口（契约包 `API-PL-PROJECT`，10 条）

| 方法 | 路径 | 语义 |
|---|---|---|
| POST | `/projects` | 建项目，创建者自动 admin |
| GET | `/projects` | 我参与的项目（带角色与人数） |
| GET | `/projects/{projectId}` | 详情（含成员与我角色） |
| GET | `/projects/{projectId}/members` | 成员列表 |
| POST | `/projects/{projectId}/invites` | 发邀请（任何成员） |
| POST | `/project-invites/{inviteId}/apply` | 申请人提交 |
| POST | `/project-invites/{inviteId}/decide` | 审批（仅 admin） |
| POST | `/projects/{projectId}/members/{principalId}/role` | 改角色 |
| POST | `/projects/{projectId}/members/{principalId}/remove` | 移除成员 |
| GET | `/projects/{projectId}/activity` | 项目动态 |

### 权限矩阵（把 WorkBuddy 那句空话写成可执行规格）

`packages/domain/src/project.ts` 的 `resolveProjectPermission()` 是纯函数，有单测：

| 动作 | viewer | editor | admin | 非成员 |
|---|---|---|---|---|
| `project.read` | ✅ | ✅ | ✅ | ❌ |
| `project.write`（建任务、传产物） | ❌ | ✅ | ✅ | ❌ |
| `project.admin`（成员/角色/审批） | ❌ | ❌ | ✅ | ❌ |
| `task.write` | ❌（**认领该任务时临时算 editor**） | ✅ | ✅ | ❌（认领者可） |

两条不变量（有测试）：
1. 项目至少留一名 admin —— 最后一名不能被降级或移除；
2. 不能把自己移出项目（避免把自己锁在外面）。

第三条边界（有意为之）：**"认领任务"抬高的只是该任务的写权限，不会外溢成项目动作**。

### 与 WorkBuddy 的差异（写清楚，不含糊）

| 点 | WorkBuddy | Roam | 为什么 |
|---|---|---|---|
| 角色档位 | 只说"任务角色与项目角色叠加决定" | 三档 + 纯函数 + 单测 | 企业审计要能解释 |
| 移除成员 | 未定义 | 只能软移除（status=removed）+ 留痕 | 误删即事故 |
| 邀请免审 | Teams 项目可开 | 未做（P3 再议） | 默认要治理，不要方便 |
| 项目配置 | 云端配置 + 自动注入 | 只存文档，注入在插件（P2） | DSH 能力集构建期固定，服务端下发不了 |

---

## 三、下一步（P2）需要先定的两件事

1. **配置注入的落点**：插件读 `/projects/{id}` → 在本地写 agent preset / skill 挂载。
   必须先确认"preset 目录能否由插件在运行时写"（不确定就要先做一次探针，别写完才发现写不进去）。
2. **资产配额的计量口径**：按 `size` 累加，还是按存储实际占用（去重后）？
   `project.assetQuotaBytes` 字段已留给前者；后者要改 artifacts 去重逻辑（同 sha256 只算一份）。

---

## 四、每一步都要留的痕迹

- 新操作进契约包 → `contracts/openapi` + `inventory` 重生成 + 计数（P1 后：REST 117 / 总 127 / 34 包）
- 新规则要有会红的用例（P1：11 条，含"最后一名 admin"与"认领不外溢"）
- 版本按 `0.x.y` 递增，台账记做了什么


---

## 五、页面（0.1.63）

`GET /projects-ui` 是 P1 的可见面：左侧我的项目、右侧成员表（角色可改、可移除）、动态流、邀请生成与审批。
身份口径与 `/board` 一致：配 OIDC 用会话，不配就嵌看板令牌并在页头明写"身份是共享的"。

![项目页](screenshots/projects-ui.png)

截图脚本：`node tools/projects-ui-shot.mjs`（真起服务、真开 chrome-headless-shell，落在 `dist/screens/`）。

页面上三处刻意的取舍：

1. **自己那一行没有"移除"按钮**，并标注"（我）"—— 服务端本来就会拒，界面不该让人白点一次。
2. **邀请是"生成 token 再审批"两段式**，不是"点一下就进来"：治理和传播分开。
3. **令牌模式下页头直说身份是共享的**，不假装有登录。

顺带修的一处底层缺口：`/auth/me` 原先只在 OIDC 模式下存在，静态令牌客户端无法问"我是谁"。
现在它也在 token 模式可用（会话优先，其次令牌），页面据此判断"自己那一行"。

## 六、P2 探针结果（preset 可写性）

- 位置：`<HARNESS>/.agent-presets/<slug>/{preset.yml, agent.cordis.yml}`，是普通目录普通文件，没有额外保护。
- 结论：**写是写得进去的**（和 `.credentials.yaml` 同级，插件以 danger-full-access 运行时具备写权限）。
- **未验证**：写完 Host 会不会立刻感知（是否有 watcher / 是否只在新会话生效）。
  P2 开工第一步就做这个验证——用一次"写一个测试 preset → 看它是否出现在可选列表"的探针，
  不通过就改用 `ctx.upstreamSkills` 或"生成到 profile 的 cordis patch"的路线。


---

## 七、D7 资产库（0.1.64）

### 接口（契约包 `API-PL-ASSET`，6 条）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/projects/{id}/assets` | 入库 v1（内容或引用已有工件），入库前先算配额 |
| GET | `/projects/{id}/assets` | 清单（不含内容）+ 当前用量 |
| GET | `/projects/{id}/assets/{assetId}` | 详情（含版本历史，不含内容） |
| POST | `/projects/{id}/assets/{assetId}/versions` | 追加版本（旧版保留） |
| POST | `/projects/{id}/assets/{assetId}/delete` | 软删除（配额立刻释放） |
| GET | `/projects/{id}/usage` | 配额 / 已用 / 按类型分布 |

### 三个必须同时成立的规则（都有会红的用例）

1. **配额算当前版本**，不是把历史版本相加 —— 否则用户会莫名其妙没空间
   （用例：v1=1000、v2=1500，用量必须是 1500）
2. **同内容再传幂等**，不造一个内容完全一样的新版本（返回 `duplicate:true`）
3. **权限一致**：viewer 能看不能传，非成员连看都不行（`POLICY_DENIED`）

另外两条边界：
- 单次 ≤1 MiB，超了明确拒并提示对象存储（和任务产物同一口径）
- 删除是软删：清单里消失、配额释放、内容留库可恢复，且写 `asset.deleted` 动态

### 页面上看得见

项目页现在有资产面板：用量条（已用/上限/个数）、文件上传、版本号与"共 N 版"、删除按钮。
截图：`docs/screenshots/projects-ui.png`（脚本 `node tools/projects-ui-shot.mjs` 可复现）。

## 八、已知不稳定项（不掩盖）

`plugins/dsh-roam/test/smoke.mjs` 在整套并行跑时偶发失败（单独跑与重跑均通过，两次全量里出现过一次）。
没有拿到失败明细（TAP 只给了 exitCode 1）。处理原则：**不加重试掩盖**，下次复现时抓 stderr，
定位到具体断言再修；在那之前把它记为已知不稳定项，不写进"全绿"。


---

## 九、D5 计划项（0.1.65）

### 取舍：不做里程碑、不做依赖、不做工时

只保留"谁在处理、什么时候开始/到期、到哪一步"。真要做甘特图就该用专业 PM 工具，
塞进看板只会得到一个人人不用的半成品。

### 状态规则写死在代码里，不靠"界面别点"

```
todo    → doing | done | blocked
doing   → done | blocked | todo
blocked → doing | todo          （不能直接 done）
done    → []                    （终态，要重开就新建一条）
```

被拒时返回 `STATE_CONFLICT` 并把 `allowed` 一起带回去，调用方不用猜。

### 谁能改：任务的当前持有者

- 任务没被认领：能读写任务的人都能加待办（离线补记、会前准备都合理）
- 任务被某人认领后：只有那个人能改他名下的待办，其他人只能看

否则"谁在处理"就说不清了——这和 P1 的认领/租约是同一套口径。

### 接口（契约包 `API-PL-PLAN`，6 条）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/tasks/{id}/plan-items` | 加一条待办 |
| GET | `/tasks/{id}/plan-items` | 某任务的待办 + 各状态计数 |
| GET | `/projects/{id}/plan-items` | 项目下所有待办（按到期排、逾期标出） |
| POST | `/plan-items/{id}/status` | 改状态（按转换表校验） |
| POST | `/plan-items/{id}` | 改内容/处理人/起止（不动状态） |
| POST | `/plan-items/{id}/delete` | 软删 |

### 顺带补的一处基础能力

**任务现在可以挂到项目下**（`POST /tasks` 带 `projectId`），且要求建任务的人是该项目成员
（否则"项目任务"就变成谁都能往里塞）。这是 D5 汇总视图的前提：没有 `projectId`，
计划项就只能按任务孤立地看。

### 页面上看得见

项目页的"计划"面板：`共 2 条，1 条逾期（todo 1 / doing 1 / done 0）`，
逾期行标红并注明"（逾期）"，每行一个"→ 下一步状态"按钮。


---

## 十、D8 三路动态 + 消息中心（0.1.66）

### 不改写入，只加读模型

已有的动态是两套各写各的：项目动作写 `project_activity`，任务动作写 `audit_event`（审计链，动它要付代价）。
所以这里**不改造写入**，只做一个只读合并读模型——"我错过了什么"应该只有一个入口。

### 三路

| stream | 内容 | 权限 |
|---|---|---|
| `project` | 某项目（或我参与的**所有**项目）的动作 | 必须是该项目 active 成员，否则 `POLICY_DENIED` |
| `task` | 某任务的动作（认领、状态、评论、产物） | 任务持有者 **或** 任务所属项目的成员 |
| `person` | 我做过什么（合并审计链 + 项目动作） | 只看自己 |

### 未读：按"人+项目"记水位线，不是每条打标记

- 没标过 → `EPOCH`，全部算未读（新成员第一次进来看得到"我错过了什么"）
- 标已读 → 水位线推到 now，**只进不退**（往回推会让已读的变未读）
- 给的时间在将来 → **夹到 now**（否则明天的消息也被预先读掉了）

"每条一个已读标记"会随事件数线性膨胀，而用户真正关心的只是"从哪儿开始没看"。

### 接口（契约包 `API-PL-FEED`，3 条）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/feed?stream=&projectId=&taskId=&since=&limit=` | 三路动态（带游标） |
| GET | `/feed/unread` | 未读汇总（按项目分组） |
| POST | `/feed/read` | 推水位线 |

### 页面上看得见

页头 `未读 10`、动态区 `标为已读` 与 `本项目未读 10 条`。标完立刻归零，再来新动作又变 1。


---

## 十一、D10 成本归集（0.1.67）

### 边界：只收 token 计数

这块唯一的真实风险不是"聚合算得对不对"，而是**顺手把内容也存下来**。
一旦开始上传内容，归集系统就变成内容留存系统，那是另一个合规问题。

所以写入接口做的是**白名单 + 明确拒绝**，不是"忽略未知字段悄悄存下"：

- 允许：`taskId` / `sessionId` / `model` / `inputTokens` / `outputTokens` / `cachedTokens` / `source` / `at`
- 出现 `prompt` / `messages` / `content` / `completion` / `transcript` → `INVALID_ARGUMENT` 并点名那个字段
- 出现任何其它未知字段 → 同样拒（防"以后加个字段顺手把内容带进来"）

用例里最重要的一条就是这个：三个内容字段各试一遍，都必须 400。

### 聚合口径

| 维度 | 说明 |
|---|---|
| `principal` | 谁烧的 |
| `model` | 哪个模型 |
| `day` | 哪天 |
| `task` / `project` | 归到任务/项目；任务没挂项目就显示"未归属项目"，不假装归到某处 |

项目归属在**写入时归一化**（任务 → 项目查一次并落库），不是查询时再 join——
这样任务后来换项目，历史用量仍能说清当时归谁。

### 可见面：默认只看自己

`usage.read.all` 作用域才给看全租户。成本数据比任务标题敏感，默认最小可见面。

### 配额不阻断

超了只在 `quota.overQuota` 标出来，写入照收。阻断属于策略层的事，归集只负责把话说清楚。

### 页面上看得见

动态标题右侧一行：`成本：本项目 21200 tokens · 仅我的口径`（有配额时显示 `本月 X / Y`）。

### 接口（契约包 `API-PL-USAGE`，4 条）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/usage/records` | 上报一次用量（白名单校验） |
| GET | `/usage/summary?from=&to=&groupBy=` | 汇总 + 配额状态 |
| GET | `/usage/export?format=jsonl\|csv` | 导出（只含计数与归属） |
| POST | `/usage/quota` | 设租户月度上限（需 `usage.read.all`） |


---

## 十二、D6 接力包与分享链接（0.1.68）

### 关键不是"打个 zip"，而是包里自带验证手段

拿到包的人不该需要信任导出方。所以包里有：

| 文件 | 用途 |
|---|---|
| `manifest.json` | 清单：事件链头、操作记录数、产物逐项 sha256、每个文件的 sha256 |
| `events.jsonl` | 事件链（每行带 seq/hash/prevHash），可离线逐行重算 |
| `audit.jsonl` | 操作记录（认领/产物/检查点），给人看上下文 |
| `checkpoint.json` | 续跑要点（`task.resumePoint`，原来读错了集合） |
| `artifacts/` | 产物原文件 |
| `README.md` | 怎么验：四步，全是标准工具能做的事 |

### 三个踩出来的坑（都写进了 README，因为验证方会踩一样的）

1. **哈希覆盖整条事件，不是 `payload` 字段**
   一开始只导出 `payload`，验证方怎么算都对不上。现在原样导出整条事件（去掉 `hash` 自身）。
2. **链起点是字面量 `genesis`，不是 `null`**
   第一行的 `prevHash` 是 `'genesis'`；按 `null` 校验第一行永远失败。
3. **canonical 是"键名排序 + 紧凑 JSON"，并且与 prevHash 之间有一个换行**
   `sha256(canonical(event) + "\n" + prevHash)`。少那个换行也对不上。

这三条不是文档补充，是测试逼出来的：`handoff.test.ts` 里有一份**自己实现的 canonical**（不 import 被测代码），
模拟"外人不信我们"的验证路径。

### 导出是确定的

同样输入产出同样字节（时间戳取自事件与检查点），所以 `sha256` 可以直接用来做"这份包有没有被改过"的比对。

### 分享链接

只存 `sha256(token)`，库里没有能直接用的 token；撤销只有创建者能做。
（公开只读页面还没做——见下面的"没做的"。）

### 自动检查

`node tools/handoff-drill.mjs`：真起服务、真建任务、真导出、**真解压并自己重算**，12 项全过。
产物落 `dist/handoff-demo.zip`（5 KB，6 个文件）。

### 没做的（明说）

- `/share/{token}` 的公开只读页面：路由要绕开鉴权钩子，属于 server 层改动，下一轮做。
- 多人同会话（两个 principal 驱动同一个任务会话）：与"任务级事件链 + 租约"有冲突，需要先定规则。


---

## 十三、公开只读分享页（0.1.69）

`GET /share/{token}`（免鉴权）+ `GET /share/{token}/data.json`。

![分享页](screenshots/share-page.png)

### 边界写在页面里，不写在文档里

页面只给：标题、状态、目标、计划项（标题/状态/到期）、产物清单（名字/大小/**短**哈希）。
不给：事件链、产物内容、内部 taskId、租户标识。四条都有用例盯着（`share-page.test.ts`）。

### 打不开要说清为什么

| 情况 | 状态码 | 页面 |
|---|---|---|
| token 不存在 | 404 | 「链接打不开」 |
| 已撤销 | 410 | 「链接已失效」+ 撤销说明 |
| 已过期 | 410 | 「链接已失效」+ 过期时间 |
| 任务已删 | 404 | 「链接打不开」 |

一开始想过"都返回 200 空页"省事——那会让人以为任务真的没内容。

### 不知道谁在看

不种 cookie、不记 IP/UA，只累计被查看次数（页面上显示"被查看 N 次"）。
用例里专门断言 `set-cookie` 为空。

### 跨租户索引

公开访问只有 token，不知道该去哪个租户查。所以在固定租户 `__share` 下放一条索引
（只放 tokenHash、tenantId、shareId、taskId、expiresAt），索引文档的 **id 就是 tokenHash**：
库里没有任何地方存明文 token。

### 自动检查

`node tools/handoff-drill.mjs` 扩到 **16 项**，新增：公开页免登录可看、页面不含产物内容、
公开 JSON 有标题与产物清单、撤销后 410。
截图：`node tools/share-ui-shot.mjs` → `dist/screens/share-page.png`（无头浏览器、不带任何 cookie）。


---

## 十四、D2 项目配置与 preset 导出（0.1.70）

### 先说结论：能做到哪一步，做不到哪一步

| 能力 | 状态 | 依据 |
|---|---|---|
| 项目配置（指令/挂载技能/配额）能读能改 | **能** | 0.1.70 实现，If-Match + admin 限定 |
| 配置能导出成 DSH preset 包（zip，可直接放进去用） | **能** | `GET /projects/{id}/preset-package` |
| 导出后"立刻在会话里生效"（热注入） | **不能** | 插件只有 `tools/pre-execute` 钩子，没有系统提示注入的口子 |
| 放好 preset 后是否需要重启 | **需要**（热加载未验证） | preset 是 Host 启动时读的；GUI 的 preset 接口需登录、日志无相关记录，插件侧无法确认 |

### 为什么不做"看起来生效了"的假注入

我查了插件能拿到的钩子：这份插件里唯一注册过的事件是 `tools/pre-execute`
（`boot/v1.js:1826`，工具调用前拦截）。没有"往系统提示里塞上下文"的入口。

硬做一个"每次对话前偷偷改点什么"的东西，会得到一个**看起来生效、实际取决于模型是否照做**的半成品——
那比诚实地说"要重启"更糟。所以这里的交付是：

1. 配置进得了系统、改得安全（If-Match，409 带回当前版本）；
2. 能导出成标准 preset 包，README 里四步说清怎么装、为什么要重启；
3. 响应体里直接写 `applies: "restart-required"` 和一行说明，避免调用方误会。

### 接口（契约包 `API-PL-CONFIG`，3 条）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects/{id}/config` | 成员可读，返回 version 供 If-Match |
| PUT | `/projects/{id}/config` | 仅 admin；必须带 If-Match，版本不符 409 |
| GET | `/projects/{id}/preset-package` | 导出 zip：manifest + README + preset.yml + agent.cordis.yml + config.json |

### 页面上看得见

项目页多了"项目配置"（改指令与挂载技能，保存时带 If-Match）与"导出 preset"两个按钮。

### 顺带补的一条自动检查（这轮挨了三次打）

项目页这轮被我改坏了三次，症状都是**整页白屏、控制台无报错**：
一次少个右括号，一次绑定了不存在的 `<dialog>`。

于是加了 `apps/roam-api/test/pages-script.test.ts`：
- 用 V8 解析两个页面的内联脚本（语法错立刻红）；
- 把脚本里 `el("x")`/`bind("x")`/`getElementById('x')` 引用的 id 全抓出来，逐个确认 HTML 里存在。

另把页面里的直接赋值 `el("x").onclick = …` 换成 `bind("x", …)`：缺元素时只跳过并 warn，不再把整段脚本带崩。


---

## 十五、P6 无人值守：能到哪一步（0.1.71）

### 结论

| 能力 | 状态 | 依据 |
|---|---|---|
| 一条会话把看板任务**从头跑到尾**（认领→事件→检查点→产物→用量→完成） | **能** | `tools/unattended-drill.mjs` 9/9 |
| 跑完是终态、别人抢不走、事件链可校验 | **能** | 同上（含"已完成不可重开"） |
| **完全无人工**的"任务出现就自动开跑" | **不能** | 见下 |

### 为什么"无人工自动开跑"做不到（三条硬依据）

1. `dsh --profile desktop` 被 Electron 独占：`error: profile "desktop" is managed exclusively by the Electron application`；
2. `dsh --profile web` 只是起 UI，**没有 headless prompt 入口**（`--help` 只有 host/port/tls 之类）；
3. 插件只暴露 `tools/pre-execute` 一个钩子（`plugins/dsh-roam/boot/v1.js` 里唯一注册的事件），
   没有"创建会话 / 注入提示"的能力。

再加一条产品层面的：`create_goal` 需要**直接的人类请求**才成立。
这不是缺陷——"看板往队列里塞一条任务，机器就自己开始烧 token"本来就不该是无门槛的。

### 所以现实的形态是：一次授权 + 循环驱动

1. 人打开一次授权（"按看板把活干完"）；
2. 之后每一轮：会话自己 `roam_task_list` → `roam_task_claim`（拿租约）→ 干活 →`roam_task_update`
   → 写事件/检查点/产物/用量 → 完成；
3. 中途无人工介入，人只需要事后看板与动态。

这个会话本身现在就是按这个模式在跑（goal 的自动轮次）——所以这不是纸面推演。

### 演练覆盖了什么

`node tools/unattended-drill.mjs`（真起服务，9 项）：
待办存在 → 会话自己找活 → 认领拿租约 → **别人抢不走（409）** → 写两条链上事件 →
交产物 → 写检查点 → 报 5300 tokens → 任务 COMPLETED → 事件链 `{ok:true, checked:2}` →
产物可列 → 用量归到该项目 → **已完成不可重开（409 终态）**。

### 还缺什么（如果要真的"无人"

- 一个受控的派发入口（比如"每天 9 点把 QUEUED 里最老的一条派给某个 preset"）——
  这需要用户明确要求我建定时任务；目前没有。
- 成本护栏：无人跑必须有 token 上限与"最多跑几条"的硬限制，现在只有归集（`/usage/quota` 记账），
  没有"超了就停"。这条不做，就不该开真无人。


---

## 十六、多人协作：用 1:n 接力，而不是照搬 1:1（0.1.72）

### 为什么不照搬 WorkBuddy 的"任务↔会话 1:1"

DSH 这边一个会话是一个上下文，Roam 这边一条任务是一条**事件链 + 租约 + 检查点**。
硬做成 1:1，就会出现"任务换人 = 换任务"、"上下文断了链就断了"这类问题。
所以选的是 1:n：**一条任务可以由多个会话接力，链只有一条。**

### 接力链长什么样

```
A 认领 → 写事件 → 交产物 → 写检查点 → 放回待办（交回给大家）
                                          ↓
                        B 申请接手 → 所有者批准 → B 认领
                                          ↓
                  B 读 A 的检查点与产物 → 事件链接着写 → 完成
```

### 这轮真的踩到一个坑：放回待办不清人，任务就成了孤岛

原来 `PAUSED → QUEUED`（放回待办）只改状态，**认领人还挂在身上**，而系统又没有"释放"入口。
结果：A 交回之后，B 认领会被"任务已被 alice 认领"挡住，A 自己也没有交出的动作——任务谁都拿不动。

修法：放回待办时清空 `assignee`/`leaseExpiresAt`/`claimedDeviceId`，并把 `leaseEpoch` +1
（旧设备手里的凭据立刻失效，免得它以为任务还是自己的继续往里写）。

### 权限仍在：共享板不是"谁手快谁拿走"

别人接手要先 `POST /tasks/{id}/approval {decision:"request"}`，
所有者 `decision:"approve"` 之后才拿得走；没批准就是 422 `POLICY_DENIED`。

### 自动检查

`node tools/relay-drill.mjs`（真起服务，**12/12**）：

A 干一半留检查点 → 放回待办后 `assignee=""`、`epoch` 2 → 没批准 B 被拒（422 POLICY_DENIED）
→ B 申请（pending）→ 所有者批准（approved）→ B 认领（epoch 3）→ 读到 A 的检查点与产物
→ 事件 `seq 1 → 2` 接着涨、链仍完整 → B 完成。

另有 4 条单测把同样的规则钉住（`apps/roam-api/test/relay.test.ts`）。


---

## 十七、预算刹车：超了真的会停（0.1.73）

### 之前缺的是什么

之前只有记账：汇总里写 `overQuota: true`，但**该开的活照开**。
"知道超了"和"超了就停"是两件事——上一轮说"没有成本护栏就不该开真无人"，指的就是这个。

### 现在的规则

| 配置 | 行为 |
|---|---|
| 不配预算（默认 `enforce:false`） | 只记账，绝不拦人（不能因为没配就挡住所有人） |
| `enforce:true` + `monthlyTokens` 用完 | **认领新活 422**，带回 `scope/limit/used` |
| `enforce:true` + `perTaskTokens` 用完 | 这条任务不能重开，**别的任务照跑**（不连坐） |
| 已经在跑的任务 | **不掐断**——中途杀掉跑到一半的 Agent 比让它跑完更贵，也更难解释 |

拒绝时不能只说"超预算了"，要说清**哪个口径、上限多少、已经用了多少**，
否则人没法判断是该加预算还是该少派活：

```json
{"error":{"code":"POLICY_DENIED","message":"本月预算已用完（11000/8000 tokens），不再开新活",
  "details":{"scope":"tenant-month","limit":8000,"used":11000}}}
```

### 为什么刹车点选在"认领"

认领是"要开始花钱"的那一刻。放在这里拦，代价最小：不打断正在跑的东西，
也不会出现"跑完了才发现超了"的烂账。

### 自动检查

- `node tools/budget-drill.mjs`（真起服务，**7/7**）：没配预算不拦 → 配 8000 开刹车 →
  预算内能认领 → 用爆后认领 422 且 `limit=8000 used=11000` → **关掉刹车立刻恢复**（可逆）→
  汇总里能看到预算与开关状态
- `apps/roam-api/test/budget.test.ts` 6 条单测：默认不拦、月度拦截、单任务拦截不连坐、
  跨月不误伤、改预算要 `usage.read.all`、汇总暴露 `budget`

### 边界（写清楚，免得被当成无限安全）

- 这是**事前的额度闸门**，不是"实时计费"：预算按已上报的 `usage_records` 计算，
  上报滞后就会滞后一点才拦住；
- 只拦"开新活"，不拦"继续写事件/产物"——正在跑的任务该收尾就收尾。


---

## 十八、必测清单的自动化覆盖（0.1.74）

清单是 72 项 AUTO + 22 项 MANUAL。这轮把 AUTO 的覆盖从 **34 项提到 54 项**（另有 7 项静态一致性检查），
并且新增了 [checks-status.md](checks-status.md) 说明"哪些还没自动化、为什么"。

### 补进来的 20 项

分页与排序（3.1/3.2/3.4/3.9b）、状态机（4.2/4.4/4.5/4.7）、越权（1.7）、
讨论（5.4/5.7/9.4/10.5）、A2A（6.3/6.4/6.7）、契约（6.8/8.1）、安全（12.4/12.8）。

新增静态执行器 `tools/checklist-static.mjs`（7 项）：账本可读、outbox 无残留、版本一致、
渲染器签名、错误码枚举完整、schema 显式 `additionalProperties`、代际指向当前版本。

### 两处是检查逼出来的真问题

1. **agent card 的 url 写死 7788**：换端口部署后卡片里的地址打不开，而文档里看起来是对的。
   改成"显式配置 > 请求 host > 兜底"。
2. **3.1 在空板上误报**：空板 `hasMore=false` 是正确行为，是检查写错了（没种够数据就验游标）。

### 12.4 的判定方式

token 模式页面会嵌只读令牌（已知取舍），OIDC 模式不该嵌。执行器按 `/auth/me` 的 `via` 判断：
token 模式 SKIP 并写明原因，OIDC 模式若仍嵌则 FAIL。


---

## 十九、工具层检查：卡片说的话算不算数（0.1.75）

3.5/3.6/3.7/3.8/5.5 这五项，HTTP 面看不出来——它们验的是**工具卡片说了什么**。
所以新写了一个执行器 `tools/tool-layer-check.mjs`：

1. 起真服务，种 7 条任务 + 2 条讨论；
2. 直接 import 插件的 `impl/v1.js`，用假 `ctx` 把 11 个工具定义抓出来；
3. 调工具的 `run()`，断言它返回的东西。

| 项 | 断言 | 结果 |
|---|---|---|
| 3.5 | `limit=3` 时出现"还有更多" | PASS |
| 3.6 | 工具前 3 条 id 与 HTTP 完全一致 | PASS |
| 3.7 | `counts` 求和 = 工具自己的 total | PASS（7/7）|
| 3.8 | `localCount + remoteCount >= total` | PASS（mode=shared local=0 remote=7）|
| 5.5 | 讨论渲染有真实 `#seq` 与作者 | PASS |

### 第一次跑，3.7 是假失败

报"求和 14 / total 7"。查下来不是代码错，是**检查环境没隔离**：
插件读的是用户真实的 `roam-ledger/tasks.json`（7 条），加上测试服务的 7 条合并成 14——
合并去重本身是对的，是检查把用户数据算进去了。

修法：`DSH_HOME` 指到临时目录再 import。
教训写进文档：**凡是"插件读本地状态"的检查，都要先把账本隔离掉**，
否则会得到一个看起来很严重、实际是环境脏的失败。

### 覆盖进度

| 执行器 | 项数 |
|---|---|
| checklist-run（HTTP 行为） | 54 |
| checklist-static（一致性） | 7 |
| tool-layer-check（工具渲染） | 6 |

AUTO 覆盖 **60 / 72**。剩下 12 项：2.4/2.5（客户端降级与超时）、7.5（需要第二台机器）、
11.1/11.5（Host 内 plugin_manager）、12.1–12.7（需要真 IdP）。


---

## 二十、跨机去重与手工清单（0.1.76）

### 7.5 跨机去重：自动化了

`node tools/dedupe-drill.mjs`（8 项，全过）：起一个控制面实例，本机工具建 3 条（写账本 + 推控制面），
再由"别人"直接在控制面建 3 条（本机账本没有）。列看板时本地 3 + 远端 6，其中 3 条同 id。

断言：无重复 id、`total=6` 而不是 9、本机每条只出现一次、对端每条都在、拆分能解释总数、
`counts` 按去重后算。

这是"本机 + 对端"最容易出双份的地方，现在有回归保护了。

### 手工清单：把剩下的写得能照着做

[manual-checks-handout.md](manual-checks-handout.md) 把 22 项 MANUAL + 11 项环境依赖项分了五组：

| 组 | 项数 | 大概耗时 |
|---|---|---|
| A 本机就能验 | 8 | 4 分钟 |
| B 需要第二台机器/第二个人 | 4 | 3 分钟 |
| C 需要真界面 | 6 | 2 分钟 |
| D 需要 IdP | 7 | 3 分钟 |
| E 依赖 Host 内部操作 | 3 | 1 分钟 |

每项都写"在哪看 / 看什么 / 什么算通过"。比如 1.6 令牌落盘那项，通过标准不是"没有明文"，
而是"有明文，且你能说清这台机器只有你用"——它是已知取舍，写出来是为了别当成没发生。

### 为什么不再硬塞自动化

剩下这些要么要第二台物理机、要么要真 IdP、要么要 Host 内的 plugin_manager。
用假环境模拟出的"通过"没有意义，还会掩盖真问题。所以宁可留白，也不假装绿灯。
