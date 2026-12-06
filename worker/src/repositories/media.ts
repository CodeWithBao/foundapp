export const MEDIA_CHUNK_BYTES = 1024 * 1024;
export const MEDIA_PATH = '/api/v1/uploads';
export const AVATAR_BYTES = MEDIA_CHUNK_BYTES;
export const AVATAR_EDGE = 512;
export type MediaPurpose = 'general' | 'avatar';

interface UploadedMedia {
  id: string;
  content_type: string;
  size: number;
  request_digest: string | null;
  purpose: MediaPurpose;
}

interface MediaAccess extends Omit<UploadedMedia, 'request_digest'> {
  user_id: number;
  sha256: string | null;
  is_public: number;
  is_retained: number;
  is_recipient: number;
  chunk_count: number;
}

// A missing or soft-deleted parent never cancels evidence retention. The
// handover list uses exact JSON string equality, not substring matching.
const evidenceRefs = (url: string) => `
  SELECT c.claimant_id AS recipient_id FROM claim_evidences e
  LEFT JOIN claims c ON c.id = e.claim_id WHERE e.image_url = ${url}
  UNION ALL
  SELECT h.recipient_id FROM handover_records h
  WHERE h.evidence_image = ${url} OR EXISTS (
    SELECT 1 FROM json_each(h.evidence_images) image
    WHERE json_type(h.evidence_images) = 'array' AND image.type = 'text' AND image.value = ${url}
  )`;
const evidence = evidenceRefs('?');

const currentAvatar = `EXISTS (SELECT 1 FROM users owner
  WHERE owner.id = m.user_id AND owner.avatar_url = '${MEDIA_PATH}/' || m.id)`;

// Include all retention sources in the same statement as the profile write.
// Only purpose-marked uploads can be selected; legacy or general uploads cannot
// acquire avatar visibility even if their evidence references are later removed.
export function eligibleAvatar(ownerId: string, mediaId: string) {
  return `EXISTS (SELECT 1 FROM uploaded_images m WHERE m.id = ${mediaId} AND m.user_id = ${ownerId}
    AND m.purpose = 'avatar' AND m.size <= ${AVATAR_BYTES} AND m.sha256 IS NOT NULL
    AND NOT EXISTS (${evidenceRefs(`'${MEDIA_PATH}/' || m.id`)}))`;
}

export function mediaAccess(db: D1Database, id: string, url: string, viewerId: number) {
  // Profile images have an intentionally public, current-avatar projection
  // (ordinary <img> consumers do not send the Firebase Authorization header).
  // Neither legacy avatar strings nor post attachments grant this purpose visibility.
  return db.prepare(`WITH evidence AS (${evidence})
    SELECT m.id, m.user_id, m.content_type, m.size, m.sha256,
      CASE WHEN m.purpose = 'avatar' THEN EXISTS (SELECT 1 FROM users owner
        WHERE owner.id = m.user_id AND owner.avatar_url = ? AND owner.status = 'ACTIVE' AND owner.deleted_at IS NULL)
      ELSE EXISTS(SELECT 1 FROM item_images ii JOIN items i ON i.id = ii.item_id
        WHERE ii.image_url = ? AND i.is_hidden = 0 AND i.deleted_at IS NULL) END AS is_public,
      EXISTS(SELECT 1 FROM evidence) AS is_retained,
      EXISTS(SELECT 1 FROM evidence WHERE recipient_id = ?) AS is_recipient,
      (SELECT count(*) FROM media_chunks mc WHERE mc.media_id = m.id) AS chunk_count
    FROM uploaded_images m WHERE m.id = ?`).bind(url, url, url, url, url, viewerId, id).first<MediaAccess>();
}

export function mediaChunk(db: D1Database, id: string, index: number) {
  return db.prepare(`SELECT data FROM media_chunks WHERE media_id = ? AND chunk_index = ?`)
    .bind(id, index).first<number[]>('data');
}

export async function saveMedia(db: D1Database, input: {
  id: string; userId: number; contentType: string; name: string; data: ArrayBuffer;
  key: string | null; requestDigest: string; sha256: string; purpose: MediaPurpose;
}) {
  // D1 batch statements run together in a transaction. The guarded insert and
  // actor-scoped read-back make concurrent replays resolve to the same row;
  // rejected replays must not write or replace any chunks.
  const statements = [db.prepare(`INSERT INTO uploaded_images
    (id, user_id, content_type, file_name, size, client_request_id, request_digest, created_at, sha256, purpose)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
      SELECT 1 FROM uploaded_images WHERE user_id = ? AND client_request_id = ?
    )`).bind(input.id, input.userId, input.contentType, input.name, input.data.byteLength,
    input.key, input.requestDigest, new Date().toISOString(), input.sha256, input.purpose, input.userId, input.key)];
  for (let offset = 0; offset < input.data.byteLength; offset += MEDIA_CHUNK_BYTES) {
    statements.push(db.prepare(`INSERT INTO media_chunks (media_id, chunk_index, data)
      SELECT id, ?, ? FROM uploaded_images WHERE id = ? AND user_id = ?`)
      .bind(offset / MEDIA_CHUNK_BYTES, input.data.slice(offset, offset + MEDIA_CHUNK_BYTES), input.id, input.userId));
  }
  statements.push(input.key === null
    ? db.prepare(`SELECT id, content_type, size, request_digest, purpose FROM uploaded_images WHERE id = ? AND user_id = ?`)
        .bind(input.id, input.userId)
    : db.prepare(`SELECT id, content_type, size, request_digest, purpose FROM uploaded_images WHERE user_id = ? AND client_request_id = ?`)
        .bind(input.userId, input.key));
  const results = await db.batch<UploadedMedia>(statements);
  if (results.some(result => !result.success)) throw new Error('Could not store media');
  const row = results.at(-1)?.results[0];
  if (!row) throw new Error('Missing result for media write');
  return row;
}

export async function deleteMedia(db: D1Database, id: string, url: string, userId: number) {
  // Check retention in the DELETE itself, not in an earlier request to D1.
  // The FK cascades to chunks; a surviving row can only be reported to its owner.
  const [deleted, remaining] = await db.batch<{ outcome?: 'retained' | 'avatar' }>([
    db.prepare(`WITH evidence AS (${evidence})
      DELETE FROM uploaded_images AS m WHERE m.id = ? AND m.user_id = ?
        AND NOT EXISTS(SELECT 1 FROM evidence) AND NOT (m.purpose = 'avatar' AND ${currentAvatar})
        RETURNING id`).bind(url, url, url, id, userId),
    db.prepare(`WITH evidence AS (${evidence})
      SELECT CASE WHEN EXISTS (SELECT 1 FROM evidence) THEN 'retained' ELSE 'avatar' END AS outcome
      FROM uploaded_images WHERE id = ? AND user_id = ?`).bind(url, url, url, id, userId),
  ]);
  if (!deleted.success || !remaining.success) throw new Error('Could not delete media');
  if (deleted.results.length) return 'deleted';
  return remaining.results[0]?.outcome ?? 'missing';
}
