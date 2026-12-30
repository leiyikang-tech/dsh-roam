# 任务板与讨论板的测试

两个板子，两套测法：**接口层**（快、进 CI）+ **浏览器层**（慢、抓真问题）。

## 一、接口层（`npm test`，默认跑）

`apps/roam-api/test/board.test.ts`（7 条）：

| 用例 | 钉住什么 |
|---|---|
| GET /board 返回可直接打开的页面 | 页面存在、不是空白 |
| POST /tasks 建任务 | taskId 与 id 一致、状态 QUEUED |
| transition 走状态机 | 合法通过、非法 409 且状态不变 |
| demo/seed 幂等 | 重复执行不重复灌 |
| 不带 Bearer 一律 401 | 只读面也必须鉴权 |
| **页面自带讨论抽屉与幂等键** | 回归：曾经页面不带 `Idempotency-Key`，浏览器里所有写都会 400 |
| **没有幂等键的写请求被拒绝** | 明确这是服务端强制，不是可选项 |

`apps/roam-api/test/discussion.test.ts`（6 条）钉住讨论的追加语义、seq、渠道、A2A 入线。

## 二、浏览器层（`node tools/board-ui-check.mjs`）

真 Chromium 打开 `/board`，用点击而不是"猜 DOM"：

```
CHROMIUM_PATH=<chrome.exe> node tools/board-ui-check.mjs [baseUrl]
# playwright 不在仓库里时：PLAYWRIGHT_MODULE=<...>/playwright/index.mjs
```

14 项检查：

1. 7 个状态列都渲染出来（待办/进行中/等待/暂停/已完成/失败/已取消）
2. 卡片数、列计数、页头「共 N 个任务」与接口数据一致
3. 中文标题不乱码、不出现 `??????`
4. 点「＋ 新建任务」提交后，卡片出现在待办列
5. 点卡片上的「开始」，卡片移到进行中
6. 点「讨论」打开抽屉，读到已有条目（作者@设备、渠道、时间、seq）
6b. 点条目上的「回复」→ 回复条标出 `#N` → 发送后新条目带「回应 #N」
6c. 点条目上的「更正」→ 类型自动切 `retract` → 原条目变暗并标「已被 #N 更正」
7. 在抽屉里写一条并提交，立即出现在时间线，归属 `web` + `@web-xxxx`
8. 服务端也确实存下了（不是只在页面上画了画）
9. 审计链里有这条 `source=web` 的记录，且 `verified=true`
10. 并发更正：第二条更正提示"存在多个更正版本"
11. 更正链折叠：展开/收起，且**扛得住 4 秒自动刷新**
12. 服务端确认三条（追加/回复/更正）都落库，更正指回 #1
13. 审计链有 source=web 且 verified=true
14. 浏览器 console 无报错

截图落在 `dist/ui/board-task.png`、`dist/ui/board-discussion.png`，报告在 `dist/ui/report.json`。

## 三、这轮测试真正抓到的两个 bug

1. **看板的写操作全部会 400**（严重）
   服务端强制要求 `Idempotency-Key`（长度 ≥ 8），页面从来没带过。
   接口层测试一直带着键，所以从来没暴露；浏览器一跑就现形。
   修复：页面每个非 GET 请求生成 UUID 作为幂等键。

2. **favicon 404**（噪声）
   每次加载都在 console 里留一条红字，掩盖真正的错误。
   修复：内联一个 data URI 图标。

顺带补的两处：
- 网页写的内容原本没有设备标识（只知道"某个浏览器"），现在本地生成 `web-xxxxxxxx` 并写进 `x-device-id`；
- 抽屉打开会压住右边两列，现在 `body.drawer-open` 把看板整体左移 460px。

## 三之二、第二轮测试又抓到两个

3. **审计链"被篡改"是假警报**（严重，方向反了）
   `/audit` 只读一页（底层 list 有单次上限），校验时把那一页的第一条当成了链头，
   于是 `prevHash !== genesis` → `verified=false`。链本身是完好的（205 条，0 重复、0 缺口）。
   修复：校验前翻页读**全量**链；并加回归用例（250 条事件仍 `verified=true`）。
   这个假阳性的危害比漏报大——它让"验证通过"失去意义。

4. **看板只显示 100 条，新建的任务会被挤出去**
   租户任务涨到 101 后，新建一张卡片，看板总数不变（老的被截断掉了），界面上看不到新任务。
   修复：上限提到 200，并在被截断时明确写"（只显示最近 200 条，可能还有更早的）"。

顺带把审计写入串行化了：`seq/prevHash` 是"读最后一条再 +1"，并发会撞。
单进程内用 Promise 链排队；多进程部署仍需数据库序列/行锁（见 `audit-and-testing.md`）。

## 四、没测到的

1. **只测了 Chromium**，没测 Firefox/WebKit；也没测移动端窄屏（抽屉宽 460 在手机上会占满）。
2. **没有并发**：两个浏览器同时推进同一个任务，看谁会看到 409。
3. **没有测 401 的界面表现**（只测了接口层 401）：页面应显示"需要令牌"，没有自动化断言。
4. ~~讨论抽屉不支持回复/更正~~ → 0.1.33 已补（回复条、自动切 retract、原条目标记）
5. 浏览器层不进 `npm test`（要装 Chromium，跑一次十几秒），需要手动或单独 CI job。
6. 并发只测了"同一页面连点两下更正"，没测"两个浏览器同时操作同一条"。

## 五、清理测试痕迹（0.1.42）

反复跑验收会在共享板上攒任务。删数据不能靠"当场敲一段 SQL"，所以做成带规则的工具：

```powershell
# 1) 演练：只打印计划，不动数据
npm run purge:test-data -- --tenant tenant-default

# 2) 真删，写回执
npm run purge:test-data -- --tenant tenant-default --apply --receipt dist/purge-receipt.json
```

四条硬规则（规则在 `apps/roam-api/src/purge-plan.ts`，13 条用例钉着）：

1. **来源（`source`）必须在白名单里**；没有来源的一律不删，`dsh / web / a2a / api` 也不在白名单里
2. 只删终态（COMPLETED / CANCELLED / FAILED）；要连"待办"一起清，必须显式 `--state QUEUED`
3. 有子任务要保留时，父任务不删（不留孤儿）
4. `--protect <taskId>` 点名保护优先级最高；`--max` 默认 200 防手抖

删除是**软删除**：进 `task_trash`，`--restore --since <ISO>` 可以原样放回。
来源字段与判定细节见 `docs/task-provenance.md`。

删任务不删审计：审计事件全部保留，谁什么时候建过、推进过仍可查；回执里记了删了哪些、为什么删、留了哪些、为什么留。
真库端到端（`npm run e2e:pg`）会现场造一条测试任务 + 一条真实任务，验证"只删前者、审计链仍 `verified=true`"。

首轮实跑（2026-12-30）：`136 → 48` 条，删 88 条测试任务 + 226 条讨论，审计 168 条仍可校验。

