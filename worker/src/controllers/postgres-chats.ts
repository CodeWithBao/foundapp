import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv, type PostgresIdentity } from '../services/postgres-auth.ts';

const base = '/api/v1/chats';
const maxChatImageBytes = 1_400_000;
const maxChatMessageBody = 1_900_000;

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv): Promise<PostgresIdentity> {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}

function messageDigest(body: Record<string, unknown>) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([
    body.text ?? '', body.image_url ?? '', body.reply_to_id ?? null, body.forward_source_id ?? body.forward_message_id ?? null,
  ]))).then(bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join(''));
}

// Older PostgreSQL installations do not have users.last_active_at. The optional
// JSON field returns NULL without failing the chat query or inventing presence.
function messageColumns(alias = 'm') {
  return `${alias}.id, ${alias}.conversation_id, ${alias}.sender_id, ${alias}.client_message_id, ${alias}.reply_to_id,
    ${alias}.forward_source_id, ${alias}.recalled_at, ${alias}.text, ${alias}.image_url, ${alias}.read_at, ${alias}.created_at, ${alias}.updated_at`;
}

export function privateChatImage(value: unknown) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > maxChatMessageBody) throw new HttpError(413, 'CHAT_IMAGE_TOO_LARGE', 'Ảnh tin nhắn vượt quá dung lượng cho phép.');
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new HttpError(415, 'UNSUPPORTED_CHAT_IMAGE', 'Ảnh tin nhắn phải là JPG, PNG hoặc WebP.');
  let bytes: Uint8Array;
  try {
    const decoded = atob(match[2]);
    if (decoded.length <= 0 || decoded.length > maxChatImageBytes) throw new HttpError(413, 'CHAT_IMAGE_TOO_LARGE', 'Ảnh tin nhắn vượt quá dung lượng cho phép.');
    bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'INVALID_CHAT_IMAGE', 'Dữ liệu ảnh tin nhắn không hợp lệ.');
  }
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const webp = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  if ((match[1] === 'jpeg' && !jpeg) || (match[1] === 'png' && !png) || (match[1] === 'webp' && !webp)) {
    throw new HttpError(415, 'UNSUPPORTED_CHAT_IMAGE', 'Nội dung ảnh không khớp định dạng đã khai báo.');
  }
  return value;
}

async function conversation(db: PostgresDatabase, id: number, userId: number, limit = 100, before: number | null = null) {
  const result = await db.query(`SELECT c.id, c.item_id, c.participant_a, c.participant_b, c.blocked_by_a, c.blocked_by_b,
    c.archived_by_a, c.archived_by_b, c.pinned_by_a, c.pinned_by_b, c.manual_unread_by_a, c.manual_unread_by_b,
    c.last_message_at, c.created_at, c.updated_at, i.title AS item_title, i.status AS item_status, i.type AS item_type,
    i.created_at AS item_created_at, i.is_hidden AS item_hidden, (i.deleted_at IS NOT NULL) AS item_deleted,
    (SELECT im.image_url FROM item_images im WHERE im.item_id = i.id ORDER BY im.is_primary DESC, im.sort_order, im.id LIMIT 1) AS item_image,
    CASE WHEN i.deleted_at IS NOT NULL THEN 'DELETED' WHEN i.is_hidden THEN 'HIDDEN'
      WHEN i.status = 'RETURNED' THEN 'RETURNED' WHEN i.status = 'CLOSED' THEN 'CLOSED' ELSE 'AVAILABLE' END AS item_availability,
    json_build_object('id', CASE WHEN c.participant_a = $2 THEN c.participant_b ELSE c.participant_a END,
      'name', CASE WHEN u.deleted_at IS NULL THEN COALESCE(u.name, 'Người dùng DNTU') ELSE 'Tài khoản không còn khả dụng' END,
      'avatar', CASE WHEN u.deleted_at IS NULL THEN COALESCE(NULLIF(u.avatar_url, ''), u.avatar) ELSE NULL END,
      'role', u.role, 'status', u.status, 'last_active_at', to_jsonb(u)->>'last_active_at',
      'available', (u.id IS NOT NULL AND u.deleted_at IS NULL AND u.status = 'ACTIVE')) AS recipient,
    (c.blocked_by_a OR c.blocked_by_b) AS blocked,
    CASE WHEN c.participant_a = $2 THEN c.blocked_by_a ELSE c.blocked_by_b END AS blocked_by_me,
    (i.deleted_at IS NOT NULL OR i.is_hidden OR i.status IN ('RETURNED', 'CLOSED') OR u.id IS NULL OR u.deleted_at IS NOT NULL OR u.status <> 'ACTIVE') AS read_only,
    (SELECT COUNT(*)::int FROM chat_messages m WHERE m.conversation_id=c.id AND m.sender_id<>$2 AND m.read_at IS NULL) AS unread_count
    FROM chat_conversations c JOIN items i ON i.id = c.item_id
    LEFT JOIN users u ON u.id = CASE WHEN c.participant_a = $2 THEN c.participant_b ELSE c.participant_a END
    WHERE c.id = $1 AND (c.participant_a = $2 OR c.participant_b = $2)
      AND CASE WHEN c.participant_a = $2 THEN c.deleted_by_a_at IS NULL ELSE c.deleted_by_b_at IS NULL END`, [id, userId]);
  const row = result.rows[0] as Record<string, any> | undefined;
  if (!row) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'Cuộc trò chuyện không tồn tại.');
  const values: unknown[] = [id, limit];
  const cursorClause = before === null ? '' : ' AND id < $3';
  if (before !== null) values.push(before);
  const messages = await db.query(`SELECT ${messageColumns()} FROM chat_messages m WHERE m.conversation_id = $1${cursorClause} ORDER BY m.id DESC LIMIT $2`, values);
  return { ...row, messages: messages.rows.reverse(), next_before: messages.rows.length === limit ? messages.rows[0]?.id ?? null : null };
}

async function assertParticipant(db: PostgresDatabase, id: number, userId: number) {
  const result = await db.query<{ id: number; participant_a: number; participant_b: number; blocked_by_a: boolean; blocked_by_b: boolean }>(`SELECT id, participant_a, participant_b, blocked_by_a, blocked_by_b FROM chat_conversations
    WHERE id = $1 AND (participant_a = $2 OR participant_b = $2)
      AND CASE WHEN participant_a = $2 THEN deleted_by_a_at IS NULL ELSE deleted_by_b_at IS NULL END`, [id, userId]);
  if (!result.rows[0]) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'Cuộc trò chuyện không tồn tại.');
  return result.rows[0];
}

export async function handlePostgresChats(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== base && !path.startsWith(`${base}/`)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (path === base && request.method === 'GET') {
      const url = new URL(request.url);
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50), 1), 100);
      const page = Math.max(Number(url.searchParams.get('page') ?? 1), 1);
      const archived = url.searchParams.get('archived') === 'true';
      const offset = (page - 1) * limit;
      const rows = await db.query(`SELECT c.id, c.item_id, c.participant_a, c.participant_b, c.blocked_by_a, c.blocked_by_b,
        CASE WHEN c.participant_a = $1 THEN c.archived_by_a ELSE c.archived_by_b END AS archived,
        CASE WHEN c.participant_a = $1 THEN c.pinned_by_a ELSE c.pinned_by_b END AS pinned,
        CASE WHEN c.participant_a = $1 THEN c.manual_unread_by_a ELSE c.manual_unread_by_b END AS manual_unread,
        c.last_message_at, c.created_at, c.updated_at, i.title AS item_title, i.status AS item_status, i.type AS item_type,
        i.created_at AS item_created_at, i.is_hidden AS item_hidden, (i.deleted_at IS NOT NULL) AS item_deleted,
        (SELECT im.image_url FROM item_images im WHERE im.item_id = i.id ORDER BY im.is_primary DESC, im.sort_order, im.id LIMIT 1) AS item_image,
        CASE WHEN i.deleted_at IS NOT NULL THEN 'DELETED' WHEN i.is_hidden THEN 'HIDDEN'
          WHEN i.status = 'RETURNED' THEN 'RETURNED' WHEN i.status = 'CLOSED' THEN 'CLOSED' ELSE 'AVAILABLE' END AS item_availability,
        json_build_object('id', CASE WHEN c.participant_a = $1 THEN c.participant_b ELSE c.participant_a END,
          'name', CASE WHEN u.deleted_at IS NULL THEN COALESCE(u.name, 'Người dùng DNTU') ELSE 'Tài khoản không còn khả dụng' END,
          'avatar', CASE WHEN u.deleted_at IS NULL THEN COALESCE(NULLIF(u.avatar_url, ''), u.avatar) ELSE NULL END,
          'role', u.role, 'status', u.status, 'last_active_at', to_jsonb(u)->>'last_active_at',
          'available', (u.id IS NOT NULL AND u.deleted_at IS NULL AND u.status = 'ACTIVE')) AS recipient,
        (c.blocked_by_a OR c.blocked_by_b) AS blocked,
        CASE WHEN c.participant_a = $1 THEN c.blocked_by_a ELSE c.blocked_by_b END AS blocked_by_me,
        (i.deleted_at IS NOT NULL OR i.is_hidden OR i.status IN ('RETURNED', 'CLOSED') OR u.id IS NULL OR u.deleted_at IS NOT NULL OR u.status <> 'ACTIVE') AS read_only,
        (SELECT COUNT(*)::int FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender_id <> $1 AND m.read_at IS NULL) AS unread_count,
        (SELECT row_to_json(last_message) FROM (SELECT ${messageColumns('lm')} FROM chat_messages lm WHERE lm.conversation_id = c.id ORDER BY lm.id DESC LIMIT 1) last_message) AS last_message
        FROM chat_conversations c JOIN items i ON i.id = c.item_id
        LEFT JOIN users u ON u.id = CASE WHEN c.participant_a = $1 THEN c.participant_b ELSE c.participant_a END
        WHERE (c.participant_a = $1 OR c.participant_b = $1)
          AND (CASE WHEN c.participant_a = $1 THEN c.deleted_by_a_at IS NULL ELSE c.deleted_by_b_at IS NULL END)
          AND (CASE WHEN c.participant_a = $1 THEN c.archived_by_a ELSE c.archived_by_b END) = $4
        ORDER BY (CASE WHEN c.participant_a = $1 THEN c.pinned_by_a ELSE c.pinned_by_b END) DESC, c.last_message_at DESC NULLS LAST, c.updated_at DESC
        LIMIT $2 OFFSET $3`, [current.account.id, limit, offset, archived]);
      return success(rows.rows);
    }
    if (path === base && request.method === 'POST') {
      const body = await jsonObject(request);
      const itemId = identifier(String(body.item_id));
      const recipientId = identifier(String(body.recipient_id));
      if (recipientId === current.account.id) throw new HttpError(400, 'INVALID_REQUEST', 'Không thể tự tạo cuộc trò chuyện.');
      const item = await db.query<{ user_id: number; is_hidden: boolean }>('SELECT user_id, is_hidden FROM items WHERE id = $1 AND deleted_at IS NULL', [itemId]);
      if (!item.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
      if (item.rows[0].user_id !== current.account.id && item.rows[0].user_id !== recipientId) throw new HttpError(403, 'CHAT_FORBIDDEN', 'Bạn không có quyền mở cuộc trò chuyện này.');
      if (item.rows[0].is_hidden && item.rows[0].user_id !== current.account.id) throw new HttpError(403, 'CHAT_FORBIDDEN', 'Bài đăng không cho phép mở cuộc trò chuyện mới.');
      const recipient = await db.query('SELECT id FROM users WHERE id = $1 AND status = \'ACTIVE\' AND deleted_at IS NULL', [recipientId]);
      if (!recipient.rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Người nhận không tồn tại.');
      const a = Math.min(current.account.id, recipientId); const b = Math.max(current.account.id, recipientId);
      const result = await db.query<{ id: number }>(`INSERT INTO chat_conversations (item_id, participant_a, participant_b, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())
        ON CONFLICT (item_id, participant_a, participant_b) DO UPDATE SET
          deleted_by_a_at = CASE WHEN chat_conversations.participant_a = $4 THEN NULL ELSE chat_conversations.deleted_by_a_at END,
          deleted_by_b_at = CASE WHEN chat_conversations.participant_b = $4 THEN NULL ELSE chat_conversations.deleted_by_b_at END
        RETURNING id`, [itemId, a, b, current.account.id]);
      return success(await conversation(db, result.rows[0].id, current.account.id));
    }
    const detail = new RegExp(`^${base}/(\\d+)$`).exec(path);
    if (detail) {
      const id = identifier(detail[1]);
      if (request.method === 'GET') {
        const url = new URL(request.url);
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 100), 1), 100);
        const beforeRaw = url.searchParams.get('before');
        const before = beforeRaw ? identifier(beforeRaw) : null;
        return success(await conversation(db, id, current.account.id, limit, before));
      }
      if (request.method === 'DELETE') {
        const row = await assertParticipant(db, id, current.account.id);
        const column = row.participant_a === current.account.id ? 'deleted_by_a_at' : 'deleted_by_b_at';
        await db.query(`UPDATE chat_conversations SET ${column} = NOW(), updated_at = NOW() WHERE id = $1`, [id]);
        return success(null);
      }
    }
    const read = new RegExp(`^${base}/(\\d+)/(read|pin|unread|block|archive)$`).exec(path);
    if (read && request.method === 'PUT') {
      const id = identifier(read[1]); const row = await assertParticipant(db, id, current.account.id); const body = await jsonObject(request);
      if (read[2] === 'read') {
        const updated = await db.transaction(async tx => {
          const messages = await tx.query('UPDATE chat_messages SET read_at = NOW() WHERE conversation_id = $1 AND sender_id <> $2 AND read_at IS NULL', [id, current.account.id]);
          await tx.query(`UPDATE notifications n SET is_read = TRUE, updated_at = NOW()
            WHERE n.user_id = $2 AND n.is_read = FALSE AND UPPER(TRIM(COALESCE(n.type, ''))) = 'CHAT_MESSAGE'
              AND ((n.type <> LOWER(n.type) AND n.related_id = $1)
                OR (n.type = LOWER(n.type)
                  AND n.related_id = (SELECT item_id FROM chat_conversations WHERE id = $1)
                  AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.conversation_id = $1 AND m.sender_id <> $2
                    AND m.created_at BETWEEN n.created_at - INTERVAL '10 minutes' AND n.created_at + INTERVAL '10 minutes')))`, [id, current.account.id]);
          return messages.rowCount ?? 0;
        });
        return success({ updated });
      }
      const value = (body[read[2]] ?? (read[2] === 'block' ? body.blocked : undefined)) === true;
      const suffix = row.participant_a === current.account.id ? '_by_a' : '_by_b';
      const columnPrefix = ({ block: 'blocked', pin: 'pinned', unread: 'manual_unread', archive: 'archived' } as Record<string, string>)[read[2]];
      const column = `${columnPrefix}${suffix}`;
      await db.query(`UPDATE chat_conversations SET ${column} = $1, updated_at = NOW() WHERE id = $2`, [value, id]);
      return success(null);
    }
    const recall = new RegExp(`^${base}/(\\d+)/messages/(\\d+)/recall$`).exec(path);
    if (recall && request.method === 'POST') {
      const conversationId = identifier(recall[1]); const messageId = identifier(recall[2]);
      await assertParticipant(db, conversationId, current.account.id);
      const result = await db.query('UPDATE chat_messages SET recalled_at = NOW(), text = NULL, image_url = NULL, updated_at = NOW() WHERE id = $1 AND conversation_id = $2 AND sender_id = $3 AND recalled_at IS NULL RETURNING id', [messageId, conversationId, current.account.id]);
      if (!result.rows[0]) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'Tin nhắn không tồn tại hoặc không thuộc về bạn.');
      return success(null);
    }
    const forward = new RegExp(`^${base}/(\\d+)/(forward|report)$`).exec(path);
    if (forward && request.method === 'POST') {
      const conversationId = identifier(forward[1]); await assertParticipant(db, conversationId, current.account.id); const body = await jsonObject(request);
      if (forward[2] === 'report') { const reason = field(body.reason, 500, true); const result = await db.query('INSERT INTO chat_reports (conversation_id, reporter_id, reason) VALUES ($1, $2, $3) RETURNING id, conversation_id, reporter_id, reason, created_at', [conversationId, current.account.id, reason]); return success(result.rows[0], 201); }
      body.forward_source_id = body.forward_source_id ?? body.message_id;
      return success(await sendMessage(db, conversationId, current.account.id, body), 201);
    }
    const messages = new RegExp(`^${base}/(\\d+)/messages$`).exec(path);
    if (messages && request.method === 'POST') {
      const conversationId = identifier(messages[1]); await assertParticipant(db, conversationId, current.account.id); const body = await jsonObject(request, maxChatMessageBody); return success(await sendMessage(db, conversationId, current.account.id, body), 201);
    }
    return undefined;
  } catch (error) { if (error instanceof HttpError) return failure(error); throw error; }
}

async function sendMessage(db: PostgresDatabase, conversationId: number, senderId: number, body: Record<string, unknown>) {
  const rawText = body.text ?? '';
  if (typeof rawText !== 'string' || [...rawText].length > 5000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(rawText)) throw new HttpError(400, 'INVALID_REQUEST', 'Nội dung tin nhắn không hợp lệ.');
  const text = rawText.trim(); const image = privateChatImage(body.image_url); const clientId = field(body.client_message_id, 128);
  const replyTo = body.reply_to_id === undefined || body.reply_to_id === null || body.reply_to_id === '' ? null : identifier(String(body.reply_to_id));
  const source = body.forward_source_id === undefined || body.forward_source_id === null || body.forward_source_id === '' ? null : identifier(String(body.forward_source_id));
  if (!text && !image && !source) throw new HttpError(400, 'INVALID_REQUEST', 'Tin nhắn phải có nội dung hoặc ảnh.');
  const digest = await messageDigest(body);
  return db.transaction(async tx => {
    const c = await tx.query<{ participant_a: number; participant_b: number; blocked_by_a: boolean; blocked_by_b: boolean; item_status: string | null; item_hidden: boolean | null; item_deleted_at: string | null; recipient_status: string | null; recipient_deleted_at: string | null }>(`SELECT c.participant_a, c.participant_b, c.blocked_by_a, c.blocked_by_b,
      i.status AS item_status, i.is_hidden AS item_hidden, i.deleted_at AS item_deleted_at,
      recipient.status AS recipient_status, recipient.deleted_at AS recipient_deleted_at
      FROM chat_conversations c
      LEFT JOIN items i ON i.id = c.item_id
      LEFT JOIN users recipient ON recipient.id = CASE WHEN c.participant_a = $2 THEN c.participant_b ELSE c.participant_a END
      WHERE c.id = $1 FOR UPDATE OF c`, [conversationId, senderId]);
    const row = c.rows[0]; if (!row || (row.participant_a !== senderId && row.participant_b !== senderId)) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'Cuộc trò chuyện không tồn tại.');
    if (row.blocked_by_a || row.blocked_by_b) throw new HttpError(409, 'CONVERSATION_BLOCKED', 'Cuộc trò chuyện đã bị chặn.');
    if (row.item_status === 'RETURNED' || row.item_status === 'CLOSED' || row.item_status === null || row.item_hidden || row.item_deleted_at) throw new HttpError(409, 'CHAT_READ_ONLY', 'Bài đăng không còn khả dụng, cuộc trò chuyện chỉ có thể xem.');
    if (row.recipient_status !== 'ACTIVE' || row.recipient_deleted_at) throw new HttpError(409, 'CHAT_READ_ONLY', 'Tài khoản người nhận không còn khả dụng, cuộc trò chuyện chỉ có thể xem.');
    if (clientId) { const previous = await tx.query<{ request_digest: string; id: number }>('SELECT request_digest, id FROM chat_messages WHERE conversation_id = $1 AND sender_id = $2 AND client_message_id = $3', [conversationId, senderId, clientId]); if (previous.rows[0]) { if (previous.rows[0].request_digest && previous.rows[0].request_digest !== digest) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Mã tin nhắn đã được dùng cho nội dung khác.'); return tx.query(`SELECT ${messageColumns()} FROM chat_messages m WHERE m.id = $1`, [previous.rows[0].id]).then(result => result.rows[0]); } }
    if (replyTo) {
      const reply = await tx.query('SELECT id FROM chat_messages WHERE id = $1 AND conversation_id = $2 AND recalled_at IS NULL', [replyTo, conversationId]);
      if (!reply.rows[0]) throw new HttpError(400, 'INVALID_REQUEST', 'Tin nhắn trả lời không thuộc cuộc trò chuyện này.');
    }
    let messageText = text;
    let messageImage = image;
    if (source) {
      const sourceRow = await tx.query<{ text: string | null; image_url: string | null }>('SELECT text, image_url FROM chat_messages WHERE id = $1 AND recalled_at IS NULL AND (conversation_id = $2 OR EXISTS (SELECT 1 FROM chat_conversations sc WHERE sc.id = chat_messages.conversation_id AND (sc.participant_a = $3 OR sc.participant_b = $3)))', [source, conversationId, senderId]);
      if (!sourceRow.rows[0]) throw new HttpError(404, 'MESSAGE_NOT_FOUND', 'Tin nhắn nguồn không tồn tại.');
      if (!messageText && !messageImage) {
        messageText = sourceRow.rows[0].text ?? '';
        messageImage = sourceRow.rows[0].image_url ?? '';
      }
    }
    if (!messageText && !messageImage) throw new HttpError(400, 'INVALID_REQUEST', 'Tin nhắn phải có nội dung hoặc ảnh.');
    const result = await tx.query(`INSERT INTO chat_messages AS m (conversation_id, sender_id, client_message_id, request_digest, reply_to_id, forward_source_id, text, image_url, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW()) RETURNING ${messageColumns()}`, [conversationId, senderId, clientId || null, digest, replyTo, source, messageText || null, messageImage || null]);
    await tx.query('UPDATE chat_conversations SET last_message_at = NOW(), updated_at = NOW() WHERE id = $1', [conversationId]);
    await tx.query(`INSERT INTO notifications (user_id, title, message, type, related_id)
      SELECT CASE WHEN participant_a = $2 THEN participant_b ELSE participant_a END, 'Tin nhắn mới', 'Bạn có tin nhắn mới trong cuộc trò chuyện.', 'CHAT_MESSAGE', $1
      FROM chat_conversations WHERE id = $1`, [conversationId, senderId]);
    return result.rows[0];
  });
}
