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
| **P2** 配置与资产 | D2 配置文档 + 插件注入、D7 资产库（配额/版本） | 项目配置能变成 DSH 侧 preset；产物能入库、能算配额、能查版本 | 未开始 |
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
