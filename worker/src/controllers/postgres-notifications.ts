import { HttpError, failure, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

const chatTarget = `COALESCE(
  (SELECT c.id
    FROM chat_conversations c
    JOIN LATERAL (
      SELECT ABS(EXTRACT(EPOCH FROM (m.created_at - n.created_at))) AS distance
      FROM chat_messages m
      WHERE m.conversation_id = c.id AND m.sender_id <> $1
        AND m.created_at BETWEEN n.created_at - INTERVAL '10 minutes' AND n.created_at + INTERVAL '10 minutes'
      ORDER BY distance LIMIT 1
    ) signal ON TRUE
    WHERE (c.id = n.related_id OR c.item_id = n.related_id)
      AND (c.participant_a = $1 OR c.participant_b = $1)
      AND CASE WHEN c.participant_a = $1 THEN c.deleted_by_a_at IS NULL ELSE c.deleted_by_b_at IS NULL END
    ORDER BY signal.distance, CASE WHEN c.id = n.related_id THEN 0 ELSE 1 END, c.id DESC LIMIT 1),
  (SELECT c.id FROM chat_conversations c
    WHERE c.id = n.related_id AND (c.participant_a = $1 OR c.participant_b = $1)
      AND CASE WHEN c.participant_a = $1 THEN c.deleted_by_a_at IS NULL ELSE c.deleted_by_b_at IS NULL END
    LIMIT 1),
  (SELECT c.id FROM chat_conversations c
    WHERE c.item_id = n.related_id AND (c.participant_a = $1 OR c.participant_b = $1)
      AND CASE WHEN c.participant_a = $1 THEN c.deleted_by_a_at IS NULL ELSE c.deleted_by_b_at IS NULL END
    ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC LIMIT 1)
)`;

export async function handlePostgresNotifications(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/notifications' && path !== '/api/v1/notifications/read-all' && !/^\/api\/v1\/notifications\/\d+\/read$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/notifications') {
      const rows = await db.query(`SELECT n.id, n.user_id, n.title, n.message, UPPER(TRIM(COALESCE(n.type, ''))) AS type,
        n.related_id, target.target_type, target.target_id,
        CASE WHEN target.target_type IS NULL THEN NULL ELSE target.target_id IS NOT NULL END AS target_available,
        n.is_read, n.created_at, n.updated_at
        FROM notifications n
        LEFT JOIN LATERAL (
          SELECT
            CASE
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) = 'CHAT_MESSAGE' THEN 'CONVERSATION'
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) = 'CLAIM_CREATED' AND $2 = 'USER' THEN 'ITEM'
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) IN ('CLAIM_CREATED', 'CLAIM_UPDATED', 'HANDOVER_COMPLETED') THEN 'CLAIM'
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) IN ('ITEM_UPDATED', 'ITEM_CREATED') THEN 'ITEM'
              ELSE NULL
            END AS target_type,
            CASE
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) = 'CHAT_MESSAGE' THEN ${chatTarget}
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) = 'CLAIM_CREATED' AND $2 = 'USER' THEN
                (SELECT c.item_id FROM claims c JOIN items i ON i.id = c.item_id
                  WHERE c.id = n.related_id AND c.deleted_at IS NULL AND i.deleted_at IS NULL AND i.user_id = $1 LIMIT 1)
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) IN ('CLAIM_CREATED', 'CLAIM_UPDATED', 'HANDOVER_COMPLETED') THEN
                (SELECT c.id FROM claims c WHERE c.id = n.related_id AND c.deleted_at IS NULL
                  AND ($2 IN ('STAFF', 'ADMIN') OR c.claimant_id = $1) LIMIT 1)
              WHEN UPPER(TRIM(COALESCE(n.type, ''))) IN ('ITEM_UPDATED', 'ITEM_CREATED') THEN
                (SELECT i.id FROM items i WHERE i.id = n.related_id AND i.deleted_at IS NULL
                  AND (i.is_hidden = FALSE OR i.user_id = $1 OR $2 IN ('STAFF', 'ADMIN')) LIMIT 1)
              ELSE NULL
            END AS target_id
        ) target ON TRUE
        WHERE n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC`, [current.account.id, current.account.role]);
      return success(rows.rows);
    }
    if (request.method === 'PUT' && path === '/api/v1/notifications/read-all') {
      await db.query('UPDATE notifications SET is_read = TRUE, updated_at = NOW() WHERE user_id = $1 AND is_read = FALSE', [current.account.id]);
      return success(null);
    }
    if (request.method === 'PUT') {
      const id = Number(path.split('/').at(-2));
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'INVALID_REQUEST', 'Mã thông báo không hợp lệ.');
      const updated = await db.query('UPDATE notifications SET is_read = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2', [id, current.account.id]);
      if (!updated.rowCount) throw new HttpError(404, 'NOTIFICATION_NOT_FOUND', 'Không tìm thấy thông báo.');
      return success(null);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
