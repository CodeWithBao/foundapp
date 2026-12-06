-- Worker fixed-window counters; operational state does not reference users.
CREATE TABLE rate_limits (
    key TEXT PRIMARY KEY NOT NULL,
    window_start INTEGER NOT NULL CHECK (typeof(window_start) = 'integer' AND window_start >= 0),
    hits INTEGER NOT NULL CHECK (typeof(hits) = 'integer' AND hits >= 0)
);
CREATE INDEX idx_rate_limits_window_start ON rate_limits(window_start);
