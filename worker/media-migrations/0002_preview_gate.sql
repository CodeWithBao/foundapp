CREATE TABLE preview_gate_attempts (
  email TEXT PRIMARY KEY NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;

CREATE INDEX preview_gate_attempts_expiry ON preview_gate_attempts (window_start);

CREATE TABLE preview_gate_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX preview_gate_sessions_expiry ON preview_gate_sessions (expires_at);
