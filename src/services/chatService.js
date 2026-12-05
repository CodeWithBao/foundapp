import apiClient, { getAuthSessionKey } from './apiClient';
import { withPendingOperation } from './pendingOperation';
import { isSameEntityId } from '../utils';
import { assertChatImageSize } from '../utils/chatImage';


async function chatMutation(conversationId, operation, scope = 'chat') {
  const account = getAuthSessionKey();
  const result = await operation();
  if (typeof window !== 'undefined' && account === getAuthSessionKey()) {
    window.dispatchEvent(new CustomEvent('unifind:data-changed', { detail: { scope, conversationId } }));
  }
  return result;
}

function normalizeMessage(message = {}) {
  return {
    ...message,
    clientId: message.clientId ?? message.client_message_id ?? null,
    replyToId: message.replyToId ?? message.reply_to_id ?? null,
    recalledAt: message.recalledAt ?? message.recalled_at ?? null,
    conversationId: message.conversationId ?? message.conversation_id,
    senderId: message.senderId ?? message.sender_id,
    senderName: message.senderName ?? message.sender_name ?? message.sender?.name ?? 'Người dùng DNTU',
    senderAvatar: message.senderAvatar ?? message.sender_avatar ?? message.sender?.avatar_url ?? message.sender?.avatar ?? null,
    image: message.image ?? message.image_url ?? null,
    createdAt: message.createdAt ?? message.created_at,
    read: message.read ?? Boolean(message.read_at),
  };
}

function normalizeConversation(conversation = {}) {
  const messages = Array.isArray(conversation.messages)
    ? conversation.messages.map(normalizeMessage)
    : [];
  return {
    ...conversation,
    itemId: conversation.itemId ?? conversation.item_id,
    itemTitle: conversation.itemTitle ?? conversation.item_title ?? 'Vật phẩm',
    itemImage: conversation.itemImage ?? conversation.item_image ?? null,
    itemType: conversation.itemType ?? conversation.item_type,
    itemStatus: conversation.itemStatus ?? conversation.item_status,
    itemLocation: conversation.itemLocation ?? conversation.item_location ?? '',
    manualUnread: conversation.manualUnread ?? conversation.manual_unread ?? false,
    blockedByMe: conversation.blockedByMe ?? conversation.blocked_by_me ?? false,
    unreadCount: conversation.unreadCount ?? conversation.unread_count ?? 0,
    lastMessageAt: conversation.lastMessageAt ?? conversation.last_message_at ?? conversation.updated_at,
    lastMessage: conversation.lastMessage || conversation.last_message
      ? normalizeMessage(conversation.lastMessage || conversation.last_message)
      : (messages.at(-1) || null),
    createdAt: conversation.createdAt ?? conversation.created_at,
    updatedAt: conversation.updatedAt ?? conversation.updated_at,
    nextBefore: conversation.next_before === null || typeof conversation.next_before === 'string' ? conversation.next_before : undefined,
    deletedThroughSeq: conversation.deleted_through_seq,
    messages,
  };
}

export const chatService = {
  async getConversation(itemId, currentUserId, recipientId) {
    if (!currentUserId || !recipientId) {
      throw new Error('Không xác định được người gửi hoặc người nhận.');
    }
    if (isSameEntityId(currentUserId, recipientId)) {
      throw new Error('Bạn không thể tạo cuộc trò chuyện với chính mình.');
    }
    return normalizeConversation(await apiClient.post('/chats', {
      item_id: Number(itemId),
      recipient_id: Number(recipientId),
    }));
  },

  async getConversationById(conversationId, { before, ...options } = {}) {
    const path = `/chats/${encodeURIComponent(conversationId)}`;
    return normalizeConversation(await apiClient.get(before ? `${path}?${new URLSearchParams({ before })}` : path, options));
  },

  async getConversationsForUser(userId, options) {
    if (!userId) throw new Error('Bạn cần đăng nhập để xem trò chuyện.');
    const rows = await apiClient.get('/chats', options);
    return (Array.isArray(rows) ? rows : []).map(normalizeConversation);
  },

  async sendMessage({ conversationId, itemId, sender, recipientId, text, image = null, itemData = {}, clientMessageId, replyToId }) {
    if (!text?.trim() && !image) throw new Error('Nội dung tin nhắn hoặc hình ảnh không được để trống');
    if (!sender?.id || !recipientId) throw new Error('Không xác định được người gửi hoặc người nhận. Vui lòng tải lại trang.');
    if (isSameEntityId(sender.id, recipientId)) throw new Error('Bạn không thể gửi tin nhắn cho chính mình.');
    assertChatImageSize(image);
    const account = getAuthSessionKey();
    let activeConversationId = conversationId;
    if (!activeConversationId) {
      const conversation = await this.getConversation(itemId, sender.id, recipientId, itemData);
      activeConversationId = conversation.id;
    }
    if (account !== getAuthSessionKey()) throw new Error('Phiên đăng nhập đã thay đổi.');
    const payload = {
      text: text?.trim() || '',
      image_url: image || '',
      reply_to_id: replyToId || null,
    };
    const message = normalizeMessage(await chatMutation(activeConversationId, () =>
      withPendingOperation(`chat:message:${activeConversationId}`, payload, key => apiClient.post(`/chats/${activeConversationId}/messages`, { ...payload, client_message_id: key }, { timeout: 12000 }), clientMessageId)));
    return { message, conversationId: activeConversationId };
  },

  async markAsRead(conversationId, throughSeq) {
    return chatMutation(conversationId, () => apiClient.put(`/chats/${conversationId}/read`,
      Number.isSafeInteger(throughSeq) && throughSeq > 0 ? { through_seq: throughSeq } : {}));
  },

  async setPinned(conversationId, pinned) {
    await chatMutation(conversationId, () => apiClient.put(`/chats/${conversationId}/pin`, { pinned }));
  },

  async setUnread(conversationId, unread) {
    await chatMutation(conversationId, () => apiClient.put(`/chats/${conversationId}/unread`, { unread }));
  },

  async recallMessage(conversationId, messageId) {
    // A recall can also affect forwarded copies and notification previews.
    await chatMutation(undefined, () => apiClient.post(`/chats/${conversationId}/messages/${messageId}/recall`, {}), 'all');
  },

  async forwardMessage(conversationId, sourceConversationId, messageId, clientMessageId) {
    const payload = { source_conversation_id: Number(sourceConversationId), message_id: Number(messageId) };
    return normalizeMessage(await chatMutation(conversationId, () =>
      withPendingOperation(`chat:forward:${conversationId}`, payload, key =>
        apiClient.post(`/chats/${conversationId}/forward`, { ...payload, client_message_id: key }, { timeout: 12000 }), clientMessageId)));
  },

  async reportConversation(conversationId, reason) {
    return apiClient.post(`/chats/${conversationId}/report`, { reason });
  },

  async setArchived(conversationId, archived) {
    await chatMutation(conversationId, () => apiClient.put(`/chats/${conversationId}/archive`, { archived }));
  },

  async deleteConversation(conversationId) {
    await chatMutation(conversationId, () => apiClient.delete(`/chats/${conversationId}`));
  },

  async setBlocked(conversationId, blocked) {
    return chatMutation(conversationId, () => apiClient.put('/chats/' + conversationId + '/block', { blocked }));
  },
};

export default chatService;
