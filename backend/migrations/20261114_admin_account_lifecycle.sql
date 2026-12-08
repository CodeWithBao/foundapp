-- PostgreSQL only. Additive rollout; apply to a backed-up staging database first.
-- This file is not automatically executed by the admin package.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_by bigint;
ALTER TABLE users ADD COLUMN IF NOT EXISTS delete_reason text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS tracking_started_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version bigint NOT NULL DEFAULT 0;
-- Also normalize a column previously added by an incomplete staged migration.
UPDATE users SET session_version = 0 WHERE session_version IS NULL;
ALTER TABLE users ALTER COLUMN session_version SET DEFAULT 0;
ALTER TABLE users ALTER COLUMN session_version SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users (deleted_at);
CREATE INDEX IF NOT EXISTS idx_users_deleted_by ON users (deleted_by);
CREATE INDEX IF NOT EXISTS idx_users_last_login_at ON users (last_login_at);
CREATE INDEX IF NOT EXISTS idx_users_last_active_at ON users (last_active_at);
CREATE INDEX IF NOT EXISTS idx_users_tracking_started_at ON users (tracking_started_at);
CREATE INDEX IF NOT EXISTS idx_users_admin_live ON users (id) WHERE role = 'ADMIN' AND status = 'ACTIVE' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_admin_created ON users (created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_entity ON audit_logs (entity, entity_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs (user_id);

-- Shared with the secure reset workflow. Secrets themselves are never stored.
-- No ON DELETE CASCADE: reset history is a retention dependency like other data.
CREATE TABLE IF NOT EXISTS password_reset_tokens (
 id bigserial PRIMARY KEY,
 user_id bigint NOT NULL,
 token_hash char(64) NOT NULL,
 session_version bigint NOT NULL,
 created_at timestamptz,
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_password_reset_tokens_token_hash ON password_reset_tokens (token_hash);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at ON password_reset_tokens (expires_at);

-- The scalar references below lacked GORM associations in legacy schemas.
-- NOT VALID retains old rows for review, while enforcing EVERY new write now.
-- Names match database.EnsureAccountReferenceConstraints and readiness checks.
DO $account_fk$
DECLARE
 reference record;
BEGIN
 FOR reference IN SELECT * FROM (VALUES
  ('uploaded_images', 'user_id', 'fk_account_uploaded_images'),
  ('support_tickets', 'user_id', 'fk_account_support_tickets'),
  ('chat_reports', 'reporter_id', 'fk_account_chat_reports'),
  ('password_reset_tokens', 'user_id', 'fk_account_password_reset_tokens'),
  ('audit_logs', 'user_id', 'fk_account_audit_logs'),
  ('users', 'deleted_by', 'fk_account_archive_actor')
 ) AS refs(table_name, column_name, constraint_name)
 LOOP
  IF NOT EXISTS (
   SELECT 1 FROM pg_constraint
   WHERE conname = reference.constraint_name
     AND conrelid = to_regclass(reference.table_name)
  ) THEN
   EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES users(id) ON DELETE RESTRICT NOT VALID',
    reference.table_name, reference.constraint_name, reference.column_name);
  END IF;
 END LOOP;
END $account_fk$;

-- Intentionally NO activity-history backfill, default tracking timestamp, status
-- conversion, user/domain deletion, or domain cascading FK changes. Historical
-- absence of login/activity data must remain UNKNOWN, never "inactive".
COMMIT;
