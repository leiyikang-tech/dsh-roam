-- =====================================================================
-- 修正 Outbox 聚合版本的唯一性范围（多租户）
-- 依据：2026-12-27 多机验证暴露的问题
--
-- 问题：0002 里是 UNIQUE (aggregate_id, aggregate_version)，
-- 但聚合 id 只在租户内唯一（例如两个租户都有 sess-main）。
-- 后果：第二个租户写同 id 同版本事件时插入失败；
-- 在事务里失败会让整个事务进入 aborted 状态，
-- 而 api-runtime 当时吞掉了这个错误 —— COMMIT 实际变成 ROLLBACK，
-- 业务写入静默丢失（PATCH 返回 200 但库里没有）。
--
-- 修正：唯一性范围加上 tenant_id。
-- =====================================================================

ALTER TABLE outbox_event DROP CONSTRAINT uq_outbox_aggregate_version;

ALTER TABLE outbox_event
  ADD CONSTRAINT uq_outbox_aggregate_version UNIQUE (tenant_id, aggregate_id, aggregate_version);
