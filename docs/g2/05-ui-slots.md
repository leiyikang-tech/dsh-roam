# Seam 4 证据：UI Slot 与客户端插件

> 证据来源：DSH 安装包 app.asar 的客户端插槽声明 + 本机真实运行的面板插件
> 采集方式：文档/类型摘录 + 实机运行（不是配置推断）
> 说明：与其他四份不同，这一份包含"实机验证记录"，因为 Slot 是否真的能渲染，只有跑起来才知道。

## 1. 安装包里的插槽声明（原文摘录）

```ts
/** Props of the diff layer: the fenced-code renderer band on conversation.chat.markdown.fence */
type DiffLayerProps = PropsRuntime<'conversation.chat.markdown.fence'> & HocShare<SlotMap['conversation.chat.markdown.fence']>
```

插槽名是强类型字符串键（`SlotMap`），不是运行时字符串拼接；`conversation.composer.dock`
与 `conversation.chat.markdown.fence` 属于同一套 `SlotMap`。

## 2. 实机验证记录（本仓库的 Roam 面板）

| 项 | 值 |
|---|---|
| 插件 | `@local/dsh-roam`（`plugins/dsh-roam/client.js`） |
| 插槽 | `conversation.composer.dock`，`order: 20` |
| 渲染内容 | 3 行 Roam 任务（标题/状态/优先级） |
| 数据来源 | 每 5 秒 `GET /roam/tasks` |
| 交互 | 点击行展开详情（`roam-task-detail`），同一时刻只展开一行 |
| 卸载 | `apply` 返回的 disposer 清理定时器与订阅；`timer.unref()` 不阻塞进程退出 |
| 验证命令 | `node --experimental-strip-types --test plugins/dsh-roam/test/panel.test.mjs` |
| 结论 | 通过（5/5）：注册、轮询、点击展开、清理、渲染失败降级 |

## 3. 三问的直接回答

1. **是否允许第三方声明式组件（无脚本）？** 不允许。客户端插件是浏览器 JS 模块，
   `apply(ctx)` 里调用 `ctx.slots.register(...)`；插槽只约束"挂在哪、什么顺序、拿什么 props"，
   不约束实现语言，也没有 JSON/DSL 声明式 UI。
2. **跨端能否共享同一份 UI State 定义？** DSH 侧没有这个 seam。UI State 属于客户端插件自身，
   跨端共享需要由控制面承载——Roam 的 `PATCH /sessions/{sessionId}/ui-state`（API-PL-UI）
   就是为此存在的，属于我方契约而非 DSH 能力。
3. **动态布局的持久化位置与版本语义？** DSH 不管；Roam 存 `session_ui_state` 文档，
   带 `version` 做乐观并发（`expectedVersion` 冲突返回 409）。
