import { identifier, jsonObject, success } from '../http.ts';
import type { Role } from '../security/permissions.ts';
import { takeRateLimit } from '../security/rate-limit.ts';
import { ChatsService, maxChatMessageBody } from '../services/chats.ts';

const base = '/api/v1/chats';
const flagMessages = {
  pin: 'Pin updated', unread: 'Unread updated', block: 'Conversation block state updated', archive: 'Conversation archive state updated',
};

export async function handleChats(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<{ id: number; role: Role }>,
): Promise<Response | undefined> {
  const { method } = request;
  const chats = new ChatsService(db);
  if (path === base) {
    if (method === 'GET') return success(await chats.inbox((await authenticate()).id), 200, 'Conversations retrieved');
    if (method === 'POST') return success(await chats.create((await authenticate()).id, await jsonObject(request)), 200, 'Conversation ready');
    return undefined;
  }
  if (!path.startsWith(`${base}/`)) return undefined;
  const detail = /^([^/]+)$/.exec(path.slice(base.length + 1));
  if (detail && (method === 'GET' || method === 'DELETE')) {
    const actor = await authenticate();
    const id = identifier(detail[1]);
    if (method === 'GET') return success(await chats.detail(id, actor.id), 200, 'Conversation retrieved');
    await chats.delete(id, actor.id);
    return success(null, 200, 'Conversation deleted for current user');
  }
  const put = /^([^/]+)\/(read|pin|unread|block|archive)$/.exec(path.slice(base.length + 1));
  if (method === 'PUT' && put) {
    const actor = await authenticate();
    const id = identifier(put[1]);
    if (put[2] === 'read') {
      await chats.markRead(id, actor.id);
      return success(null, 200, 'Messages marked as read');
    }
    const flag = put[2] as keyof typeof flagMessages;
    await chats.flag(id, actor.id, flag, await jsonObject(request));
    return success(null, 200, flagMessages[flag]);
  }
  const post = /^([^/]+)\/(messages|forward|report|messages\/([^/]+)\/recall)$/.exec(path.slice(base.length + 1));
  if (method === 'POST' && post) {
    const actor = await authenticate();
    const id = identifier(post[1]);
    if (post[3]) {
      await chats.recall(id, actor.id, identifier(post[3]));
      return success(null, 200, 'Message recalled');
    }
    if (post[2] === 'report') {
      return success(await chats.report(id, actor.id, await jsonObject(request)), 201, 'Chat reported');
    }
    await takeRateLimit(db, `chats:send:${actor.id}`, 60, 60);
    if (post[2] === 'forward') {
      return success(await chats.forward(id, actor.id, await jsonObject(request)), 201, 'Message forwarded');
    }
    return success(await chats.send(id, actor.id, await jsonObject(request, maxChatMessageBody)), 201, 'Message sent');
  }
  return undefined;
}
