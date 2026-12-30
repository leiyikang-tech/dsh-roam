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

10 项检查：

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
10. 浏览器 console 无报错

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

## 四、没测到的

1. **只测了 Chromium**，没测 Firefox/WebKit；也没测移动端窄屏（抽屉宽 460 在手机上会占满）。
2. **没有并发**：两个浏览器同时推进同一个任务，看谁会看到 409。
3. **没有测 401 的界面表现**（只测了接口层 401）：页面应显示"需要令牌"，没有自动化断言。
4. ~~讨论抽屉不支持回复/更正~~ → 0.1.33 已补（回复条、自动切 retract、原条目标记）
5. 浏览器层不进 `npm test`（要装 Chromium，跑一次十几秒），需要手动或单独 CI job。
