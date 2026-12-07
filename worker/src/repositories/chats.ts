type Flag = 'blocked' | 'archived' | 'pinned' | 'manual_unread';

export type ConversationRow = {
  id: number; item_id: number; item_title: string | null; item_image: string | null;
  item_type: string | null; item_status: string | null; item_location: string | null;
  recipient_id: number | null; recipient_name: string | null; recipient_avatar: string; recipient_role: string | null;
  blocked: number; blocked_by_me: number; archived: number; pinned: number; manual_unread: number;
  unread_count: number; last_message_at: string | null; created_at: string; updated_at: string;
};

export type MessageRow = {
  id: number; conversation_id: number; sender_id: number; client_message_id: string | null;
  reply_to_id: number | null; forward_source_id: number | null; recalled_at: string | null;
  text: string | null; image_url: string | null; read_at: string | null; created_at: string;
  sender_name: string | null; sender_avatar: string;
};

type NewMessage = {
  conversationId: number; senderId: number; clientId: string | null; text: string; image: string;
  reference: { conversationId: number; messageId: number; kind: 'reply' | 'forward' } | null;
};

const now = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const viewer = 'WITH viewer(id) AS (VALUES (?))';
const participant = '(v.id = c.participant_a OR v.id = c.participant_b)';
const side = (a: string, b: string) => `CASE WHEN v.id = c.participant_a THEN ${a} ELSE ${b} END`;
const cutoff = side('c.deleted_by_a_at', 'c.deleted_by_b_at');
const visible = (message: string) => `((${cutoff}) IS NULL OR julianday(${message}.created_at) > julianday(${cutoff}))`;
const messageContent = `m.conversation_id, m.sender_id, m.client_message_id, m.reply_to_id, m.forward_source_id,
  m.recalled_at, m.text, m.image_url, m.read_at, u.name AS sender_name,
  COALESCE(NULLIF(u.avatar_url, ''), u.avatar, '') AS sender_avatar`;
const messageFields = `m.id, m.created_at, ${messageContent}`;
const senderJoin = 'LEFT JOIN users u ON u.id = m.sender_id AND u.deleted_at IS NULL';
const notificationSnippet = `CASE WHEN COALESCE(m.text, '') = '' THEN '[Hình ảnh]'
  WHEN length(m.text) > 80 THEN substr(m.text, 1, 80) || '…' ELSE m.text END`;
const conversationFrom = `FROM viewer v CROSS JOIN chat_conversations c
  LEFT JOIN items i ON i.id = c.item_id AND i.deleted_at IS NULL
  LEFT JOIN locations l ON l.id = i.location_id
  LEFT JOIN users r ON r.id = ${side('c.participant_b', 'c.participant_a')} AND r.deleted_at IS NULL`;
const conversationFields = `c.id, c.item_id, i.title AS item_title, i.type AS item_type, i.status AS item_status,
  (SELECT im.image_url FROM item_images im WHERE im.item_id = i.id ORDER BY im.id LIMIT 1) AS item_image,
  l.name AS item_location, r.id AS recipient_id, r.name AS recipient_name, r.role AS recipient_role,
  COALESCE(NULLIF(r.avatar_url, ''), r.avatar, '') AS recipient_avatar,
  (COALESCE(c.blocked_by_a, 0) OR COALESCE(c.blocked_by_b, 0)) AS blocked,
  ${side('c.blocked_by_a', 'c.blocked_by_b')} AS blocked_by_me,
  ${side('c.archived_by_a', 'c.archived_by_b')} AS archived,
  ${side('c.pinned_by_a', 'c.pinned_by_b')} AS pinned,
  ${side('c.manual_unread_by_a', 'c.manual_unread_by_b')} AS manual_unread,
  c.last_message_at, c.created_at, c.updated_at`;

export class ChatsRepository {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  item(id: number) {
    return this.db.prepare('SELECT user_id, is_hidden FROM items WHERE id = ? AND deleted_at IS NULL')
      .bind(id).first<{ user_id: number; is_hidden: number | null }>();
  }

  userExists(id: number) {
    return this.db.prepare('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  }

  conversationExists(id: number) {
    return this.db.prepare('SELECT id FROM chat_conversations WHERE id = ?').bind(id).first();
  }

  existingConversation(itemId: number, a: number, b: number) {
    return this.db.prepare('SELECT id FROM chat_conversations WHERE item_id = ? AND participant_a = ? AND participant_b = ?')
      .bind(itemId, a, b).first<{ id: number }>();
  }

  createConversation(itemId: number, a: number, b: number, actorId: number, recipientId: number) {
    return this.db.prepare(`INSERT INTO chat_conversations (item_id, participant_a, participant_b, last_message_at)
      SELECT i.id, ?, ?, ${now} FROM items i JOIN users r ON r.id = ? AND r.deleted_at IS NULL
      WHERE i.id = ? AND i.deleted_at IS NULL AND i.user_id IN (?, ?)
        AND (COALESCE(i.is_hidden, 0) = 0 OR i.user_id = ?)
      ON CONFLICT (item_id, participant_a, participant_b) DO NOTHING RETURNING id`)
      .bind(a, b, recipientId, itemId, a, b, actorId).first<{ id: number }>();
  }

  conversation(id: number, actorId: number) {
    return this.db.prepare(`${viewer} SELECT ${conversationFields}
      ${conversationFrom} WHERE c.id = ? AND ${participant}`).bind(actorId, id).first<ConversationRow>();
  }

  async inbox(actorId: number) {
    const result = await this.db.prepare(`${viewer} SELECT ${conversationFields}, ${messageContent},
      m.id AS message_id, m.created_at AS message_created_at,
      (SELECT COUNT(*) FROM chat_messages unread WHERE unread.conversation_id = c.id AND unread.sender_id <> v.id
        AND unread.read_at IS NULL AND ${visible('unread')}) AS unread_count
      ${conversationFrom} JOIN chat_messages m ON m.id = (
        SELECT latest.id FROM chat_messages latest WHERE latest.conversation_id = c.id AND ${visible('latest')}
        ORDER BY julianday(latest.created_at) DESC, latest.id DESC LIMIT 1
      ) ${senderJoin}
      WHERE ${participant} ORDER BY julianday(c.last_message_at) DESC, julianday(c.updated_at) DESC, c.id DESC`)
      .bind(actorId).all<ConversationRow & MessageRow & {
        message_id: number; message_created_at: string;
      }>();
    return result.results;
  }

  async history(id: number, actorId: number) {
    const result = await this.db.prepare(`${viewer} SELECT ${messageFields}
      FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id CROSS JOIN viewer v ${senderJoin}
      WHERE c.id = ? AND ${participant} AND ${visible('m')}
      ORDER BY julianday(m.created_at), m.id`).bind(actorId, id).all<MessageRow>();
    return result.results;
  }

  clientMessage(id: number, actorId: number, clientId: string) {
    return this.db.prepare(`${viewer} SELECT ${messageFields}, ${visible('m')} AS visible
      FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id CROSS JOIN viewer v ${senderJoin}
      WHERE c.id = ? AND ${participant} AND m.sender_id = v.id AND m.client_message_id = ?`)
      .bind(actorId, id, clientId).first<MessageRow & { visible: number | null }>();
  }

  reference(id: number, actorId: number, messageId: number) {
    return this.db.prepare(`${viewer} SELECT m.text, m.image_url FROM chat_messages m
      JOIN chat_conversations c ON c.id = m.conversation_id CROSS JOIN viewer v
      WHERE c.id = ? AND m.id = ? AND ${participant} AND ${visible('m')} AND m.recalled_at IS NULL`)
      .bind(actorId, id, messageId).first<Pick<MessageRow, 'text' | 'image_url'>>();
  }

  async insertMessage({ conversationId, senderId, clientId, text, image, reference }: NewMessage) {
    // SQLite writes are serialized. Recheck live permissions and reference visibility inside the insert.
    const referenceCheck = reference ? `AND EXISTS (
      SELECT 1 FROM chat_messages source JOIN chat_conversations c ON c.id = source.conversation_id
      WHERE c.id = ? AND source.id = ? AND ${participant} AND ${visible('source')} AND source.recalled_at IS NULL
    )` : '';
    const insert = this.db.prepare(`${viewer}, ready AS (
      SELECT c.id, v.id AS sender_id,
        MAX(COALESCE(julianday(c.deleted_by_a_at), 0), COALESCE(julianday(c.deleted_by_b_at), 0),
          COALESCE(julianday(c.last_message_at), 0)) AS previous
      FROM chat_conversations c CROSS JOIN viewer v JOIN items i ON i.id = c.item_id
      WHERE c.id = ? AND ${participant} AND NOT (COALESCE(c.blocked_by_a, 0) OR COALESCE(c.blocked_by_b, 0))
        AND i.deleted_at IS NULL AND COALESCE(i.status, '') NOT IN ('RETURNED', 'CLOSED') ${referenceCheck}
    ), dated AS (
      SELECT *, CASE WHEN previous >= julianday('now') THEN strftime('%Y-%m-%dT%H:%M:%fZ', previous, '+0.001 seconds')
        ELSE ${now} END AS ts FROM ready
    )
      INSERT INTO chat_messages (conversation_id, sender_id, client_message_id, reply_to_id, forward_source_id,
        text, image_url, created_at, updated_at)
      SELECT id, sender_id, ?, ?, ?, ?, ?, ts, ts FROM dated WHERE 1
      ON CONFLICT (conversation_id, sender_id, client_message_id) DO NOTHING RETURNING id`)
      .bind(senderId, conversationId, ...(reference ? [reference.conversationId, reference.messageId] : []), clientId,
        reference?.kind === 'reply' ? reference.messageId : null,
        reference?.kind === 'forward' ? reference.messageId : null, text, image);

    // changes() is zero on a guarded/no-op insert. UPDATE does not change last_insert_rowid().
    // Chaining the two checks in the D1 batch ties side effects to that insert, not to a retry lookup.
    const touch = this.db.prepare(`UPDATE chat_conversations SET (last_message_at, updated_at) = (
        SELECT created_at, created_at FROM chat_messages WHERE id = last_insert_rowid()
      ) WHERE id = ? AND changes() = 1`).bind(conversationId);
    const notify = this.db.prepare(`INSERT INTO notifications (user_id, title, message, type, related_id, created_at, updated_at)
      SELECT CASE WHEN c.participant_a = m.sender_id THEN c.participant_b ELSE c.participant_a END,
        'Tin nhắn mới từ ' || u.name,
        i.title || ' · ' || ${notificationSnippet},
        'chat_message', i.id, m.created_at, m.created_at
      FROM chat_messages m JOIN users u ON u.id = m.sender_id
      JOIN chat_conversations c ON c.id = m.conversation_id JOIN items i ON i.id = c.item_id
      WHERE changes() = 1 AND m.id = last_insert_rowid() AND c.id = ?`).bind(conversationId);
    const [result] = await this.db.batch<{ id: number }>([insert, touch, notify]);
    return result.results[0]?.id;
  }

  sentMessage(conversationId: number, actorId: number, messageId: number) {
    return this.db.prepare(`${viewer} SELECT ${messageFields} FROM chat_messages m
      JOIN chat_conversations c ON c.id = m.conversation_id CROSS JOIN viewer v ${senderJoin}
      WHERE c.id = ? AND m.id = ? AND m.sender_id = v.id AND ${participant} AND ${visible('m')}`)
      .bind(actorId, conversationId, messageId).first<MessageRow>();
  }

  setFlag(id: number, actorId: number, flag: Flag, value: boolean) {
    return this.db.prepare(`${viewer} UPDATE chat_conversations AS c
      SET ${flag}_by_a = CASE WHEN c.participant_a = v.id THEN ? ELSE ${flag}_by_a END,
        ${flag}_by_b = CASE WHEN c.participant_b = v.id THEN ? ELSE ${flag}_by_b END, updated_at = ${now}
      FROM viewer v WHERE c.id = ? AND ${participant}`).bind(actorId, Number(value), Number(value), id).run();
  }

  markRead(id: number, actorId: number) {
    return this.db.batch([
      this.db.prepare(`${viewer} UPDATE chat_messages AS m SET read_at = ${now}, updated_at = ${now}
        FROM chat_conversations c CROSS JOIN viewer v WHERE m.conversation_id = c.id AND c.id = ?
        AND ${participant} AND m.sender_id <> v.id AND m.read_at IS NULL`).bind(actorId, id),
      this.db.prepare(`${viewer} UPDATE chat_conversations AS c
        SET manual_unread_by_a = CASE WHEN c.participant_a = v.id THEN 0 ELSE manual_unread_by_a END,
          manual_unread_by_b = CASE WHEN c.participant_b = v.id THEN 0 ELSE manual_unread_by_b END, updated_at = ${now}
        FROM viewer v WHERE c.id = ? AND ${participant}`).bind(actorId, id),
    ]);
  }

  deleteHistory(id: number, actorId: number) {
    // Include messages written earlier in the same clock tick (or advanced a millisecond by insertMessage).
    return this.db.prepare(`${viewer}, deletion(ts) AS (
        SELECT MAX(${now}, COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', julianday(last_message_at)), ${now}))
        FROM chat_conversations WHERE id = ?
      ) UPDATE chat_conversations AS c
      SET deleted_by_a_at = CASE WHEN c.participant_a = v.id THEN ts ELSE deleted_by_a_at END,
        deleted_by_b_at = CASE WHEN c.participant_b = v.id THEN ts ELSE deleted_by_b_at END,
        archived_by_a = CASE WHEN c.participant_a = v.id THEN 0 ELSE archived_by_a END,
        archived_by_b = CASE WHEN c.participant_b = v.id THEN 0 ELSE archived_by_b END, updated_at = ${now}
      FROM viewer v CROSS JOIN deletion WHERE c.id = ? AND ${participant}`).bind(actorId, id, id).run();
  }

  messageIdentity(id: number) {
    return this.db.prepare('SELECT conversation_id, sender_id FROM chat_messages WHERE id = ?')
      .bind(id).first<Pick<MessageRow, 'conversation_id' | 'sender_id'>>();
  }

  recall(conversationId: number, messageId: number, actorId: number) {
    const affected = `WITH RECURSIVE affected(id) AS (
      SELECT m.id FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id
      WHERE m.id = ? AND c.id = ? AND m.sender_id = ? AND ? IN (c.participant_a, c.participant_b)
        AND m.recalled_at IS NULL
      UNION SELECT child.id FROM chat_messages child JOIN affected ON child.forward_source_id = affected.id
    )`;
    const scope = [messageId, conversationId, actorId, actorId];
    return this.db.batch([
      // The legacy notifications table has no message FK. Match the send tuple to redact only
      // related notifications instead of overwriting other conversations' notifications for the item.
      this.db.prepare(`${affected} UPDATE notifications AS n SET message = 'Tin nhắn đã được thu hồi', updated_at = ${now}
        WHERE n.type = 'chat_message' AND EXISTS (
          SELECT 1 FROM affected JOIN chat_messages m ON m.id = affected.id
          JOIN chat_conversations c ON c.id = m.conversation_id
          WHERE n.related_id = c.item_id AND n.created_at = m.created_at
            AND substr(n.message, -length(' · ' || (${notificationSnippet}))) = ' · ' || (${notificationSnippet})
            AND n.user_id = CASE WHEN m.sender_id = c.participant_a THEN c.participant_b ELSE c.participant_a END
        )`).bind(...scope),
      this.db.prepare(`${affected} UPDATE chat_messages SET text = '', image_url = '', recalled_at = ${now}, updated_at = ${now}
        WHERE id IN (SELECT id FROM affected) AND recalled_at IS NULL`).bind(...scope),
    ]);
  }

  report(id: number, actorId: number, reason: string) {
    return this.db.prepare(`INSERT INTO chat_reports (conversation_id, reporter_id, reason)
      SELECT id, ?, ? FROM chat_conversations WHERE id = ? AND ? IN (participant_a, participant_b)
      RETURNING id, conversation_id, reporter_id, reason, created_at`).bind(actorId, reason, id, actorId).first();
  }
}
