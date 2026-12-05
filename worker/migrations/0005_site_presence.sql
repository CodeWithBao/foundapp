-- Anonymous presence is separate from account data. Expired rows are pruned
-- on heartbeat and excluded from reads even when there are no heartbeats.
CREATE TABLE site_presence (
    session_id TEXT PRIMARY KEY NOT NULL CHECK (
        length(session_id) = 32 AND session_id NOT GLOB '*[^0-9a-f]*'
    ),
    seen_at INTEGER NOT NULL CHECK (typeof(seen_at) = 'integer' AND seen_at >= 0)
) WITHOUT ROWID;
CREATE INDEX idx_site_presence_seen_at ON site_presence(seen_at);
