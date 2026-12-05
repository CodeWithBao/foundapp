-- Legacy upload IDs and /api/v1/uploads/<id> URLs stay stable. Binary data
-- is split into 1 MiB-or-smaller rows to stay below D1's per-row limit.
CREATE TABLE uploaded_images (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 40),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    client_request_id TEXT,
    request_digest TEXT,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    file_name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (typeof(size) = 'integer' AND size BETWEEN 1 AND 10485760),
    sha256 TEXT CHECK (
        typeof(sha256) = 'text' AND length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'
        OR sha256 IS NULL
    ),
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX ux_upload_actor_request ON uploaded_images(user_id, client_request_id);
CREATE INDEX idx_uploaded_images_user_id ON uploaded_images(user_id);

-- Write metadata and chunks atomically. Writers/importers must check that
-- indices are contiguous from zero and that the lengths sum to the metadata size.
CREATE TABLE media_chunks (
    media_id TEXT NOT NULL REFERENCES uploaded_images(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (typeof(chunk_index) = 'integer' AND chunk_index >= 0),
    data BLOB NOT NULL CHECK (typeof(data) = 'blob' AND length(data) BETWEEN 1 AND 1048576),
    PRIMARY KEY (media_id, chunk_index)
);

-- Evidence URLs can also be external, so these are not foreign keys. Guard
-- canonical local upload URLs, including evidence attached to soft-deleted or
-- finalized claims. json_each checks exact entries in the legacy JSON array.
CREATE TRIGGER protect_uploaded_evidence
BEFORE DELETE ON uploaded_images
FOR EACH ROW
WHEN EXISTS (
    SELECT 1 FROM claim_evidences
    WHERE image_url = '/api/v1/uploads/' || OLD.id
) OR EXISTS (
    SELECT 1 FROM handover_records
    WHERE evidence_image = '/api/v1/uploads/' || OLD.id
) OR EXISTS (
    SELECT 1 FROM handover_records AS h, json_each(h.evidence_images) AS e
    WHERE e.type = 'text' AND e.value = '/api/v1/uploads/' || OLD.id
)
BEGIN
    SELECT RAISE(ABORT, 'uploaded image is retained as evidence');
END;
