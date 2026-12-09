import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

const statuses = new Set(['PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'READY_FOR_HANDOVER', 'COMPLETED']);

const claimColumns = `c.id, c.item_id, c.claimant_id, c.reason, c.secret_details, c.status, c.review_note,
  c.reviewed_by, to_jsonb(c)->>'client_request_id' AS client_request_id, c.created_at, c.updated_at,
  (SELECT json_build_object(
    'id', i.id, 'title', i.title, 'user_id', i.user_id, 'type', i.type, 'status', i.status,
    'description', i.description, 'date', i.date, 'time', i.time, 'color', i.color, 'brand', i.brand,
    'distinct_features', i.distinct_features, 'category_id', i.category_id, 'location_id', i.location_id,
    'created_at', i.created_at, 'updated_at', i.updated_at,
    'images', COALESCE((SELECT json_agg(json_build_object('id', im.id, 'item_id', im.item_id, 'image_url', im.image_url, 'is_primary', im.is_primary, 'sort_order', im.sort_order) ORDER BY im.sort_order, im.id) FROM item_images im WHERE im.item_id = i.id), '[]'::json)
  ) FROM items i WHERE i.id = c.item_id AND i.deleted_at IS NULL) AS item,
  (SELECT json_build_object('id', u.id, 'name', u.name, 'email', u.email, 'phone', u.phone, 'student_id', u.student_id, 'role', u.role, 'avatar', u.avatar, 'avatar_url', u.avatar_url) FROM users u WHERE u.id = c.claimant_id AND u.deleted_at IS NULL) AS claimant,
  (SELECT json_build_object('id', u.id, 'name', u.name, 'role', u.role, 'avatar', u.avatar, 'avatar_url', u.avatar_url) FROM users u WHERE u.id = c.reviewed_by AND u.deleted_at IS NULL) AS reviewer,
  COALESCE((SELECT json_agg(json_build_object('id', e.id, 'claim_id', e.claim_id, 'image_url', e.image_url, 'description', e.description) ORDER BY e.id) FROM claim_evidences e WHERE e.claim_id = c.id), '[]'::json) AS evidences`;

const handoverColumns = `h.id, h.claim_id, h.item_id, h.recipient_id, h.recipient_name, h.recipient_student_id,
  h.staff_id, h.handover_date, h.handover_location, h.notes, h.evidence_image, h.evidence_images, h.created_at,
  (SELECT json_build_object('id', i.id, 'title', i.title, 'user_id', i.user_id, 'type', i.type, 'status', i.status,
    'images', COALESCE((SELECT json_agg(json_build_object('id', im.id, 'image_url', im.image_url, 'is_primary', im.is_primary, 'sort_order', im.sort_order) ORDER BY im.sort_order, im.id) FROM item_images im WHERE im.item_id = i.id), '[]'::json)) FROM items i WHERE i.id = h.item_id) AS item,
  (SELECT json_build_object('id', u.id, 'name', u.name, 'email', u.email, 'phone', u.phone, 'student_id', u.student_id, 'role', u.role) FROM users u WHERE u.id = h.recipient_id) AS recipient,
  (SELECT json_build_object('id', u.id, 'name', u.name, 'role', u.role) FROM users u WHERE u.id = h.staff_id) AS staff,
  (SELECT json_build_object('id', c.id, 'item_id', c.item_id, 'claimant_id', c.claimant_id, 'status', c.status, 'reason', c.reason, 'review_note', c.review_note) FROM claims c WHERE c.id = h.claim_id) AS claim`;

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

function claimId(path: string) {
  const value = path.split('/').filter(Boolean).at(-1)!;
  return identifier(value);
}

function staff(role: string) {
  if (role !== 'STAFF' && role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'Chỉ STAFF hoặc ADMIN được thực hiện thao tác này.');
}

async function notify(db: PostgresDatabase, userId: number, title: string, message: string, type: string, relatedId: number) {
  await db.query('INSERT INTO notifications (user_id, title, message, type, related_id, is_read, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, FALSE, NOW(), NOW())', [userId, title, message, type, relatedId]);
}

export async function handlePostgresClaims(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/claims' && path !== '/api/v1/claims/handovers' && !/^\/api\/v1\/claims\/\d+(\/review|\/approve|\/reject|\/ready|\/handover)?$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (request.method === 'POST' && path === '/api/v1/claims') {
      const body = await jsonObject(request);
      const itemId = identifier(String(body.item_id));
      const reason = field(body.reason, 5000, true);
      const secretDetails = field(body.secret_details, 5000);
      const evidence = Array.isArray(body.evidences) ? body.evidences : [];
      if (evidence.length > 8) throw new HttpError(400, 'INVALID_REQUEST', 'Tối đa 8 bằng chứng.');
      return success(await db.transaction(async tx => {
        const itemResult = await tx.query<{ user_id: number; is_locked: boolean; status: string }>('SELECT user_id, is_locked, status FROM items WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [itemId]);
        const item = itemResult.rows[0];
        if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
        if (item.user_id === current.account.id) throw new HttpError(400, 'INVALID_REQUEST', 'Không thể nhận lại vật phẩm do chính bạn đăng.');
        if (item.is_locked || item.status === 'CLOSED' || item.status === 'RETURNED') throw new HttpError(409, 'ITEM_NOT_CLAIMABLE', 'Vật phẩm không thể nhận yêu cầu.');
        const duplicate = await tx.query('SELECT id FROM claims WHERE item_id = $1 AND claimant_id = $2 AND status <> \'REJECTED\' AND deleted_at IS NULL LIMIT 1', [itemId, current.account.id]);
        if (duplicate.rows[0]) throw new HttpError(409, 'CLAIM_ALREADY_EXISTS', 'Bạn đã gửi yêu cầu cho vật phẩm này.');
        const inserted = await tx.query<{ id: number }>('INSERT INTO claims (item_id, claimant_id, reason, secret_details, status, created_at, updated_at) VALUES ($1, $2, $3, $4, \'PENDING\', NOW(), NOW()) RETURNING id', [itemId, current.account.id, reason, secretDetails]);
        const claim = inserted.rows[0];
        if (!claim) throw new Error('Claim insert returned no row');
        for (const raw of evidence) {
          if (!raw || typeof raw !== 'object' || typeof raw.image_url !== 'string') throw new HttpError(400, 'INVALID_REQUEST', 'Bằng chứng không hợp lệ.');
          await tx.query('INSERT INTO claim_evidences (claim_id, image_url, description) VALUES ($1, $2, $3)', [claim.id, field(raw.image_url, 2048, true), field(raw.description, 2000)]);
        }
        await notify(tx, item.user_id, 'Có yêu cầu nhận lại vật phẩm', 'Một người dùng đã gửi yêu cầu nhận lại vật phẩm của bạn.', 'CLAIM_CREATED', claim.id);
        return claim;
      }), 201);
    }
    if (request.method === 'GET' && path === '/api/v1/claims') {
      const url = new URL(request.url);
      const values: unknown[] = [];
      const where = ['c.deleted_at IS NULL'];
      if (current.account.role === 'USER') { values.push(current.account.id); where.push(`c.claimant_id = $${values.length}`); }
      else if (url.searchParams.get('claimant_id')) { values.push(identifier(url.searchParams.get('claimant_id')!)); where.push(`c.claimant_id = $${values.length}`); }
      if (url.searchParams.get('item_id')) { values.push(identifier(url.searchParams.get('item_id')!)); where.push(`c.item_id = $${values.length}`); }
      if (url.searchParams.get('status')) { const status = url.searchParams.get('status')!; if (!statuses.has(status)) throw new HttpError(400, 'INVALID_REQUEST', 'Trạng thái không hợp lệ.'); values.push(status); where.push(`c.status = $${values.length}`); }
      const rows = await db.query(`SELECT ${claimColumns} FROM claims c WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC, c.id DESC`, values);
      return success(rows.rows);
    }
    if (request.method === 'GET' && path === '/api/v1/claims/handovers') {
      staff(current.account.role);
      const rows = await db.query(`SELECT ${handoverColumns} FROM handover_records h ORDER BY h.created_at DESC, h.id DESC`);
      return success(rows.rows);
    }
    const id = claimId(path);
    if (request.method === 'GET' && /^\/api\/v1\/claims\/\d+$/.test(path)) {
      const result = await db.query(`SELECT ${claimColumns} FROM claims c WHERE c.id = $1 AND c.deleted_at IS NULL`, [id]);
      const claim = result.rows[0];
      if (!claim) throw new HttpError(404, 'CLAIM_NOT_FOUND', 'Không tìm thấy yêu cầu.');
      if (current.account.role === 'USER' && claim.claimant_id !== current.account.id) throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền xem yêu cầu này.');
      const evidences = await db.query('SELECT id, claim_id, image_url, description FROM claim_evidences WHERE claim_id = $1 ORDER BY id ASC', [id]);
      return success({ ...claim, evidences: evidences.rows });
    }
    if (request.method === 'PUT' && /^\/api\/v1\/claims\/\d+\/(review|approve|reject|ready)$/.test(path)) {
      staff(current.account.role);
      const action = path.split('/').at(-1)!;
      const next = ({ review: 'UNDER_REVIEW', approve: 'APPROVED', reject: 'REJECTED', ready: 'READY_FOR_HANDOVER' } as const)[action as 'review' | 'approve' | 'reject' | 'ready'];
      const body = await jsonObject(request);
      const note = field(body.note, 5000);
      await db.transaction(async tx => {
        const locked = await tx.query<{ status: string; claimant_id: number; item_id: number }>('SELECT status, claimant_id, item_id FROM claims WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
        const claim = locked.rows[0];
        if (!claim) throw new HttpError(404, 'CLAIM_NOT_FOUND', 'Không tìm thấy yêu cầu.');
        if (next === 'APPROVED') {
          const winner = await tx.query('SELECT id FROM claims WHERE item_id = $1 AND id <> $2 AND status IN (\'APPROVED\', \'READY_FOR_HANDOVER\', \'COMPLETED\') AND deleted_at IS NULL LIMIT 1', [claim.item_id, id]);
          if (winner.rows[0]) throw new HttpError(409, 'ITEM_ALREADY_CLAIMED', 'Vật phẩm đã được duyệt cho yêu cầu khác.');
          await tx.query('UPDATE items SET is_locked = TRUE, updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [claim.item_id]);
        }
        await tx.query('UPDATE claims SET status = $1, review_note = $2, reviewed_by = $3, updated_at = NOW() WHERE id = $4', [next, note, current.account.id, id]);
        await notify(tx, claim.claimant_id, `Yêu cầu đã được cập nhật: ${next}`, note || 'Yêu cầu của bạn đã được bộ phận hỗ trợ cập nhật.', 'CLAIM_UPDATED', id);
      });
      return success(null);
    }
    if (request.method === 'POST' && path.endsWith('/handover')) {
      staff(current.account.role);
      const body = await jsonObject(request);
      const result = await db.transaction(async tx => {
        const locked = await tx.query<{ status: string; item_id: number; claimant_id: number }>('SELECT status, item_id, claimant_id FROM claims WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
        const claim = locked.rows[0];
        if (!claim) throw new HttpError(404, 'CLAIM_NOT_FOUND', 'Không tìm thấy yêu cầu.');
        if (claim.status !== 'READY_FOR_HANDOVER' && claim.status !== 'APPROVED') throw new HttpError(409, 'INVALID_CLAIM_STATE', 'Yêu cầu chưa sẵn sàng bàn giao.');
        const existing = await tx.query('SELECT id FROM handover_records WHERE claim_id = $1 OR item_id = $2 LIMIT 1', [id, claim.item_id]);
        if (existing.rows[0]) throw new HttpError(409, 'HANDOVER_ALREADY_EXISTS', 'Vật phẩm đã được bàn giao.');
        const recipient = await tx.query<{ name: string; student_id: string | null }>('SELECT name, student_id FROM users WHERE id = $1', [claim.claimant_id]);
        const evidenceImages = Array.isArray(body.evidence_images)
          ? body.evidence_images.filter(value => typeof value === 'string').map(value => field(value, 2048, true))
          : [];
        const legacyEvidence = field(body.evidence_image, 2048);
        if (legacyEvidence && !evidenceImages.includes(legacyEvidence)) evidenceImages.push(legacyEvidence);
        const handoverDate = field(body.handover_date ?? body.date, 64) || new Date().toISOString();
        const handover = await tx.query('INSERT INTO handover_records (claim_id, item_id, recipient_id, recipient_name, recipient_student_id, staff_id, handover_date, handover_location, notes, evidence_image, evidence_images, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW()) RETURNING id, claim_id, item_id, recipient_id, recipient_name, recipient_student_id, staff_id, handover_date, handover_location, notes, evidence_image, evidence_images, created_at', [id, claim.item_id, claim.claimant_id, field(body.recipient_name, 255) || recipient.rows[0]?.name || '', field(body.recipient_student_id, 100) || recipient.rows[0]?.student_id || null, current.account.id, handoverDate, field(body.location, 255), field(body.notes, 5000), evidenceImages[0] || '', JSON.stringify(evidenceImages)]);
        await tx.query('UPDATE claims SET status = \'COMPLETED\', reviewed_by = $1, updated_at = NOW() WHERE id = $2', [current.account.id, id]);
        await tx.query('UPDATE items SET status = \'RETURNED\', is_locked = TRUE, updated_at = NOW() WHERE id = $1', [claim.item_id]);
        await notify(tx, claim.claimant_id, 'Bàn giao hoàn tất', 'Yêu cầu nhận lại vật phẩm đã được hoàn tất.', 'HANDOVER_COMPLETED', id);
        return handover.rows[0];
      });
      return success(result);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
