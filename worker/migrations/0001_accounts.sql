-- Stable numeric application identities; Firebase handles authentication.
-- Import existing IDs explicitly. Unlinked rows are not authentication principals.
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    -- New writes normalize email; NOCASE rejects collisions with historical casing.
    email TEXT NOT NULL COLLATE NOCASE,
    firebase_uid TEXT UNIQUE CHECK (firebase_uid IS NULL OR length(firebase_uid) BETWEEN 1 AND 128),
    -- Legacy Google subject, retained for import/audit only (not for authentication).
    google_sub TEXT,
    role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER', 'STAFF', 'ADMIN')),
    -- DELETED is an API projection of deleted_at, not a stored account status.
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'BANNED', 'INACTIVE')),
    phone TEXT,
    student_id TEXT,
    avatar TEXT,
    avatar_url TEXT,
    auth_provider TEXT DEFAULT 'LOCAL',
    -- Unix seconds. A verified token's iat must be strictly greater than this cutoff.
    auth_revoked_at INTEGER NOT NULL DEFAULT 0 CHECK (typeof(auth_revoked_at) = 'integer' AND auth_revoked_at >= 0),
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT,
    deleted_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    delete_reason TEXT,
    last_login_at TEXT,
    last_active_at TEXT,
    tracking_started_at TEXT
);

CREATE UNIQUE INDEX idx_users_email ON users(email);
CREATE UNIQUE INDEX idx_users_google_sub ON users(google_sub);
CREATE INDEX idx_users_deleted_at ON users(deleted_at);
CREATE INDEX idx_users_deleted_by ON users(deleted_by);
CREATE INDEX idx_users_last_login_at ON users(last_login_at);
CREATE INDEX idx_users_last_active_at ON users(last_active_at);

-- Legacy password-reset history only. Import timestamps and original IDs, never
-- token hashes or original credentials. No rows here can authorize a reset.
CREATE TABLE password_reset_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    session_version INTEGER NOT NULL,
    created_at TEXT,
    expires_at TEXT NOT NULL,
    consumed_at TEXT
);

CREATE INDEX idx_password_reset_tokens_user_id ON password_reset_tokens(user_id);
CREATE INDEX idx_password_reset_tokens_expires_at ON password_reset_tokens(expires_at);

-- Legacy HA identity metadata, not a D1 binding or a readiness prerequisite.
CREATE TABLE service_identities (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
);
