-- =====================================================================
-- 平台一致性表：Outbox / Inbox / 幂等记录（Sprint 0 / S0-4）
-- 依据：设计说明书 4.4 核心表 DDL 草案、7.3 Outbox/Inbox、7.6 幂等矩阵、ADR-05
-- 关键点：
--   * outbox_event 与业务状态同库同事务提交
--   * (aggregate_id, aggregate_version) 唯一 —— 乱序与重复的数据库级防线
--   * 幂等记录主键覆盖 tenant/principal/operation/scope/key 五元组
-- =====================================================================

CREATE TABLE outbox_event (
  event_id          TEXT PRIMARY KEY,
  aggregate_type    TEXT NOT NULL,
  aggregate_id      TEXT NOT NULL,
  aggregate_version BIGINT NOT NULL,
  event_type        TEXT NOT NULL,
  schema_version    TEXT NOT NULL,
  tenant_id         TEXT NOT NULL,
  principal_id      TEXT,
  workspace_id      TEXT,
  correlation_id    TEXT,
  causation_id      TEXT,
  payload           JSONB NOT NULL,
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at      TIMESTAMPTZ,
  attempts          INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT uq_outbox_aggregate_version UNIQUE (aggregate_id, aggregate_version),
  CONSTRAINT ck_outbox_version_positive CHECK (aggregate_version >= 1),
  CONSTRAINT ck_outbox_event_type CHECK (event_type LIKE 'roam.%')
);
CREATE INDEX ix_outbox_pending ON outbox_event (occurred_at) WHERE published_at IS NULL;
CREATE INDEX ix_outbox_aggregate ON outbox_event (aggregate_id, aggregate_version);

CREATE TABLE inbox_consumption (
  consumer    TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE idempotency_record (
  tenant_id       TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  operation_id    TEXT NOT NULL,
  scope_key       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest  TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'IN_FLIGHT',
  http_status     SMALLINT,
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, operation_id, scope_key, idempotency_key),
  CONSTRAINT ck_idem_state CHECK (state IN ('IN_FLIGHT','COMPLETED')),
  CONSTRAINT ck_idem_digest CHECK (request_digest LIKE 'sha256:%')
);
CREATE INDEX ix_idem_expiry ON idempotency_record (expires_at);

-- 迁移记录表（由 db/migrate.mjs 维护）
CREATE TABLE schema_migrations (
  filename   TEXT PRIMARY KEY,
  checksum   TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
