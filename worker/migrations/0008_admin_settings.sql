-- ADMIN system settings are small, typed JSON values and never contain secrets.
CREATE TABLE admin_settings (
    setting_key TEXT PRIMARY KEY NOT NULL,
    setting_value TEXT NOT NULL CHECK (json_valid(setting_value)),
    updated_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_admin_settings_updated_by ON admin_settings(updated_by);
