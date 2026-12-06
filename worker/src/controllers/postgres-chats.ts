import { HttpError, failure, field, identifier, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv, type PostgresIdentity } from '../services/postgres-auth.ts';

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv): Promise<PostgresIdentity> {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}
function id(path: string) { return identifier(path.split('/').pop()!); }
function participantClause(userId: number) { return '(participant_a = $1 OR participant_b = $1)'; }

export async function handlePostgresChats(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/chats' && !/^\/api\/v1\/chats\/\d+(\/messages)?$/.test(path) && !/^\/api\/v1\/chats\/\d+\/(read|block)$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (request.method === 'GET' && path === '/api/v1/chats') {
      const url = new URL(request.url);
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 20), 1), 50);
      const page = Math.max(Number(url.searchParams.get('page') ?? 1), 1);
      const offset = (page - 1) * limit;
      const result = await db.query(`SELECT c.id, c.item_id, c.participant_a, c.participant_b, c.blocked_by_a, c.blocked_by_b, c.last_message_at, c.created_at, c.updated_at,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id AND m.sender_id <> $1 AND m.read_at IS NULL) AS unread_count
        FROM chat_conversations c WHERE ${participantClause(current.account.id)} ORDER BY c.last_message_at DESC NULLS LAST, c.updated_at DESC LIMIT $2 OFFSET $3`, [current.account.id, limit, offset]);
      return success({ conversations: result.rows, page, limit });
    }
    const conversationId = path === '/api/v1/chats' ? null : id(path.replace(/\/messages$|\/(read|block)$/, ''));
    if (conversationId === null) {
      if (request.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
      const body = await jsonObject(request);
      const itemId = identifier(String(body.item_id));
      const recipientId = identifier(String(body.recipient_id));
      if (recipientId === current.account.id) throw new HttpError(400, 'INVALID_REQUEST', 'Không thể tự tạo cuộc trò chuyện.');
      const item = await db.query<{ user_id: number }>('SELECT user_id FROM items WHERE id = $1 AND deleted_at IS NULL', [itemId]);
      if (!item.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
      const a = Math.min(current.account.id, recipientId);
      const b = Math.max(current.account.id, recipientId);
      const result = await db.query(`INSERT INTO chat_conversations (item_id, participant_a, participant_b, created_at, updated_at, last_message_at) VALUES ($1, $2, $3, NOW(), NOW(), NULL) ON CONFLICT (item_id, participant_a, participant_b) DO UPDATE SET updated_at = chat_conversations.updated_at RETURNING id, item_id, participant_a, participant_b, blocked_by_a, blocked_by_b, last_message_at, created_at, updated_at`, [itemId, a, b]);
      return success(result.rows[0]);
    }
    const conversation = await db.query<{ id: number; participant_a: number; participant_b: number; blocked_by_a: boolean; blocked_by_b: boolean }>('SELECT id, participant_a, participant_b, blocked_by_a, blocked_by_b FROM chat_conversations WHERE id = $1', [conversationId]);
    const row = conversation.rows[0];
    if (!row || (row.participant_a !== current.account.id && row.participant_b !== current.account.id)) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'Cuộc trò chuyện không tồn tại.');
    if (request.method === 'GET' && path.endsWith(`/chats/${conversationId}`)) {
      const url = new URL(request.url);
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50), 1), 100);
      const before = url.searchParams.get('before');
      const values: unknown[] = [conversationId, limit];
      const cursor = before ? identifier(before) : null;
      const cursorClause = cursor === null ? '' : ' AND id < $3';
      if (cursor !== null) values.push(cursor);
      const messages = await db.query(`SELECT id, conversation_id, sender_id, text, image_url, read_at, created_at, updated_at FROM chat_messages WHERE conversation_id = $1${cursorClause} ORDER BY id DESC LIMIT $2`, values);
      return success({ ...row, messages: messages.rows.reverse(), next_before: messages.rows.length === limit ? messages.rows[0]?.id ?? null : null });
    }
    if (request.method === 'POST' && path.endsWith('/messages')) {
      const body = await jsonObject(request);
      const text = field(body.text, 5000);
      const imageUrl = field(body.image_url, 2000);
      if (!text && !imageUrl) throw new HttpError(400, 'INVALID_REQUEST', 'Tin nhắn phải có nội dung hoặc ảnh.');
      const blocked = row.participant_a === current.account.id ? row.blocked_by_a : row.blocked_by_b;
      if (blocked) throw new HttpError(409, 'CONVERSATION_BLOCKED', 'Cuộc trò chuyện đã bị chặn.');
      return success(await db.transaction(async tx => {
        const message = await tx.query(`INSERT INTO chat_messages (conversation_id, sender_id, text, image_url, created_at, updated_at) VALUES ($1, $2, $3, $4, NOW(), NOW()) RETURNING id, conversation_id, sender_id, text, image_url, read_at, created_at, updated_at`, [conversationId, current.account.id, text, imageUrl]);
        await tx.query('UPDATE chat_conversations SET last_message_at = NOW(), updated_at = NOW() WHERE id = $1', [conversationId]);
        return message.rows[0];
      }), 201);
    }
    if (request.method === 'PUT' && path.endsWith('/read')) {
      await db.query('UPDATE chat_messages SET read_at = NOW() WHERE conversation_id = $1 AND sender_id <> $2 AND read_at IS NULL', [conversationId, current.account.id]);
      return success(null);
    }
    if (request.method === 'PUT' && path.endsWith('/block')) {
      const body = await jsonObject(request);
      const blocked = body.blocked === true;
      const column = row.participant_a === current.account.id ? 'blocked_by_a' : 'blocked_by_b';
      await db.query(`UPDATE chat_conversations SET ${column} = $1, updated_at = NOW() WHERE id = $2`, [blocked, conversationId]);
      return success(null);
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
