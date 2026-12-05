type SqlValue = string | number | null;

const claimColumns = `c.id, c.item_id, c.claimant_id, c.reason, COALESCE(c.secret_details, '') AS secret_details,
  c.status, COALESCE(c.review_note, '') AS review_note, c.reviewed_by, c.client_request_id, c.request_digest,
  c.created_at, c.updated_at`;
const handoverColumns = `h.id, h.claim_id, h.item_id, h.recipient_id, h.recipient_name,
  COALESCE(h.recipient_student_id, '') AS recipient_student_id, h.staff_id, h.handover_date,
  COALESCE(h.handover_location, '') AS handover_location, COALESCE(h.notes, '') AS notes, h.created_at,
  COALESCE(h.evidence_image, '') AS evidence_image, h.evidence_images, h.client_request_id, h.request_digest`;

function userJson(id: string, contact = false) {
  return `(SELECT json_object('id', u.id, 'name', u.name, 'role', u.role,
    'avatar', COALESCE(u.avatar, ''), 'avatar_url', COALESCE(u.avatar_url, '')${contact ? `,
    'email', u.email, 'phone', COALESCE(u.phone, ''), 'student_id', COALESCE(u.student_id, '')` : ''})
    FROM users u WHERE u.id = ${id} AND u.deleted_at IS NULL)`;
}

function itemJson(id: string) {
  return `(SELECT json_object('id', i.id, 'title', i.title, 'user_id', i.user_id, 'type', i.type, 'status', i.status,
    'description', i.description, 'date', i.date, 'time', i.time, 'color', i.color, 'brand', i.brand,
    'distinct_features', i.distinct_features, 'current_storage_location', i.current_storage_location,
    'custody_status', i.custody_status, 'category_id', i.category_id, 'location_id', i.location_id,
    'is_locked', json(CASE WHEN i.is_locked = 1 THEN 'true' ELSE 'false' END),
    'is_hidden', json(CASE WHEN i.is_hidden = 1 THEN 'true' ELSE 'false' END),
    'created_at', i.created_at, 'updated_at', i.updated_at,
    'images', json((SELECT json_group_array(json_object('id', im.id, 'item_id', im.item_id,
      'image_url', im.image_url, 'is_primary', json(CASE WHEN im.is_primary = 1 THEN 'true' ELSE 'false' END),
      'sort_order', im.sort_order)) FROM (SELECT * FROM item_images WHERE item_id = i.id ORDER BY sort_order, id) im)),
    'category', json((SELECT json_object('id', ct.id, 'name', ct.name) FROM categories ct WHERE ct.id = i.category_id)),
    'location', json((SELECT json_object('id', l.id, 'name', l.name, 'code', l.code) FROM locations l WHERE l.id = i.location_id)))
    FROM items i WHERE i.id = ${id} AND i.deleted_at IS NULL)`;
}

const evidenceJson = `(SELECT json_group_array(json_object('id', e.id, 'claim_id', e.claim_id,
  'image_url', e.image_url, 'description', COALESCE(e.description, '')))
  FROM (SELECT * FROM claim_evidences WHERE claim_id = c.id ORDER BY id) e)`;
const claimSelect = `SELECT ${claimColumns}, ${itemJson('c.item_id')} AS item_json,
  ${userJson('c.claimant_id', true)} AS claimant_json, ${userJson('c.reviewed_by')} AS reviewer_json,
  ${evidenceJson} AS evidences_json FROM claims c`;
const handoverSelect = `SELECT ${handoverColumns}, ${itemJson('h.item_id')} AS item_json,
  ${userJson('h.recipient_id', true)} AS recipient_json, ${userJson('h.staff_id')} AS staff_json,
  (SELECT json_object('id', c.id, 'item_id', c.item_id, 'claimant_id', c.claimant_id, 'status', c.status,
    'reason', c.reason, 'secret_details', COALESCE(c.secret_details, ''), 'reviewed_by', c.reviewed_by,
    'review_note', COALESCE(c.review_note, ''), 'created_at', c.created_at, 'updated_at', c.updated_at)
    FROM claims c WHERE c.id = h.claim_id AND c.deleted_at IS NULL) AS claim_json FROM handover_records h`;

type ClaimRow = Record<string, unknown> & {
  id: number; claimant_id: number; request_digest: string | null;
  item_json: string | null; claimant_json: string | null; reviewer_json: string | null; evidences_json: string;
};
type HandoverRow = Record<string, unknown> & {
  id: number; request_digest: string | null; evidence_images: string | null; item_json: string | null;
  recipient_json: string | null; staff_json: string | null; claim_json: string | null;
};

export type ClaimReviewStatus = 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED' | 'READY_FOR_HANDOVER';

interface RetryInput { actor: number; key: string | null; digest: string }
interface SubmitInput extends RetryInput {
  item: number; reason: string; secret: string; evidence: string[] | null; possibleAvatarIds: string[];
}
interface HandoverInput extends RetryInput {
  claim: number; name: string; student: string; location: string; notes: string; images: string[];
}

export type WriteIssue = 'ITEM_MISSING' | 'OWN_ITEM' | 'ITEM_UNAVAILABLE' | 'ACTIVE_CLAIM' | 'CLAIM_MISSING' |
  'FINALIZED' | 'MUST_APPROVE' | 'WINNER_CONFLICT' | 'HANDOVER_CONFLICT' | 'INVALID_EVIDENCE' | 'EVIDENCE_ATTACHED';
type WriteResult<T> = { row: T; issue?: never } | { issue: WriteIssue; row?: never };

const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const winners = "('APPROVED', 'READY_FOR_HANDOVER', 'COMPLETED')";
const uploadPrefix = '/api/v1/uploads/';
const validOwnedUpload = `EXISTS (SELECT 1 FROM uploaded_images m
  WHERE m.id = substr(e.value, ${uploadPrefix.length + 1}) AND m.user_id = p.actor
    AND m.purpose = 'general' AND m.content_type IN ('image/jpeg', 'image/png', 'image/webp'))`;
const postAttachment = 'EXISTS (SELECT 1 FROM item_images im WHERE im.image_url = e.value)';
const submitState = `WITH payload(item, actor, request_key, images, possible_avatar_ids) AS (VALUES (?, ?, ?, ?, ?)),
  candidate AS (SELECT i.id AS item_id, i.user_id AS owner, p.actor,
  CASE
    WHEN i.id IS NULL THEN 'ITEM_MISSING'
    WHEN i.user_id = p.actor THEN 'OWN_ITEM'
    WHEN i.is_locked = 1 OR i.is_hidden = 1 OR i.status IN ('CLOSED', 'RETURNED') THEN 'ITEM_UNAVAILABLE'
    WHEN EXISTS (SELECT 1 FROM claims c WHERE c.item_id = p.item AND c.claimant_id = p.actor
      AND c.status <> 'REJECTED' AND c.deleted_at IS NULL) THEN 'ACTIVE_CLAIM'
    WHEN EXISTS (SELECT 1 FROM json_each(p.possible_avatar_ids) e JOIN uploaded_images m ON m.id = e.value
      WHERE m.purpose = 'avatar') OR EXISTS (SELECT 1 FROM json_each(p.images) e
      WHERE instr(e.value, '${uploadPrefix}') = 1 AND (NOT ${validOwnedUpload} OR ${postAttachment})) THEN 'INVALID_EVIDENCE'
  END AS issue,
  EXISTS (SELECT 1 FROM claims c WHERE c.claimant_id = p.actor AND c.client_request_id = p.request_key) AS replay
  FROM payload p LEFT JOIN items i ON i.id = p.item AND i.deleted_at IS NULL)`;
const reviewState = `WITH payload(claim, target) AS (VALUES (?, ?)),
  candidate AS (SELECT c.id, CASE
    WHEN c.id IS NULL THEN 'CLAIM_MISSING'
    WHEN i.id IS NULL THEN 'ITEM_MISSING'
    WHEN c.status IN ('APPROVED', 'READY_FOR_HANDOVER')
      AND p.target NOT IN ('READY_FOR_HANDOVER', 'REJECTED') THEN 'WINNER_CONFLICT'
    WHEN p.target = 'APPROVED' AND (i.status = 'RETURNED' OR EXISTS (
      SELECT 1 FROM claims other WHERE other.item_id = c.item_id AND other.id <> c.id
        AND other.status IN ${winners})) THEN 'WINNER_CONFLICT'
    WHEN c.status IN ('COMPLETED', 'REJECTED') THEN 'FINALIZED'
    WHEN p.target = 'READY_FOR_HANDOVER' AND c.status IS NOT 'APPROVED' THEN 'MUST_APPROVE'
  END AS issue FROM payload p LEFT JOIN claims c ON c.id = p.claim AND c.deleted_at IS NULL
  LEFT JOIN items i ON i.id = c.item_id AND i.deleted_at IS NULL)`;
const handoverState = `WITH payload(claim, actor, request_key, images) AS (VALUES (?, ?, ?, ?)),
  candidate AS (SELECT c.id AS claim, c.item_id AS item, c.claimant_id AS recipient, p.actor,
  CASE
    WHEN c.id IS NULL THEN 'CLAIM_MISSING'
    WHEN i.id IS NULL THEN 'ITEM_MISSING'
    WHEN i.status = 'RETURNED' THEN 'MUST_APPROVE'
    WHEN EXISTS (SELECT 1 FROM handover_records h WHERE h.claim_id = c.id OR h.item_id = c.item_id)
      THEN 'HANDOVER_CONFLICT'
    WHEN c.status IS NULL OR c.status NOT IN ('APPROVED', 'READY_FOR_HANDOVER') THEN 'MUST_APPROVE'
    WHEN EXISTS (SELECT 1 FROM json_each(p.images) e WHERE NOT (
      length(e.value) = ${uploadPrefix.length + 32} AND instr(e.value, '${uploadPrefix}') = 1
      AND substr(e.value, ${uploadPrefix.length + 1}) NOT GLOB '*[^0-9a-f]*' AND ${validOwnedUpload}))
      THEN 'INVALID_EVIDENCE'
    WHEN EXISTS (SELECT 1 FROM json_each(p.images) e WHERE ${postAttachment}) THEN 'EVIDENCE_ATTACHED'
  END AS issue,
  EXISTS (SELECT 1 FROM handover_records h WHERE h.staff_id = p.actor AND h.client_request_id = p.request_key) AS replay
  FROM payload p LEFT JOIN claims c ON c.id = p.claim AND c.deleted_at IS NULL
  LEFT JOIN items i ON i.id = c.item_id AND i.deleted_at IS NULL)`;

function failureIssue(result: D1Result<{ issue: WriteIssue | null }>) {
  const issue = result.results[0]?.issue;
  if (!issue) throw new Error('Missing claim transaction outcome');
  return issue;
}

export class ClaimsRepository {
  constructor(private readonly db: D1Database) {}

  async list({ status, claimantId, itemId }: { status: string; claimantId: number | null; itemId: number | null }) {
    const conditions = ['c.deleted_at IS NULL'];
    const values: SqlValue[] = [];
    if (status) { conditions.push('c.status = ?'); values.push(status); }
    if (claimantId !== null) { conditions.push('c.claimant_id = ?'); values.push(claimantId); }
    if (itemId !== null) { conditions.push('c.item_id = ?'); values.push(itemId); }
    const result = await this.db.prepare(`${claimSelect} WHERE ${conditions.join(' AND ')}
      ORDER BY c.created_at DESC, c.id DESC`).bind(...values).all<ClaimRow>();
    return result.results;
  }

  detail(id: number, claimantId: number | null) {
    const scope = claimantId === null ? '' : 'AND c.claimant_id = ?';
    return this.db.prepare(`${claimSelect} WHERE c.id = ? AND c.deleted_at IS NULL ${scope}`)
      .bind(id, ...(claimantId === null ? [] : [claimantId])).first<ClaimRow>();
  }

  exists(id: number) {
    return this.db.prepare('SELECT id FROM claims WHERE id = ? AND deleted_at IS NULL').bind(id).first<number>('id');
  }

  async listHandovers() {
    const result = await this.db.prepare(`${handoverSelect} ORDER BY h.created_at DESC, h.id DESC`).all<HandoverRow>();
    return result.results;
  }

  private async transaction(statements: D1PreparedStatement[]) {
    const results = await this.db.batch(statements);
    if (results.some(result => !result.success)) throw new Error('Claim transaction failed');
    return results;
  }

  async submit(input: SubmitInput): Promise<WriteResult<ClaimRow>> {
    const { item, actor, key, digest, reason, secret } = input;
    const images = JSON.stringify(input.evidence ?? []);
    const args = [item, actor, key, images, JSON.stringify(input.possibleAvatarIds)] as const;
    // In a D1 batch, each side effect is gated on the immediately preceding
    // write. An unsuccessful or replayed insert must not add notifications or evidence.
    const [inserted, , , result, diagnostic] = await this.transaction([
      this.db.prepare(`${submitState} INSERT INTO claims
        (item_id, claimant_id, client_request_id, request_digest, reason, secret_details, status)
        SELECT item_id, actor, ?, ?, ?, ?, 'PENDING' FROM candidate WHERE issue IS NULL AND replay = 0
        RETURNING id`).bind(...args, key, digest, reason, secret),
      this.db.prepare(`INSERT INTO notifications (user_id, title, message, type, related_id)
        SELECT i.user_id, 'Yêu cầu nhận đồ mới', 'Yêu cầu nhận đồ #' || c.id, 'CLAIM_CREATED', c.id
        FROM items i JOIN claims c ON c.item_id = i.id WHERE changes() = 1 AND c.id = last_insert_rowid()`),
      this.db.prepare(`INSERT INTO claim_evidences (claim_id, image_url)
        SELECT n.related_id, e.value FROM notifications n, json_each(?) e
        WHERE changes() = 1 AND n.id = last_insert_rowid() ORDER BY CAST(e.key AS INTEGER)`).bind(images),
      key === null
        ? this.db.prepare(`${claimSelect} WHERE c.item_id = ? AND c.claimant_id = ?
            AND c.deleted_at IS NULL ORDER BY c.id DESC LIMIT 1`).bind(item, actor)
        : this.db.prepare(`${claimSelect} WHERE c.claimant_id = ? AND c.client_request_id = ?`).bind(actor, key),
      this.db.prepare(`${submitState} SELECT issue FROM candidate`).bind(...args),
    ]);
    const row = result.results[0] as ClaimRow | undefined;
    if (row && (key !== null || inserted.results.length === 1)) return { row };
    return { issue: failureIssue(diagnostic as D1Result<{ issue: WriteIssue | null }>) };
  }

  async review(id: number, actor: number, target: ClaimReviewStatus, note: string) {
    const [updated, , , , diagnostic] = await this.transaction([
      this.db.prepare(`${reviewState} UPDATE claims SET status = ?, reviewed_by = ?, review_note = ?, updated_at = ${now}
        WHERE id IN (SELECT id FROM candidate WHERE issue IS NULL) RETURNING id`).bind(id, target, target, actor, note),
      this.db.prepare(`INSERT INTO audit_logs (user_id, action, entity, entity_id, description)
        SELECT ?, 'CLAIM_' || ?, 'claim', ?, 'Claim review status changed' WHERE changes() = 1`).bind(actor, target, id),
      this.db.prepare(`INSERT INTO notifications (user_id, title, message, type, related_id)
        SELECT claimant_id, 'Trạng thái yêu cầu nhận đồ đã thay đổi', ?, 'CLAIM_UPDATED', id
        FROM claims WHERE changes() = 1 AND id = ?`).bind(target, id),
      this.db.prepare(`UPDATE items SET is_locked = 1, updated_at = ${now}
        WHERE changes() = 1 AND ? = 'APPROVED' AND id = (SELECT item_id FROM claims WHERE id = ?)`)
        .bind(target, id),
      this.db.prepare(`${reviewState} SELECT issue FROM candidate`).bind(id, target),
    ]);
    return updated.results.length === 1 ? null : failureIssue(diagnostic as D1Result<{ issue: WriteIssue | null }>);
  }

  async handover(input: HandoverInput): Promise<WriteResult<HandoverRow>> {
    const { claim, actor, key, digest, name, student, location, notes } = input;
    const images = JSON.stringify(input.images);
    const args = [claim, actor, key, images] as const;
    const [inserted, , , , , result, diagnostic] = await this.transaction([
      this.db.prepare(`${handoverState} INSERT INTO handover_records
        (claim_id, item_id, recipient_id, staff_id, recipient_name, recipient_student_id, handover_location,
          notes, handover_date, evidence_image, evidence_images, client_request_id, request_digest)
        SELECT c.claim, c.item, c.recipient, c.actor, COALESCE(NULLIF(?, ''), u.name, ''),
          COALESCE(NULLIF(?, ''), u.student_id, ''), ?, ?, ${now}, ?, ?, ?, ?
        FROM candidate c LEFT JOIN users u ON u.id = c.recipient AND u.deleted_at IS NULL
        WHERE c.issue IS NULL AND c.replay = 0 RETURNING id`)
        .bind(...args, name, student, location, notes, input.images[0] ?? '', images, key, digest),
      this.db.prepare(`UPDATE claims SET status = 'COMPLETED', reviewed_by = ?, updated_at = ${now}
        WHERE changes() = 1 AND id = ?`).bind(actor, claim),
      this.db.prepare(`UPDATE items SET status = 'RETURNED', is_locked = 1, updated_at = ${now}
        WHERE changes() = 1 AND id = (SELECT item_id FROM claims WHERE id = ?)`).bind(claim),
      this.db.prepare(`INSERT INTO audit_logs (user_id, action, entity, entity_id, description)
        SELECT staff_id, 'HANDOVER_COMPLETED', 'handover', id, 'Completed claim handover'
        FROM handover_records WHERE changes() = 1 AND claim_id = ?`).bind(claim),
      this.db.prepare(`INSERT INTO notifications (user_id, title, message, type, related_id)
        SELECT recipient_id, 'Bàn giao tài sản hoàn tất', 'Vật phẩm #' || item_id, 'CLAIM_UPDATED', claim_id
        FROM handover_records WHERE changes() = 1 AND claim_id = ?`).bind(claim),
      key === null
        ? this.db.prepare(`${handoverSelect} WHERE h.claim_id = ?`).bind(claim)
        : this.db.prepare(`${handoverSelect} WHERE h.staff_id = ? AND h.client_request_id = ?`).bind(actor, key),
      this.db.prepare(`${handoverState} SELECT issue FROM candidate`).bind(...args),
    ]);
    const row = result.results[0] as HandoverRow | undefined;
    if (row && (key !== null || inserted.results.length === 1)) return { row };
    return { issue: failureIssue(diagnostic as D1Result<{ issue: WriteIssue | null }>) };
  }
}
