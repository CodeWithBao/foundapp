import { HttpError, identifier, jsonObject, success as jsonSuccess } from '../http.ts';
import { chatBefore, defaultChatPageSize, firestoreChats, maxChatImageBytes, maxChatPageSize, safeChatImage } from '../repositories/firestore-chats.ts';
import type { Firestore } from '../repositories/firestore-claim-views.ts';
import type { Identity } from '../security/firebase.ts';

const base = '/api/v1/chats';
const invalid = () => new HttpError(400, 'INVALID_CHAT', 'Cuộc trò chuyện không hợp lệ.');
const bytes = (value: string) => new TextEncoder().encode(value).length;
function string(value: unknown) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.includes('\0')) throw invalid();
  return value.trim();
}
function id(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid();
  return value;
}
function clientKey(value: unknown) {
  const key = string(value);
  if (bytes(key) > 128) throw invalid();
  return key || null;
}
function success(data: unknown, status: number, message: string) {
  const response = jsonSuccess(data, status, message);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}
export async function handleFirestoreChats(request: Request, path: string, db: Firestore,
  identify: () => Promise<Identity>): Promise<Response | undefined> {
  const route = /^\/api\/v1\/chats\/([^/]+)(?:\/(read|pin|unread|block|archive|messages|forward|report|messages\/([^/]+)\/recall))?$/.exec(path);
  const { method } = request;
  if (path !== base && !route) return undefined;
  if (route && !((!route[2] && ['GET', 'DELETE'].includes(method)) ||
      (method === 'PUT' && ['read', 'pin', 'unread', 'block', 'archive'].includes(route[2] ?? '')) ||
      (method === 'POST' && ['messages', 'forward', 'report'].includes(route[2] ?? '') || method === 'POST' && !!route[3]))) return undefined;
  if (path === base && (method === 'GET' || method === 'POST')) {
    const repo = firestoreChats(db, await identify());
    if (method === 'GET') return success(await repo.inbox(), 200, 'Conversations retrieved');
    const body = await jsonObject(request);
    return success(await repo.create(id(body.item_id), id(body.recipient_id)), 200, 'Conversation ready');
  }
  if (!route) return undefined;
  const action = route[2], chatId = identifier(route[1]);
  if (!action && (method === 'GET' || method === 'DELETE')) {
    const repo = firestoreChats(db, await identify());
    if (method === 'GET') {
      const params = new URL(request.url).searchParams;
      if (params.getAll('before').length > 1 || params.getAll('limit').length > 1) throw invalid();
      const before = params.get('before'), size = params.get('limit');
      const limit = size === null ? defaultChatPageSize : /^\d{1,2}$/.test(size) ? Number(size) : 0;
      if (limit < 1 || limit > maxChatPageSize) throw invalid();
      return success(await repo.detail(chatId, limit, before === null ? undefined : chatBefore(before, chatId)), 200, 'Conversation retrieved');
    }
    await repo.delete(chatId); return success(null, 200, 'Conversation deleted for current user');
  }
  if (method === 'PUT' && action && ['read', 'pin', 'unread', 'block', 'archive'].includes(action)) {
    const repo = firestoreChats(db, await identify());
    if (action === 'read') {
      const body = request.body ? await jsonObject(request) : {};
      const through = body.through_seq == null ? undefined : id(body.through_seq);
      const state = await repo.read(chatId, through);
      return success(through === undefined ? null : state, 200, 'Messages marked as read');
    }
    const names = { pin: ['pinned', 'pinned'], unread: ['unread', 'manual_unread'],
      block: ['blocked', 'blocked'], archive: ['archived', 'archived'] } as const;
    const [key, flag] = names[action as keyof typeof names], body = await jsonObject(request);
    const value = body[key] ?? (action === 'block' || action === 'archive' ? false : undefined);
    if (typeof value !== 'boolean') throw invalid();
    if (action === 'unread' && !value) await repo.read(chatId); else await repo.flag(chatId, flag, value);
    return success(null, 200, 'Conversation updated');
  }
  if (method === 'POST' && action) {
    const repo = firestoreChats(db, await identify());
    if (route[3]) { await repo.recall(chatId, identifier(route[3])); return success(null, 200, 'Message recalled'); }
    if (action === 'forward') {
      const body = await jsonObject(request);
      return success(await repo.forward(chatId, { sourceId: id(body.source_conversation_id),
        messageId: id(body.message_id), key: clientKey(body.client_message_id) }), 201, 'Message forwarded');
    }
    if (action === 'report') {
      const body = await jsonObject(request), reason = string(body.reason);
      if (!reason || [...reason].length > 2000) throw invalid();
      return success(await repo.report(chatId, reason), 201, 'Chat reported');
    }
    if (action === 'messages') {
      const body = await jsonObject(request, maxChatImageBytes + 32_768), message = string(body.text), image = string(body.image_url);
      const key = clientKey(body.client_message_id);
      if ((!message && !image) || [...message].length > 2000 || (image && !safeChatImage(image))) throw invalid();
      if (bytes(image) > maxChatImageBytes) throw new HttpError(413, 'CHAT_IMAGE_TOO_LARGE', 'Ảnh đính kèm vượt quá giới hạn cho phép.');
      return success(await repo.send(chatId, { key, text: message, image,
        reply: body.reply_to_id == null ? null : id(body.reply_to_id) }), 201, 'Message sent');
    }
  }
  return undefined;
}
