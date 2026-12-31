# dsh-roam 必测清单（每次发版/演示前必须过）

> 哪些项已经自动化、怎么跑、还差哪些：见 [checks-status.md](checks-status.md)。
> 手工部分（22 项 MANUAL + 12 项依赖外部环境的）整理成了照着点的清单：[manual-checks-handout.md](manual-checks-handout.md)。
> 自动部分：`node tools/checklist-run.mjs`（行为 54 项）+ `node tools/checklist-static.mjs`（一致性 7 项）+ `node tools/tool-layer-check.mjs`（工具渲染 6 项）。

> 这份是**必测项目**：发版前、演示前、换网段后、升级 DSH 后，都要跑一遍。
> 自动部分一条命令：`node tools/checklist-run.mjs`
> 环境变量约定（脚本也认这几个）：
> ```powershell
> $H = 'http://172.28.14.18:7788'   # 当前可达的控制面；10.10.193.5 换网段时替换
> $T = 'Bearer roam-local'           # 有写权限的令牌
> $B = 'Bearer roam-board'           # 看板页面默认令牌
> ```
> 写操作（POST）**必须**带 `idempotency-key`（≥8 字符）；读操作不要带。

标记含义：`AUTO` = 脚本自动跑；`MANUAL` = 需人看/需另一台机器；`TODO` = 还没实现检查。

---

## 一、身份、令牌与权限

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 1.1 | principal / tenant / device 三元组 | MANUAL | `roam_diagnostics` 看「身份」 | 与预期用户一致，不含插件名 |
| 1.2 | `roam-local` 权限边界 | AUTO | 读/建/转/写讨论 | 全部允许 |
| 1.3 | `roam-board` 权限边界 | AUTO | 同上用 `$B` | 按设计可读写 |
| 1.4 | 页面文案与真实权限一致 | AUTO | 抓 `/board` 看 `#mode-hint` 与 `#identity` | 两处一致（0.1.57 修） |
| 1.5 | 无令牌访问 | AUTO | 不带 authorization | 401 `UNAUTHENTICATED` |
| 1.6 | 令牌是否落盘明文 | MANUAL | 查 `remote.json`、`localStorage['roam-token']` | 已知明文，评估可接受 |
| 1.7 | 令牌能否越权改别人的任务 | AUTO | 用 `$B` 改 `$T` 建的任务 | 结果明确（当前：可以） |
| 1.8 | 租户隔离 | AUTO | 换 `x-tenant-id` | 403/404，看不到数据 |

## 二、网络与可达性

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 2.1 | 当前网段用哪个地址 | AUTO | `-m 5 $H/board` | 200 |
| 2.2 | 两个地址同一账本 | MANUAL | 两台查同一 taskId | 一致 |
| 2.3 | 换网段插件是否自动跟随 | MANUAL | 看 `roam_task_list` 来源行 | 共享；否则需改 `remote.json` |
| 2.4 | 对端不可达降级 | AUTO | 指向错误地址 | `degraded`，本地仍可用 |
| 2.5 | 超时设置 | AUTO | 不可达时测量耗时 | 不长时间卡住（预算 8s/上限 20 页） |
| 2.6 | agent card 的 `url` 与实际一致 | AUTO | 抓 `.well-known/agent-card.json` | `url` = 可达地址 |

## 三、看板读取（分页 / 汇总 / 提示）

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 3.1 | 服务端支持游标 | AUTO | `?limit=5` 看 `hasMore`/`nextCursor` | 有 |
| 3.2 | 游标参数名 | AUTO | `?limit=3&cursor=` | 参数是 `cursor` |
| 3.3 | 翻页是否重复 | AUTO | 翻到底按 taskId 去重比对 | ⚠️ 游标非快照，服务端仍可能重复；客户端已去重 |
| 3.4 | 客户端去重 | AUTO | 比对去重前后条数 | 去重后 ≤ 总数且无重复 id |
| 3.5 | 截断是否明示 | AUTO | 工具 `limit=3` 渲染 | 出现「还有更多」 |
| 3.6 | 工具与 HTTP 面一致 | AUTO | 比对两条入口 | total/hasMore/顺序一致 |
| 3.7 | `counts` 口径 | AUTO | 求和 vs total | 全量统计 |
| 3.8 | 本机/远端拆分 | AUTO | 看 `board.localCount + remoteCount` | 与去重后总数解释得通 |
| 3.9 | 排序口径 | AUTO | `updatedAt` 倒序 | 最新在前 |
| 3.10 | 时区显示 | MANUAL | 比对 UTC 与界面本地时间 | 不误读 |
| 3.11 | 上游数量波动 | MANUAL | 分时段记录 | 有解释 |

## 四、任务生命周期与守卫

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 4.1 | 合法转换链 | AUTO | QUEUED→RUNNING→WAITING→RUNNING→COMPLETED | 全通 |
| 4.2 | 非法转换 | AUTO | QUEUED→COMPLETED | 409 `STATE_CONFLICT` |
| 4.3 | 终态保护 | AUTO | COMPLETED→RUNNING | 409 |
| 4.4 | 守卫字段 | AUTO | WAITING 缺 `waitingOn` | 422 `POLICY_DENIED` |
| 4.5 | 守卫旁路参数 | AUTO | 带 `satisfiedGuards` | 0.1.42+ 不需要 |
| 4.6 | 守卫拦工具 | MANUAL | WAITING 时跑 `pwsh` | 被拦 |
| 4.7 | 乐观锁 `version` | AUTO | 同 version 两次转换 | 一次成功、一次冲突或幂等 |
| 4.8 | 认领字段镜像 | AUTO | `claimedAt/leaseExpiresAt` | 有值且一致 |
| 4.9 | 认领并发唯一 | MANUAL | 两台同时 claim | 只有一台成功 |
| 4.10 | `claim-next` 误领对端 | MANUAL | 不带 taskId 认领 | 会领最老一条（建议始终传 taskId） |

## 五、讨论（Discussion）

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 5.1 | 写入真落库 | AUTO | 写完查 `/discussion` | 条数+1、正文一致 |
| 5.2 | 幂等键生效 | AUTO | 同 key 两次 | 只一条，entryId 相同 |
| 5.3 | 缺幂等键 | AUTO | 不带 key POST | 400 |
| 5.4 | 返回值完整 | AUTO | 看 `seq/author/createdAt` | 均有值 |
| 5.5 | 渲染读对对象 | AUTO | 工具输出 | 真实 `#seq`、作者、时间 |
| 5.6 | 读取显示条目 | AUTO | 条数比对 | 一致 |
| 5.7 | 讨论是否分页 | AUTO | 看响应字段 | 单页设计，需确认超量截断 |
| 5.8 | `replyTo` 链 | AUTO | 回复旧条目 | `replyToSeq` 正确 |
| 5.9 | `kind` 枚举 | AUTO | 五种都写一遍 | 全 201 |
| 5.10 | 保留策略 | MANUAL | 隔天再查 | 仍在（需对端承诺） |
| 5.11 | 正文 XSS | AUTO | 写 `<img onerror>` | 页面转义不执行 |
| 5.11b | `priority` 属性注入 | AUTO | `priority='x" onmouseover="alert(1)'` | 400 拒绝（0.1.57 起） |
| 5.12 | 超长/多行/emoji | AUTO | 4000 字 + emoji | 正常存储显示 |

## 六、A2A 协议

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 6.1 | Agent Card | AUTO | `.well-known/agent-card.json` | 200，`name/version/url` 齐 |
| 6.2 | 委派 | MANUAL | `roam_a2a_delegate` | 返回 peerTaskId |
| 6.3 | `GetTask` 轮询 | AUTO | JSON-RPC GetTask | 状态可推进 |
| 6.4 | `CancelTask` | AUTO | JSON-RPC CancelTask | `TASK_STATE_CANCELED` |
| 6.5 | 只支持 POST | AUTO | `GET /a2a` | 405 |
| 6.6 | 协议版本头 | AUTO | 不带 `a2a-version` | 明确错误 |
| 6.7 | 对端不可达 | AUTO | 指向空端口 | 明确错误不挂起 |
| 6.8 | 错误码在枚举内 | AUTO | 触发各类失败 | 无 `invalid output` |

## 七、本地账本与共享板一致性

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 7.1 | 账本可读 | AUTO | `roam-ledger/tasks.json` | 结构完整、条数一致 |
| 7.2 | 离线补推 | MANUAL | 断网建任务再恢复 | outbox 自动补推 |
| 7.3 | 会话绑定 | MANUAL | `roam_task_current` | 返回绑定任务 |
| 7.4 | 同 id 冲突优先级 | MANUAL | 制造冲突 | 有明确优先级 |
| 7.5 | 不重复出现 | AUTO | 比对本机+对端与总数 | 去重正确 |
| 7.6 | `outbox` 残留 | AUTO | 看目录 | 空或可解释 |

## 八、输出契约（工具层）

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 8.1 | `oneOf` 覆盖 | AUTO | 逐一触发错误分支 | 无 `must match exactly one` |
| 8.2 | `additionalProperties:false` 同步 | AUTO | 新增字段对照 schema | 已声明 |
| 8.3 | 渲染器签名 | AUTO | `renderX(_args, value)` | 两参（0.1.53 起） |
| 8.4 | 错误码枚举完整 | AUTO | 搜 `ERROR_CODES` | 覆盖所有返回码 |
| 8.5 | 错误可读 | AUTO | 逐条触发 | 中文 + 错误码 |

## 九、安全

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 9.1 | CORS | AUTO | `OPTIONS` + Origin | 需跨源则有预检；当前 405 无 CORS 头（同源部署可接受，需明确） |
| 9.2 | 可被嵌入 | AUTO | 看 `X-Frame-Options`/CSP | 无限制需自评点击劫持 |
| 9.3 | 无令牌可写 | AUTO | 不带 authorization POST | 401 |
| 9.4 | 讨论正文 XSS | AUTO | 见 5.11 | 转义 |
| 9.4b | 任务字段属性注入 | AUTO | 见 5.11b | 白名单 |
| 9.5 | 幂等键可预测性 | MANUAL | 看生成方式 | 含随机 |
| 9.6 | 速率限制 | AUTO | 短时间 100 次读 | 429 或明确不限 |
| 9.7 | 日志泄露令牌 | MANUAL | 翻日志 | 无明文 token |
| 9.8 | 令牌作用域最小 | MANUAL | `roam-board` 该不该能建任务 | 按用户模型确认 |

## 十、可观测性与运维

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 10.1 | 诊断自检 | MANUAL | `roam_diagnostics` | 各项齐全 |
| 10.2 | 版本一致 | AUTO | 引导层 vs 实现 | 相同 |
| 10.3 | HTTP 面自请求 | MANUAL | 诊断里 | 200 |
| 10.4 | 失败可定位 | AUTO | 触发失败 | 有 `requestId`/`traceId` |
| 10.5 | 对端审计 | AUTO | 看 `createdBy`/`author` | 有 |

## 十一、升级与回滚

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 11.1 | 升级流程 | AUTO | `remove_bundle`→`install_bundle` | `applied` |
| 11.2 | 是否需重启 | MANUAL | 看诊断版本 | 热替换生效 |
| 11.3 | 旧代际清理 | AUTO | `prune-generations.mjs --dry-run` | 只列非活动代际 |
| 11.4 | 手改登记是否有效 | MANUAL | 手写 profile 后重启 | 无效（会被规范化） |
| 11.5 | 回滚位 | AUTO | 现存代际数 | ≥2（保留上一版） |
| 11.6 | 版本号与 impl 一致 | AUTO | 对照 | 一致 |

## 十二、OIDC 登录（公网部署必测）

| # | 检查项 | 类型 | 验法 | 通过标准 |
|---|---|---|---|---|
| 12.1 | 未登录打开看板 | AUTO | `curl -sI $H/board` | 302 到 `/auth/login` |
| 12.2 | 登录跳转带 PKCE/state/nonce | AUTO | 看 `/auth/login` 的 location | 带 `code_challenge`+`S256`+`state`+`nonce` |
| 12.3 | 回调下发会话 cookie | AUTO | 走完 `/auth/callback` | `roam_session` HttpOnly |
| 12.4 | 页面不嵌共享令牌 | AUTO | 抓 `/board` HTML | 不含 `roam-board` |
| 12.5 | 身份来自 token claims | AUTO | `/auth/me` | principal/tenant 与 id_token 一致 |
| 12.6 | 伪造 cookie 无效 | AUTO | 改一位再请求 | 401 或重新登录 |
| 12.7 | 失效 token 被拒 | AUTO | 过期/换 aud 的 JWT | 401 |
| 12.8 | 请求头自报身份无效 | AUTO | 带 `x-principal-id` 无 token | 401 |
| 12.9 | 公司 IdP 真实登录 | MANUAL | 浏览器打开 `https://<域名>/board` | 跳公司登录并回到看板 |

自动部分一条命令（自带迷你 IdP，不依赖公司环境）：

```powershell
node tools/oidc-login-check.mjs
```

---

## 十三、任务接续（执行过程 / 产物 / 换机器）

自动化：`node tools/continuity-drill.mjs`（15 项，约 40 秒，含一次真实租约过期）

| # | 检查 | 期望 |
|---|---|---|
| 13.1 | 建任务、认领 | 201；`leaseEpoch` 从 1 开始 |
| 13.2 | 批量写事件 | `appended` 等于条数，`seq` 从 1 连续 |
| 13.3 | 同一批重放 | `appended=0`，`duplicates` 列出 eventId |
| 13.4 | 上传产物 | 200，`size` 与字节数一致 |
| 13.5 | sha256 不符 | 400，报 expected/actual |
| 13.6 | 写断点 | 200，`resumePoint.seq` 落库 |
| 13.7 | 同人换设备 | 200，`leaseEpoch` 自增 |
| 13.8 | 旧设备用旧 epoch 写 | 409 |
| 13.9 | 新设备读断点 | `resumePoint.seq` 与写入一致 |
| 13.10 | `?after=断点` 补拉 | 无遗漏，`integrity.ok=true` |
| 13.11 | 产物清单 | 有清单、**不含内容** |
| 13.12 | 下载内容 | 客户端重算 sha256 与服务端一致 |
| 13.13 | 接续写入 | 新事件 seq = 断点 + 1（链不断） |
| 13.14 | 全过程完整性 | `integrity.ok=true`，`checked` 等于总条数 |
| 13.15 | 跨 principal 接管 | 未获批 422 `POLICY_DENIED`（见单测，演练不覆盖审批流） |

人工补充（未自动化，演示时要看着说清楚）：

- **13.M1** 大产物（>1 MiB）返回 400 并提示对象存储 —— 确认没有"悄悄截断"。
- **13.M2** 断线期间攒事件、恢复后重放，条数与内容与攒的一致。
- **13.M3** 两台机器同时在线：旧机器 409 后不再重试，不会出现"两条 seq 交错"。

---

## 跑法

```powershell
cd D:\work\dsh-roam
node tools/checklist-run.mjs --base http://172.28.14.18:7788 --token "Bearer roam-local" --board-token "Bearer roam-board"
```

输出里每项带编号（如 `3.3`），失败项以非 0 退出码结束。
`MANUAL` 项脚本会标 SKIP 并列出来，演示前仍需人看一遍。
