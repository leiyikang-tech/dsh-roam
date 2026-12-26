-- =====================================================================
-- 文档存储（S1）：95 项操作的统一落库载体
-- 依据：docs/adr-002-document-store.md
-- 取舍：v1 先保证"每个操作都能持久化、有版本、可列表"，热点聚合后续拆强类型表
--       （db/migrations/0001_core.sql 已给出目标结构）
-- =====================================================================

CREATE TABLE roam_document (
  tenant_id   TEXT NOT NULL,
  collection  TEXT NOT NULL,
  id          TEXT NOT NULL,
  data        JSONB NOT NULL,
  version     BIGINT NOT NULL DEFAULT 1,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, collection, id),
  CONSTRAINT ck_doc_version_positive CHECK (version >= 1)
);

CREATE INDEX ix_doc_collection_updated ON roam_document (collection, updated_at DESC);
CREATE INDEX ix_doc_data ON roam_document USING gin (data jsonb_path_ops);

-- 审计：所有写操作与拒绝都要留痕（SG-*）
CREATE TABLE roam_audit (
  audit_id     TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  principal_id TEXT,
  device_id    TEXT,
  operation_id TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  outcome      TEXT NOT NULL,
  status_code  INTEGER,
  error_code   TEXT,
  digest       TEXT,
  details      JSONB
);
CREATE INDEX ix_audit_tenant_time ON roam_audit (tenant_id, occurred_at DESC);
CREATE INDEX ix_audit_operation ON roam_audit (tenant_id, operation_id, occurred_at DESC);
