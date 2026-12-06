CREATE TABLE preview_media_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  used_bytes INTEGER NOT NULL CHECK (used_bytes BETWEEN 0 AND 100000000)
) STRICT;
INSERT INTO preview_media_usage VALUES (1, 0);

CREATE TABLE preview_media_blobs (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  data BLOB CHECK (data IS NULL OR length(data) BETWEEN 1 AND 1500000)
) STRICT;

-- NULL data is a permanent fence: a late upload cannot recreate deleted bytes.
CREATE TRIGGER preview_media_insert_budget AFTER INSERT ON preview_media_blobs
WHEN NEW.data IS NOT NULL
BEGIN
  UPDATE preview_media_usage SET used_bytes = used_bytes + length(NEW.data)
    WHERE id = 1 AND used_bytes <= 100000000 - length(NEW.data);
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'PREVIEW_MEDIA_QUOTA') END;
END;

CREATE TRIGGER preview_media_valid_update BEFORE UPDATE ON preview_media_blobs
WHEN OLD.id <> NEW.id OR OLD.sha256 <> NEW.sha256 OR OLD.data IS NULL OR NEW.data IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'PREVIEW_MEDIA_IMMUTABLE');
END;

CREATE TRIGGER preview_media_release_budget AFTER UPDATE ON preview_media_blobs
BEGIN
  UPDATE preview_media_usage SET used_bytes = used_bytes - length(OLD.data) WHERE id = 1;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'PREVIEW_MEDIA_QUOTA_STATE') END;
END;

CREATE TRIGGER preview_media_keep_fence BEFORE DELETE ON preview_media_blobs
BEGIN
  SELECT RAISE(ABORT, 'PREVIEW_MEDIA_IMMUTABLE');
END;
