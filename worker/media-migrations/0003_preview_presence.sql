-- Anonymous, short-lived presence uses the isolated Preview D1, not the legacy D1 data store.
CREATE TABLE preview_presence (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (length(session_id) = 32 AND session_id NOT GLOB '*[^0-9a-f]*'),
  seen_at INTEGER NOT NULL
) STRICT;
CREATE INDEX preview_presence_seen_at ON preview_presence (seen_at);

CREATE TABLE preview_statistics_rate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  window_start INTEGER NOT NULL,
  hits INTEGER NOT NULL CHECK (hits BETWEEN 1 AND 100)
) STRICT;
