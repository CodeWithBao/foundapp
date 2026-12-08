-- PostgreSQL runtime contract for the Worker. Owner review and apply only after backup.
-- Backward-compatible: all changes are additive and preserve existing rows/history.

CREATE TABLE IF NOT EXISTS site_presence (
  session_id TEXT PRIMARY KEY,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start BIGINT NOT NULL,
  hits INTEGER NOT NULL CHECK (hits >= 0)
);
CREATE INDEX IF NOT EXISTS idx_site_presence_seen_at ON site_presence (seen_at);

ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS archived_by_a BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS archived_by_b BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS deleted_by_a_at TIMESTAMPTZ;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS deleted_by_b_at TIMESTAMPTZ;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS pinned_by_a BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS pinned_by_b BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS manual_unread_by_a BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS manual_unread_by_b BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS client_message_id TEXT;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS request_digest TEXT;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to_id BIGINT REFERENCES chat_messages(id) ON DELETE RESTRICT;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS forward_source_id BIGINT REFERENCES chat_messages(id) ON DELETE RESTRICT;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS recalled_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_message_client ON chat_messages (conversation_id, sender_id, client_message_id) WHERE client_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to_id ON chat_messages (reply_to_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_forward_source_id ON chat_messages (forward_source_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_recalled_at ON chat_messages (recalled_at);

ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS request_digest TEXT;
ALTER TABLE support_ticket_messages ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE support_ticket_messages ADD COLUMN IF NOT EXISTS request_digest TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_ticket_actor_request ON support_tickets (user_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_ticket_message_actor_request ON support_ticket_messages (sender_id, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS admin_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  updated_by BIGINT REFERENCES users(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_settings TO unifind_worker;

GRANT SELECT, INSERT, UPDATE, DELETE ON site_presence, rate_limits TO unifind_worker;
