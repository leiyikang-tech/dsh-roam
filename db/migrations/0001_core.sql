-- =====================================================================
-- DSH Roam 核心表 v1（Sprint 0 / S0-4）
-- 依据：设计说明书 4.3 实体定义、4.4 DDL 草案、7.5 状态机总表
-- 约定：
--   * 主键为带前缀的字符串 ID（应用层生成，见 packages/kernel/src/ids.ts）
--   * 所有业务表带 tenant_id；所有授权查询必须带 tenant 谓词
--   * 状态列一律带 CHECK 约束，取值必须与 packages/state-machines 完全一致
--     （一致性由 db/test/migrations.test.ts 机械校验）
--   * 乐观并发统一用 version BIGINT，更新必须 WHERE version = ?
-- =====================================================================

CREATE TABLE workspace (
  workspace_id         TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL,
  name                 TEXT NOT NULL,
  workspace_type       TEXT NOT NULL,
  parent_workspace_id  TEXT REFERENCES workspace(workspace_id),
  owner_principal_id   TEXT NOT NULL,
  visibility           TEXT NOT NULL,
  policy_ref           TEXT,
  lifecycle            TEXT NOT NULL DEFAULT 'ACTIVE',
  version              BIGINT NOT NULL DEFAULT 1,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_workspace_type CHECK (workspace_type IN ('ENTERPRISE','ORGANIZATION','PROJECT','PERSONAL')),
  CONSTRAINT ck_workspace_visibility CHECK (visibility IN ('PRIVATE','SHARED','ORG')),
  CONSTRAINT ck_workspace_lifecycle CHECK (lifecycle IN ('ACTIVE','ARCHIVING','ARCHIVED','RESTORING','PURGED')),
  CONSTRAINT ck_workspace_no_self_parent CHECK (parent_workspace_id IS NULL OR parent_workspace_id <> workspace_id),
  CONSTRAINT uq_workspace_name UNIQUE (tenant_id, parent_workspace_id, name)
);
CREATE INDEX ix_workspace_parent ON workspace (tenant_id, parent_workspace_id);
CREATE INDEX ix_workspace_owner ON workspace (tenant_id, owner_principal_id);

CREATE TABLE workspace_member (
  workspace_id  TEXT NOT NULL REFERENCES workspace(workspace_id) ON DELETE CASCADE,
  principal_id  TEXT NOT NULL,
  role          TEXT NOT NULL,
  invited_by    TEXT,
  status        TEXT NOT NULL DEFAULT 'ACTIVE',
  version       BIGINT NOT NULL DEFAULT 1,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, principal_id),
  CONSTRAINT ck_member_role CHECK (role IN ('VIEWER','PARTICIPANT','EDITOR','ADMIN')),
  CONSTRAINT ck_member_status CHECK (status IN ('INVITED','ACTIVE','SUSPENDED','REMOVED'))
);

CREATE TABLE resource (
  resource_id           TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  resource_type         TEXT NOT NULL,
  name                  TEXT NOT NULL,
  description           TEXT,
  scope_type            TEXT NOT NULL,
  scope_id              TEXT NOT NULL,
  owner_principal_id    TEXT NOT NULL,
  lifecycle             TEXT NOT NULL DEFAULT 'DRAFT',
  current_version       TEXT,
  permission_profile_ref TEXT,
  version               BIGINT NOT NULL DEFAULT 1,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_resource_scope CHECK (scope_type IN ('GLOBAL','ORGANIZATION','PROJECT','WORKSPACE','PERSONAL')),
  CONSTRAINT ck_resource_lifecycle CHECK (lifecycle IN ('DRAFT','PUBLISHED','ACTIVE','SUSPENDED','DEPRECATED','REVOKED')),
  CONSTRAINT uq_resource_name UNIQUE (tenant_id, scope_id, resource_type, name)
);
CREATE INDEX ix_resource_scope ON resource (tenant_id, scope_type, scope_id);

CREATE TABLE resource_version (
  resource_id     TEXT NOT NULL REFERENCES resource(resource_id) ON DELETE CASCADE,
  version_label   TEXT NOT NULL,
  schema_version  TEXT,
  definition_ref  TEXT NOT NULL,
  dependencies    JSONB NOT NULL DEFAULT '[]'::jsonb,
  published_at    TIMESTAMPTZ,
  published_by    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (resource_id, version_label)
);

CREATE TABLE resource_binding (
  binding_id       TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  workspace_id     TEXT NOT NULL REFERENCES workspace(workspace_id) ON DELETE CASCADE,
  resource_id      TEXT NOT NULL REFERENCES resource(resource_id),
  resource_version TEXT,
  credential_ref   TEXT,
  status           TEXT NOT NULL DEFAULT 'ACTIVE',
  version          BIGINT NOT NULL DEFAULT 1,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_binding_status CHECK (status IN ('ACTIVE','SUSPENDED','DETACHED'))
);
-- 同一空间对同一资源只能有一个有效绑定
CREATE UNIQUE INDEX uq_binding_active ON resource_binding (workspace_id, resource_id) WHERE status = 'ACTIVE';

CREATE TABLE acl_grant (
  grant_id     TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  object_type  TEXT NOT NULL,
  object_id    TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  role         TEXT NOT NULL,
  permissions  JSONB NOT NULL DEFAULT '[]'::jsonb,
  status       TEXT NOT NULL DEFAULT 'ACTIVE',
  expires_at   TIMESTAMPTZ,
  granted_by   TEXT NOT NULL,
  version      BIGINT NOT NULL DEFAULT 1,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_grant_object CHECK (object_type IN ('WORKSPACE','RESOURCE','SESSION','HOST')),
  CONSTRAINT ck_grant_status CHECK (status IN ('ACTIVE','EXPIRED','REVOKED')),
  CONSTRAINT uq_grant_subject UNIQUE (tenant_id, object_type, object_id, principal_id, role)
);
CREATE INDEX ix_grant_lookup ON acl_grant (tenant_id, object_type, object_id, status);

CREATE TABLE session_binding (
  session_id  TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspace(workspace_id),
  host_id     TEXT,
  runtime_id  TEXT,
  dsh_commit  TEXT,
  status      TEXT NOT NULL DEFAULT 'ACTIVE',
  version     BIGINT NOT NULL DEFAULT 1,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, tenant_id),
  CONSTRAINT ck_session_binding_status CHECK (status IN ('ACTIVE','ARCHIVED','DETACHED'))
);

CREATE TABLE device_cursor (
  session_id       TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  last_applied_seq BIGINT NOT NULL DEFAULT 0,
  last_event_id    TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, device_id),
  CONSTRAINT ck_cursor_non_negative CHECK (last_applied_seq >= 0)
);

CREATE TABLE input_arbitration (
  input_id        TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  client_sequence BIGINT NOT NULL,
  arb_seq         BIGINT NOT NULL,
  payload_digest  TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'DISPATCHING',
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_input_status CHECK (status IN ('DISPATCHING','DISPATCHED','REJECTED')),
  CONSTRAINT uq_input_arb_seq UNIQUE (session_id, arb_seq)
);

CREATE TABLE root_task (
  task_id               TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  task_type             TEXT NOT NULL DEFAULT 'ROOT',
  parent_task_id        TEXT REFERENCES root_task(task_id),
  workspace_id          TEXT NOT NULL REFERENCES workspace(workspace_id),
  session_id            TEXT NOT NULL,
  runtime_id            TEXT,
  host_id               TEXT,
  created_by            TEXT NOT NULL,
  delegation_context_id TEXT,
  state                 TEXT NOT NULL DEFAULT 'QUEUED',
  progress_percent      SMALLINT NOT NULL DEFAULT 0,
  progress_summary      TEXT,
  checkpoint_ref        TEXT,
  version               BIGINT NOT NULL DEFAULT 1,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_task_type CHECK (task_type IN ('ROOT','SUBTASK')),
  CONSTRAINT ck_root_task_state CHECK (state IN ('QUEUED','RUNNING','WAITING','PAUSED','COMPLETED','FAILED','CANCELLED')),
  CONSTRAINT ck_task_progress CHECK (progress_percent BETWEEN 0 AND 100)
);
CREATE INDEX ix_task_tenant_state ON root_task (tenant_id, state, updated_at DESC);
CREATE INDEX ix_task_session ON root_task (session_id);

CREATE TABLE task_attempt (
  attempt_id   TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES root_task(task_id) ON DELETE CASCADE,
  attempt_no   INTEGER NOT NULL,
  state        TEXT NOT NULL DEFAULT 'ACTIVE',
  reason       TEXT,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at     TIMESTAMPTZ,
  result       TEXT,
  CONSTRAINT ck_attempt_state CHECK (state IN ('ACTIVE','SUCCEEDED','FAILED','CANCELLED')),
  CONSTRAINT uq_attempt_no UNIQUE (task_id, attempt_no)
);
-- 一个任务最多一个活跃尝试（对应说明书 INV-03 同类唯一性约束）
CREATE UNIQUE INDEX uq_task_active_attempt ON task_attempt (task_id) WHERE state = 'ACTIVE';

CREATE TABLE task_deadline (
  task_id    TEXT PRIMARY KEY REFERENCES root_task(task_id) ON DELETE CASCADE,
  due_at     TIMESTAMPTZ NOT NULL,
  policy     TEXT NOT NULL DEFAULT 'REMIND',
  state      TEXT NOT NULL DEFAULT 'SCHEDULED',
  fired_at   TIMESTAMPTZ,
  version    BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_deadline_policy CHECK (policy IN ('REMIND','ESCALATE','PAUSE','TERMINATE')),
  CONSTRAINT ck_deadline_state CHECK (state IN ('SCHEDULED','FIRED','CANCELLED'))
);
CREATE INDEX ix_deadline_due ON task_deadline (due_at) WHERE state = 'SCHEDULED';

CREATE TABLE side_effect (
  side_effect_id   TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  task_id          TEXT NOT NULL REFERENCES root_task(task_id) ON DELETE CASCADE,
  operation        TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  request_digest   TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'INTENT',
  external_ref     TEXT,
  evidence         JSONB,
  reconciled_at    TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_side_effect_state CHECK (state IN ('INTENT','IN_PROGRESS','COMMITTED','NOT_STARTED','UNKNOWN')),
  CONSTRAINT uq_side_effect UNIQUE (task_id, idempotency_key, request_digest)
);

CREATE TABLE host (
  host_id          TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  host_type        TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  capabilities     JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           TEXT NOT NULL DEFAULT 'REGISTERING',
  capacity         JSONB,
  security_profile TEXT,
  last_heartbeat_at TIMESTAMPTZ,
  version          BIGINT NOT NULL DEFAULT 1,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_host_type CHECK (host_type IN ('LOCAL','REMOTE','CLOUD')),
  CONSTRAINT ck_host_status CHECK (status IN ('REGISTERING','ONLINE','DEGRADED','OFFLINE','DRAINING','DISABLED','RECOVERING'))
);

CREATE TABLE runtime (
  runtime_id   TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  host_id      TEXT NOT NULL REFERENCES host(host_id),
  session_id   TEXT,
  root_task_id TEXT REFERENCES root_task(task_id),
  agent_ref    TEXT,
  status       TEXT NOT NULL DEFAULT 'REQUESTED',
  quota        JSONB,
  started_at   TIMESTAMPTZ,
  version      BIGINT NOT NULL DEFAULT 1,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_runtime_status CHECK (status IN ('REQUESTED','STARTING','RUNNING','UNRESPONSIVE','RECOVERING','STOPPING','STOPPED','FAILED'))
);
-- 一个任务最多一个活跃 Runtime 绑定（INV-03）
CREATE UNIQUE INDEX uq_runtime_active_task ON runtime (root_task_id)
  WHERE status IN ('REQUESTED','STARTING','RUNNING','UNRESPONSIVE','RECOVERING','STOPPING');

CREATE TABLE interaction (
  request_id             TEXT PRIMARY KEY,
  tenant_id              TEXT NOT NULL,
  request_type           TEXT NOT NULL,
  workspace_id           TEXT NOT NULL REFERENCES workspace(workspace_id),
  session_id             TEXT NOT NULL,
  root_task_id           TEXT REFERENCES root_task(task_id),
  runtime_id             TEXT,
  requester_principal_id TEXT,
  assignee_principal_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  title                  TEXT,
  options                JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_level             TEXT NOT NULL DEFAULT 'LOW',
  target_operation       TEXT,
  target_operation_digest TEXT,
  request_version        INTEGER NOT NULL DEFAULT 1,
  status                 TEXT NOT NULL DEFAULT 'CREATED',
  expires_at             TIMESTAMPTZ NOT NULL,
  version                BIGINT NOT NULL DEFAULT 1,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_interaction_type CHECK (request_type IN ('CONFIRMATION','SELECTION','INPUT_REQUEST','EXECUTION_AUTHORIZATION')),
  CONSTRAINT ck_interaction_status CHECK (status IN ('CREATED','PENDING','APPROVED','REJECTED','NEEDS_INPUT','EXPIRED','CANCELLED')),
  CONSTRAINT ck_interaction_risk CHECK (risk_level IN ('LOW','MEDIUM','HIGH','CRITICAL'))
);
CREATE INDEX ix_interaction_inbox ON interaction (tenant_id, status, expires_at)
  WHERE status IN ('PENDING','NEEDS_INPUT');

CREATE TABLE interaction_decision (
  decision_id TEXT PRIMARY KEY,
  request_id  TEXT NOT NULL REFERENCES interaction(request_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  decision    TEXT NOT NULL,
  digest      TEXT,
  nonce       TEXT NOT NULL,
  constraints JSONB,
  issued_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_decision_value CHECK (decision IN ('APPROVE','REJECT','MODIFY','PROVIDE_INPUT','CANCEL')),
  CONSTRAINT uq_decision_nonce UNIQUE (request_id, nonce)
);
-- 同一请求同一 Principal 只能有一条有效决策（一次性 nonce 兜底）
CREATE UNIQUE INDEX uq_decision_once ON interaction_decision (request_id, principal_id);

CREATE TABLE delegation (
  delegation_context_id TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  principal_id          TEXT NOT NULL,
  workspace_id          TEXT,
  root_task_id          TEXT,
  parent_id             TEXT REFERENCES delegation(delegation_context_id),
  allowed_tools         JSONB NOT NULL DEFAULT '[]'::jsonb,
  resource_scopes       JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_classifications  JSONB NOT NULL DEFAULT '[]'::jsonb,
  quota                 JSONB,
  policy_version        TEXT,
  status                TEXT NOT NULL DEFAULT 'ACTIVE',
  expires_at            TIMESTAMPTZ NOT NULL,
  version               BIGINT NOT NULL DEFAULT 1,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_delegation_status CHECK (status IN ('ACTIVE','EXPIRED','REVOKED'))
);

CREATE TABLE credential_lease (
  lease_id      TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  audience      TEXT NOT NULL,
  scope         JSONB NOT NULL DEFAULT '[]'::jsonb,
  status        TEXT NOT NULL DEFAULT 'ISSUED',
  issued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  CONSTRAINT ck_lease_status CHECK (status IN ('ISSUED','ACTIVE','EXPIRED','REVOKED'))
);

CREATE TABLE device (
  device_id      TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  principal_id   TEXT NOT NULL,
  platform       TEXT,
  status         TEXT NOT NULL DEFAULT 'PENDING_ATTESTATION',
  risk_level     TEXT NOT NULL DEFAULT 'UNKNOWN',
  attested_at    TIMESTAMPTZ,
  last_seen_at   TIMESTAMPTZ,
  revoked_at     TIMESTAMPTZ,
  version        BIGINT NOT NULL DEFAULT 1,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_device_status CHECK (status IN ('PENDING_ATTESTATION','TRUSTED','RESTRICTED','REVOKED'))
);

CREATE TABLE media_object (
  media_id       TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  uploader_id    TEXT NOT NULL,
  content_type   TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL,
  sha256         TEXT NOT NULL,
  storage_key    TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'CREATED',
  scan_verdict   TEXT,
  object_ref     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_media_state CHECK (state IN ('CREATED','UPLOADING','SCANNING','AVAILABLE','REJECTED','EXPIRED')),
  CONSTRAINT ck_media_size CHECK (size_bytes >= 0)
);

CREATE TABLE notification_subscription (
  subscription_id TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  event_types     JSONB NOT NULL DEFAULT '[]'::jsonb,
  channels        JSONB NOT NULL DEFAULT '[]'::jsonb,
  quiet_hours     JSONB,
  status          TEXT NOT NULL DEFAULT 'ACTIVE',
  version         BIGINT NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_subscription_status CHECK (status IN ('ACTIVE','PAUSED','DELETED'))
);

CREATE TABLE notification_reminder (
  reminder_id  TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  source_type  TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  due_at       TIMESTAMPTZ NOT NULL,
  escalation   TEXT,
  state        TEXT NOT NULL DEFAULT 'SCHEDULED',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_reminder_state CHECK (state IN ('SCHEDULED','FIRED','CANCELLED'))
);
CREATE INDEX ix_reminder_due ON notification_reminder (due_at) WHERE state = 'SCHEDULED';

CREATE TABLE notification_delivery (
  delivery_id  TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  channel      TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'CREATED',
  attempts     INTEGER NOT NULL DEFAULT 0,
  delivered_at TIMESTAMPTZ,
  read_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_delivery_state CHECK (state IN ('CREATED','QUEUED','SENT','DELIVERED','READ','FAILED','EXPIRED','CANCELLED')),
  CONSTRAINT uq_delivery_dedupe UNIQUE (principal_id, source_event_id, channel)
);

CREATE TABLE audit_event (
  audit_id     TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  principal_id TEXT,
  device_id    TEXT,
  workspace_id TEXT,
  session_id   TEXT,
  task_id      TEXT,
  runtime_id   TEXT,
  host_id      TEXT,
  operation    TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  decision     TEXT NOT NULL,
  error_code   TEXT,
  policy_version TEXT,
  delegation_context_id TEXT,
  interaction_id TEXT,
  request_id   TEXT,
  trace_id     TEXT,
  digest       TEXT,
  details      JSONB
);
CREATE INDEX ix_audit_principal ON audit_event (tenant_id, principal_id, occurred_at DESC);
CREATE INDEX ix_audit_task ON audit_event (tenant_id, task_id, occurred_at DESC);
CREATE INDEX ix_audit_trace ON audit_event (tenant_id, trace_id);
