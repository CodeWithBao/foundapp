import { HttpError } from '../http.ts';
import { ChatsRepository, type ConversationRow, type MessageRow } from '../repositories/chats.ts';

// Keep a single chat_messages row below D1's 2 MB limit, including its other columns.
const maxImageBytes = 1_900_000;
export const maxChatMessageBody = maxImageBytes + 32_768;
const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const invalid = () => new HttpError(400, 'INVALID_CHAT', 'Cuộc trò chuyện không hợp lệ.');
const forbidden = () => new HttpError(403, 'CHAT_FORBIDDEN', 'Bạn không có quyền truy cập cuộc trò chuyện này.');
const notFound = () => new HttpError(404, 'NOT_FOUND', 'Không tìm thấy dữ liệu cuộc trò chuyện.');

function bodyId(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw invalid();
  return value;
}

function string(value: unknown) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.includes('\0')) throw invalid();
  return value.trim();
}

function clientKey(value: unknown) {
  const key = string(value);
  if (bytes(key) > 128) throw invalid();
  return key || null;
}

function safeImage(value: string) {
  if (/^data:/i.test(value)) return /^data:image\/(?:jpeg|png|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i.test(value);
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try {
    const parsed = new URL(value, 'https://local.invalid/');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function messageView(row: MessageRow) {
  return {
    id: row.id, conversation_id: row.conversation_id, sender_id: row.sender_id,
    client_message_id: row.client_message_id, reply_to_id: row.reply_to_id,
    forwarded: row.forward_source_id !== null, recalled_at: row.recalled_at,
    sender_name: row.sender_name ?? '', sender_avatar: row.sender_avatar,
    text: row.recalled_at ? '' : row.text ?? '',
    image: !row.recalled_at && row.image_url && safeImage(row.image_url) ? row.image_url : '',
    read: row.read_at !== null, created_at: row.created_at,
  };
}

function conversationView(row: ConversationRow, unreadCount: number, last?: MessageRow) {
  return {
    id: row.id, item_id: row.item_id, item_title: row.item_title ?? '', item_image: row.item_image ?? '',
    item_type: row.item_type ?? '', item_status: row.item_status ?? '', item_location: row.item_location ?? '',
    recipient: { id: row.recipient_id ?? 0, name: row.recipient_name ?? '', avatar: row.recipient_avatar, role: row.recipient_role ?? '' },
    blocked: !!row.blocked, blocked_by_me: !!row.blocked_by_me, archived: !!row.archived,
    pinned: !!row.pinned, manual_unread: !!row.manual_unread, unread_count: unreadCount,
    last_message_at: row.last_message_at ?? row.created_at, created_at: row.created_at, updated_at: row.updated_at,
    ...(last ? { last_message: messageView(last) } : {}),
  };
}

function assertCanSend(conversation: ConversationRow) {
  if (conversation.blocked) throw new HttpError(409, 'CHAT_BLOCKED', 'Cuộc trò chuyện đang bị chặn.');
  if (conversation.item_title === null || conversation.item_status === 'RETURNED' || conversation.item_status === 'CLOSED') {
    throw new HttpError(409, 'CHAT_READ_ONLY', 'Vật phẩm đã được bàn giao hoặc đóng, cuộc trò chuyện chỉ có thể xem.');
  }
}

export class ChatsService {
  private readonly repo: ChatsRepository;

  constructor(db: D1Database) {
    this.repo = new ChatsRepository(db);
  }

  private async authorize(id: number, actorId: number) {
    const conversation = await this.repo.conversation(id, actorId);
    if (conversation) return conversation;
    if (await this.repo.conversationExists(id)) throw forbidden();
    throw notFound();
  }

  async inbox(actorId: number) {
    return (await this.repo.inbox(actorId)).map(row => conversationView(row, row.unread_count,
      { ...row, id: row.message_id, created_at: row.message_created_at }));
  }

  async detail(id: number, actorId: number) {
    const conversation = await this.authorize(id, actorId);
    const rows = await this.repo.history(id, actorId);
    const unreadCount = rows.filter(row => row.sender_id !== actorId && row.read_at === null).length;
    return {
      ...conversationView(conversation, unreadCount, rows.at(-1)),
      ...(rows.length ? { messages: rows.map(messageView) } : {}),
    };
  }

  async create(actorId: number, body: Record<string, unknown>) {
    const itemId = bodyId(body.item_id);
    const recipientId = bodyId(body.recipient_id);
    if (actorId === recipientId) throw invalid();
    const a = Math.min(actorId, recipientId);
    const b = Math.max(actorId, recipientId);
    const item = await this.repo.item(itemId);
    if (!item) throw notFound();
    if (item.user_id !== actorId && item.user_id !== recipientId) throw forbidden();
    if (!await this.repo.userExists(recipientId)) throw notFound();
    const existing = await this.repo.existingConversation(itemId, a, b);
    if (existing) return this.detail(existing.id, actorId);
    // Hidden items cannot be discovered by opening a new chat; existing participants keep their history.
    if (item.is_hidden && item.user_id !== actorId) throw forbidden();
    const created = await this.repo.createConversation(itemId, a, b, actorId, recipientId)
      ?? await this.repo.existingConversation(itemId, a, b);
    if (!created) throw new HttpError(409, 'CHAT_CHANGED', 'Vật phẩm hoặc người nhận đã thay đổi.');
    return this.detail(created.id, actorId);
  }

  private async retry(id: number, actorId: number, key: string | null) {
    if (key === null) return;
    const row = await this.repo.clientMessage(id, actorId, key);
    // A retired key remains reserved but cannot be used to fetch the deleted message.
    if (row && !row.visible) throw notFound();
    if (row) return messageView(row);
  }

  async send(id: number, actorId: number, body: Record<string, unknown>) {
    const conversation = await this.authorize(id, actorId);
    const key = clientKey(body.client_message_id);
    const retry = await this.retry(id, actorId, key);
    if (retry) return retry;
    const replyId = body.reply_to_id == null ? null : bodyId(body.reply_to_id);
    const reference = replyId === null ? null : { conversationId: id, messageId: replyId, kind: 'reply' as const };
    if (reference && !await this.repo.reference(id, actorId, reference.messageId)) throw invalid();
    return this.publish(conversation, actorId, key, string(body.text), string(body.image_url), reference);
  }

  async forward(id: number, actorId: number, body: Record<string, unknown>) {
    const conversation = await this.authorize(id, actorId);
    const sourceId = bodyId(body.source_conversation_id);
    const messageId = bodyId(body.message_id);
    await this.authorize(sourceId, actorId);
    const key = clientKey(body.client_message_id);
    const retry = await this.retry(id, actorId, key);
    if (retry) return retry;
    const source = await this.repo.reference(sourceId, actorId, messageId);
    if (!source) throw invalid();
    return this.publish(conversation, actorId, key, string(source.text), string(source.image_url),
      { conversationId: sourceId, messageId, kind: 'forward' });
  }

  private async publish(conversation: ConversationRow, actorId: number, key: string | null, text: string, image: string,
    reference: { conversationId: number; messageId: number; kind: 'reply' | 'forward' } | null) {
    if ((!text && !image) || [...text].length > 2000) throw invalid();
    if (bytes(image) > maxImageBytes) throw new HttpError(413, 'CHAT_IMAGE_TOO_LARGE', 'Ảnh đính kèm vượt quá giới hạn cho phép.');
    if (image && !safeImage(image)) throw invalid();
    const id = conversation.id;
    assertCanSend(conversation);
    const inserted = await this.repo.insertMessage({ conversationId: id, senderId: actorId, clientId: key, text, image, reference });
    if (inserted !== undefined) {
      const row = await this.repo.sentMessage(id, actorId, inserted);
      if (!row) throw notFound();
      return messageView(row);
    }
    const retry = await this.retry(id, actorId, key);
    if (retry) return retry;
    // The write rechecks all guards; surface known races rather than claiming success.
    if (reference && !await this.repo.reference(reference.conversationId, actorId, reference.messageId)) throw invalid();
    assertCanSend(await this.authorize(id, actorId));
    throw new HttpError(409, 'CHAT_CHANGED', 'Cuộc trò chuyện đã thay đổi. Vui lòng thử lại.');
  }

  async markRead(id: number, actorId: number) {
    await this.authorize(id, actorId);
    await this.repo.markRead(id, actorId);
  }

  async flag(id: number, actorId: number, flag: 'pin' | 'unread' | 'block' | 'archive', body: Record<string, unknown>) {
    const input = { pin: 'pinned', unread: 'unread', block: 'blocked', archive: 'archived' } as const;
    const value = body[input[flag]] ?? (flag === 'block' || flag === 'archive' ? false : undefined);
    if (typeof value !== 'boolean') throw invalid();
    if (flag === 'unread' && !value) return this.markRead(id, actorId);
    await this.authorize(id, actorId);
    await this.repo.setFlag(id, actorId, flag === 'unread' ? 'manual_unread' : input[flag], value);
  }

  async delete(id: number, actorId: number) {
    await this.authorize(id, actorId);
    await this.repo.deleteHistory(id, actorId);
  }

  async recall(id: number, actorId: number, messageId: number) {
    await this.authorize(id, actorId);
    const message = await this.repo.messageIdentity(messageId);
    if (!message) throw notFound();
    if (message.conversation_id !== id || message.sender_id !== actorId) throw forbidden();
    await this.repo.recall(id, messageId, actorId);
  }

  async report(id: number, actorId: number, body: Record<string, unknown>) {
    await this.authorize(id, actorId);
    const reason = string(body.reason);
    if (!reason || [...reason].length > 2000) throw invalid();
    const report = await this.repo.report(id, actorId, reason);
    if (!report) throw forbidden();
    return report;
  }
}
