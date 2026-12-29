# 架构（一句话 + 三条不变量）

一句话：**内核只做"加载与替换"，其余全部可热换；"包在哪"由宿主的一条约定决定，不靠猜。**

这个文件替换掉之前散在 `why-polling.md` / `why-restart-again.md` 里的临时解释——
那些是事故记录，不是设计。

## 三条不变量

### 不变量 1：一个来源

插件实例 = **一个包目录**。它只由一条约定决定：

```
<DSH_PROFILE_DIR>/node_modules/@local/dsh-roam
```

显式覆盖只有两级，都是"声明"而不是"推断"：

| 方式 | 用途 |
|---|---|
| `ROAM_PLUGIN_DIR` 环境变量 | 开发/测试指到另一个完整包 |
| `<DSH_HOME>/roam-ledger/locator.json` 的 `packageDir` | 环境布局特殊时的持久覆盖 |

**禁止**：向上遍历找 `node_modules`、扫描 `profiles/*`、按路径长度/版本号猜、写 `impl-dir.txt` 这类隐式指针文件。
这些做法我都写过，每一个都在新环境下失效，并且制造过"内核是旧包、实现是新包"的混合状态——版本号是真的，跑的代码是拼的。

### 不变量 2：冻结层只放机制，不放策略

| 层 | 是否可热换 | 允许放什么 |
|---|---|---|
| `index.js` | **否**（启动期 import 一次） | 40 行壳：暴露 stub、把控制权交给内核 |
| `kernel/k1.js` | **否** | 只有机制：定时器、解析那一条约定、mount、回滚、watch |
| `boot/v1.js` | 是 | 注册面：工具/钩子/路由的装配，impl 的选取与重挂 |
| `impl/v1.js` | 是 | 全部业务：任务状态机、守卫、渲染、远端同步、租约 |

判定规则：**"这个环境长什么样"的知识一律不许进内核。** 它是数据（locator.json）或 boot 层的事。
因为内核一改就必须重启，而环境是最容易变的东西——把两者绑在一起，等于把重启写进流程。

### 不变量 3：升级靠事件，轮询只是兜底

```
插件管理器装完 → 重指 profile 的入口（junction / symlink）
              → 内核 watch 到事件（profile @local 目录 / generations/live）
              → 从新目录挂 boot（失败回滚到上一个）
              → boot 从新包的 impl/ 挂实现
```

- 事件到达后 250ms 去抖再核对；watch 正常时轮询降为 15 秒兜底；watch 建不起来才退回 2 秒。
- `reload.request` 是外部主动触发的显式入口（安装脚本会写），不需要 HTTP 端口、不需要重启。
- 版本不一致时 `roam_diagnostics` 直接报 `running` / `installed` / `stale`，不沉默。

## 这次删掉了什么（架构工作是减法）

| 删掉的东西 | 为什么 |
|---|---|
| 向上遍历找 `node_modules/@local` | 只在 pnpm 布局成立；Desktop generations 布局必错 |
| 扫描 `DSH_HOME/profiles/*` 兜底 | 多 profile 时会指错；而且掩盖了"约定没被遵守"这个真问题 |
| `impl-dir.txt` 隐式指针 | 造成混合状态；替换应显式且完整 |
| `boot-dir.txt` 隐式指针 | 同上 |
| 按路径长度排序候选目录 | `0.1.15` 比 `0.1.5` 长一个字符，会选回旧版本（真实踩过） |

## 怎么证明它成立（不是口头承诺）

```powershell
# 1) 两种真实布局都能解析入口
node --test plugins/dsh-roam/test/kernel-upgrade.test.mjs        # pnpm: .pnpm/@local+dsh-roam@<ver> + symlink
node --test plugins/dsh-roam/test/desktop-generations.test.mjs  # Desktop: junction → generations/live

# 2) 事件真的会触发重挂（不是"理论上会"）
node --test plugins/dsh-roam/test/kernel-watch.test.mjs

# 3) 输出必须是中文（防止"装了新版还是英文"这类回归）
node --test plugins/dsh-roam/test/chinese-output.test.mjs

# 4) 内核改了会被拦下来要求登记原因
node tools/restart-gate.mjs
```

## 唯一还需要重启的情况

改 `index.js` 或 `kernel/*.js`。这是宿主"启动期 import 一次"的物理约束，不是设计选择——
所以架构目标不是"消除重启"，而是**让内核不再需要改**：现在的内核不认识任何布局细节，
只剩那一条约定加 mount/rollback/watch。布局再变，写 `locator.json` 即可。
