# 怎么跑起来（含"插件到底跑没跑"的判定）

三类东西，三条命令，各自有可验证的判据。

## 1. 控制面 API

```bash
npm install
npm run dev            # http://127.0.0.1:7788
```

之前 `npm run dev` 指向的是 `apps/roam-api/src/server.ts`，那个文件只导出 `buildServer()`、
没有 `listen()`，所以**进程起来了但端口没开**，访问全是"无法连接"。现已改指向 `src/index.ts`。

判据：

| 请求 | 期望 |
|---|---|
| `GET /healthz` | `200 {"status":"ok","routes":85}` |
| `GET /.well-known/dsh-roam` | `200`，`schema = dsh-roam.publish/1` |
| `GET /api/roam/v1/devices`（无凭证） | `401 UNAUTHENTICATED` |
| 同上带 `authorization` 但无 scope | `403 PERMISSION_DENIED` |
| 同上带 `x-scopes: *` | `200`，`data.items` + `meta.requestId` |

认证口径（本地开发）：`authorization: Bearer <任意>`，`x-principal-id`、`x-tenant-id`，
`x-scopes` 逗号分隔（`*` 表示全量）。

## 2. 画布

```bash
node apps/roam-canvas/server.mjs      # http://127.0.0.1:7799
```

- 数据源：`$DSH_HOME/roam-ledger/tasks.json`（插件账本），可用 `ROAM_LEDGER` 指定；
- 账本不存在时返回空板，不报错；
- 拖动画布平移、滚轮缩放、双击复位、点卡片看详情、5 秒轮询。

判据：`GET /api/board` 返回 `{tasks:[], edges:[], generatedAt}`，每个 `task` 带 `x/y/w/h`
（按状态分列、列内按创建时间排序）。

## 3. 插件

插件是 **DSH 宿主进程**加载的，不是独立服务。判据分两层：

**① 装得上、逻辑对**（不需要重启，随时可测）

```bash
npm run plugin:host-load
# 或指定已安装的 bundle
node plugins/dsh-roam/test/host-load.mjs "<profile>/node_modules/@local/dsh-roam/index.js"
```

它用假的 cordis ctx 调 `apply(ctx)`，断言：8 个工具注册、`tools/pre-execute` 钩子注册、
绑定任务处于 `WAITING` 时 `write`/`pwsh` 被 `deny`、`read` 放行、任务转 `RUNNING` 后放行。

**② 在跑着的宿主里生效**（需要重启 DSH）

Cordis 在启动时 import 一次模块，之后不会重新求值 —— 装了新版本必须**重启 DSH** 才生效。
重启后调用 `roam_diagnostics`，看两个字段：

```json
{
  "guard": { "status": "registered", "tools": ["pwsh", "bash", "write", "edit", "run_code"] },
  "bundle": { "tools": 7, "moduleUrl": "file:///…/@local/dsh-roam/index.js" }
}
```

`guard.status` 不是 `registered`，就说明这个进程跑的还不是新模块。

复验手法（会真的被拦）：建任务 → `bind` → `start` → `wait`（填 `waitingOn`）→ 再调
`write`，应返回 `deny` 并提示"任务处于 WAITING"；`resume`（要带 `resolution` 证据）后恢复可写。

## 4. 一键验收

```bash
npm run verify:run        # 9 项：API 5 项 + 画布 2 项 + 插件 2 项
```

进程内起服务、用随机端口，跑完自动关闭，不占用 7788/7799。

## 5. 当前实测状态（2026-12-27）

| 项 | 结果 |
|---|---|
| API 起得来、鉴权分层正确 | ✅ 五条断言全过 |
| 画布页与 board 数据 | ✅ 3 张样例卡片入板 |
| 插件 bundle 装得上、守卫逻辑对 | ✅ 仓库版与已安装版都通过 |
| 宿主进程里守卫生效 | ⛔ **未生效**：`roam-ledger/diagnostics.json` 只有 `http` 与 `updatedAt`，没有 `guard` 字段 → 该进程加载的是旧模块。已装 0.5.2，**重启 DSH 后复验** |
| PostgreSQL 集成 | ⛔ 未跑（仅 fake-pool 测试） |
