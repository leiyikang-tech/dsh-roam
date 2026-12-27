-- =====================================================================
-- Outbox 投递租约（多副本抢占）
-- 依据：2026-12-27 并发测试暴露的问题
--
-- 问题：claim() 只用 FOR UPDATE SKIP LOCKED，它只防**同时**发生，
-- 不防"前一个消费者刚提交、后一个消费者再来一次"——
-- 因为事件既不标记已发、也没有租约，第二批会把同一批再发一遍。
--
-- 修正：加租约。抢到事件 = 写入 lease_owner + lease_expires_at；
-- 过了租约还没标记已发布，说明消费者挂了，允许别人接手。
-- =====================================================================

ALTER TABLE outbox_event ADD COLUMN lease_owner TEXT;
ALTER TABLE outbox_event ADD COLUMN lease_expires_at TIMESTAMPTZ;

CREATE INDEX ix_outbox_claimable ON outbox_event (occurred_at)
  WHERE published_at IS NULL;
