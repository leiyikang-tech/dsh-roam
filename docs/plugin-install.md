# 安装 DSH Roam 插件

> 面向拿到 `local-dsh-roam-0.5.1.tgz`（12.6 kB，7 个文件）的人。
> 前提：已经装好 **DSH Desktop**（自带 Node ≥ 22.12）。插件本身**零依赖**，不需要联网。

## 1. 它是什么、不是什么

| 是 | 不是 |
|---|---|
| 一个 DSH 插件包（ESM，单文件 `index.js`，31 KB） | 独立应用或独立服务 |
| 8 个工具：`roam_task_create/list/view/update/bind/current` + `roam_a2a_delegate` + `roam_diagnostics` | 输入区上方的只读任务面板（`conversation.composer.dock`） |
| 一个工具守卫：任务 `WAITING` 时拦截副作用工具 | 权限系统本身（它只是策略的一个消费者） |
| 本机账本：`%APPDATA%\dsh-desktop\harness\roam-ledger\*.json` | 云同步（不联网、不写 Session 事件） |

**独立性**：运行时不 import 任何 `@deepseek-ai/*` 包，只用宿主注入的 `ctx.tools`、`ctx.on`、
`ctx.inject('webServer')`。代价是：**没有 DSH 宿主它跑不起来**，这不是 bug，是插件的定义。

## 2. 安装（三步）

1. **打开插件管理器** → 选「从本地 bundle 安装 / Install from file」→ 选 `local-dsh-roam-0.5.1.tgz`。
   （底层与我在这里调用的是同一个管理器：`install_bundle`，它会把 tarball 解到
   `profiles\.generations\live\local+dsh-roam+0.5.1+<hash>\` 并改写 profile 组合。）
2. **重启 DSH Desktop**（退出应用再打开）。
   ⚠️ 不重启不会生效：宿主只在启动时按组合 `import()` 插件模块，ESM 模块不会二次求值。
3. **验证**：新会话里让我调 `roam_diagnostics`，返回里应有 `guard` 字段：

```json
{
  "pid": 12345,
  "http": { "status": "registered", "port": 54035 },
  "ledger": { "tasks": 0, "bindings": 0, "states": {} },
  "guard": { "status": "registered", "tools": ["pwsh", "bash", "write", "edit", "run_code"] }
}
```

没有 `guard` 字段 = 跑的还是旧版本，重启没成功。

## 3. 从源码目录安装（开发者）

插件管理器也接受目录路径：

```
install_bundle  target = D:\work\dsh-roam\plugins\dsh-roam
```

改完代码必须：`改版本号 → remove_bundle → install_bundle → 重启`。
同版本重装会被拒（`already-installed`），所以每次改动都要 bump `version`。

## 4. 卸载

插件管理器里移除 `@local/dsh-roam`，重启。
账本不会自动删除——它在 `harness\roam-ledger\`，里面有你的任务；需要的话手动删。

## 5. 数据与隐私

| 文件 | 内容 | 何时写 |
|---|---|---|
| `roam-ledger\tasks.json` | 任务、状态历史、会话绑定 | 每次工具调用 |
| `roam-ledger\diagnostics.json` | HTTP 面注册状态、守卫状态、自检结果 | 启动时与注册时 |

- 全部在本机，不上传，不含密钥。
- 守卫的拒绝理由是**模型可见**的，会进会话记录——所以理由里不要放敏感信息（当前实现只写任务标题与等待对象）。

## 6. 已知边界

| 项 | 现状 |
|---|---|
| HTTP 面 | 路由注册成功，但外部访问宿主端口仍 404（实例不是对外那个），目前只用于诊断 |
| 界面 | 没有；Client 面板需要前端构建链，未做 |
| 任务持久化 | 单机 JSON；多设备同步要等控制面（`apps/roam-api`，95 项操作已实现） |
| 并发 | 同机同进程内用写入链串行；多进程同时写同一账本没有锁 |
