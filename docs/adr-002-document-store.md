# ADR-002：v1 用「文档表」承载 95 项操作

- 状态：已采纳（2026-12-27）
- 关联：`db/migrations/0003_document_store.sql`、`packages/store/`、`db/migrations/0001_core.sql`

## 背景

`0001_core.sql` 已经把核心聚合画成了强类型表（30+ 张），但 95 项操作里有大量
「小型、结构多变、生命周期短」的对象：job、usage 记录、遥测样本、终端会话、
上传会话、审批回调、布局、widget schema……

如果按操作逐个建表，S1 会退化成"写 40 张只被一个接口用到的表"，且每加一个字段就要迁移。

## 决策

v1 用**单表文档存储**承载全部 95 项操作：

```
roam_document (tenant_id, collection, id, data jsonb, version, created_at, updated_at)
```

- `collection` 是聚合名（`task`、`media`、`workspace_layout`…），`id` 是带前缀的业务 id。
- `version` 做乐观并发：`put` 带 `expectedVersion` 时走条件更新，冲突抛 `VERSION_CONFLICT`。
- `list` 用 `updated_at`/`created_at` + `id` 做键集游标翻页，`filter` 下推成 `data @> $n::jsonb`。
- 所有查询强制带 `tenant_id`，租户隔离不依赖调用方。

## 代价与补救

| 代价 | 补救 |
|---|---|
| 没有列级约束（长度/枚举/外键） | 状态迁移仍走 `packages/state-machines`；枚举值在处理器里校验 |
| 大表膨胀 | 热点聚合（task/session/interaction）按 `0001_core.sql` 逐步拆强类型表，拆分时保持 `DocumentStore` 接口 |
| 复杂查询弱 | 需要聚合统计的操作（usage 汇总、审计检索）走专门 SQL，不塞进文档表 |

## 为什么不直接上强类型表

因为**先要有能跑通的全部操作**，才知道哪张表值得拆。当前 173 项测试锁住了行为，
拆表时只换实现、不改契约与测试——这是可逆的取舍，不是终局设计。

## 后续

1. `roam_document` 加按 `collection` 的分区（预计单表 > 5000 万行时）。
2. `task` / `session_projection` / `interaction` 三个聚合优先拆强类型表。
3. 拆表后 `PgDocumentStore` 仍保留，给"每加一个接口就加一种小对象"的场景用。
