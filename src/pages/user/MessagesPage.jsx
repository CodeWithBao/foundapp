import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowDown, ArrowLeft, Ban, CalendarDays, Check, CheckCheck, ExternalLink, Image as ImageIcon, Loader2, MessageCircle, MoreVertical, Search, Send, X } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../../context/AuthContext';
import chatService from '../../services/chatService';
import Avatar from '../../components/common/Avatar';
import LoadingSkeleton from '../../components/common/LoadingSkeleton';
import { useRealtime } from '../../context/RealtimeContext';
import { formatDateTime } from '../../utils';

const POLL_INTERVAL = 5000;
const MAX_CHAT_IMAGE_BYTES = 1.25 * 1024 * 1024;
const CHAT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function createClientMessageId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `chat-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function mergeMessages(serverMessages = [], localMessages = []) {
  const serverIds = new Set(serverMessages.map(message => String(message.id)));
  const matchedServerIndexes = new Set();
  const transient = localMessages.filter(message => {
    if (!['sending', 'failed', 'uncertain'].includes(message.deliveryStatus)) return false;
    if (serverIds.has(String(message.id))) return false;
    if (message.deliveryStatus === 'failed' && !serverMessages.some(row => message.clientId && row.clientId === message.clientId && String(row.senderId) === String(message.senderId))) return true;

    if (message.clientId && serverMessages.some(row => row.clientId === message.clientId && String(row.senderId) === String(message.senderId))) return false;
    const localTime = new Date(message.createdAt).getTime();
    const matchIndex = serverMessages.findIndex((serverMessage, index) => {
      if (matchedServerIndexes.has(index)) return false;
      const serverTime = new Date(serverMessage.createdAt).getTime();
      return String(serverMessage.senderId) === String(message.senderId)
        && String(serverMessage.text || '') === String(message.text || '')
        && String(serverMessage.image || '') === String(message.image || '')
        && Number.isFinite(localTime)
        && Number.isFinite(serverTime)
        && Math.abs(serverTime - localTime) <= 60000;
    });

    if (matchIndex >= 0) {
      matchedServerIndexes.add(matchIndex);
      return false;
    }
    return true;
  });

  return [...serverMessages, ...transient].sort((a, b) =>
    new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

function messageTime(value) {
  if (!value) return '';
  return new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

function conversationTime(value) {
  if (!value) return '';
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return messageTime(value);
  return new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit' }).format(date);
}

function recipientActivity(recipient, connectionState) {
  if (connectionState === 'reconnecting') return { text: 'Mất kết nối · đang thử lại…', online: false };
  if (recipient?.available === false) return { text: 'Tài khoản không còn khả dụng', online: false };
  const timestamp = new Date(recipient?.lastActiveAt || '').getTime();
  if (!Number.isFinite(timestamp)) return { text: '', online: false };
  return {
    text: recipient.online ? 'Đang hoạt động' : `Hoạt động gần nhất lúc ${formatDateTime(recipient.lastActiveAt)}`,
    online: recipient.online,
  };
}

const ITEM_AVAILABILITY = {
  AVAILABLE: { label: 'Đang hiển thị', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  HIDDEN: { label: 'Bài đã ẩn', className: 'border-amber-200 bg-amber-50 text-amber-700' },
  DELETED: { label: 'Bài đã xóa', className: 'border-red-200 bg-red-50 text-red-700' },
  RETURNED: { label: 'Đã hoàn trả', className: 'border-blue-200 bg-blue-50 text-blue-700' },
  CLOSED: { label: 'Đã đóng', className: 'border-gray-200 bg-gray-100 text-gray-700' },
};

export default function MessagesPage() {
  const { user } = useAuth();
  const { conversations: realtimeConversations } = useRealtime();
  const [searchParams, setSearchParams] = useSearchParams();
  const [conversations, setConversations] = useState([]);
  const [activeConversation, setActiveConversation] = useState(null);
  const [query, setQuery] = useState('');
  const [inputText, setInputText] = useState('');
  const [selectedImage, setSelectedImage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [activeLoading, setActiveLoading] = useState(false);
  const [activeError, setActiveError] = useState('');
  const [listError, setListError] = useState('');
  const [connectionState, setConnectionState] = useState('connected');
  const [showNewMessages, setShowNewMessages] = useState(false);
  const [showActions, setShowActions] = useState(false);
  const fileInputRef = useRef(null);
  const actionsRef = useRef(null);
  const messagesEndRef = useRef(null);
  const messagesViewportRef = useRef(null);
  const nearBottomRef = useRef(true);
  const previousMessageIdsRef = useRef(new Set());
  const activeUserIdRef = useRef(user?.id);
  const listRequestRunningRef = useRef(false);
  const activeRequestRunningRef = useRef(null);
  const selectedIdRef = useRef(null);
  const selectedId = searchParams.get('conversation');
  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);

  const refreshList = useCallback(async ({ silent = false } = {}) => {
    if (!user?.id || listRequestRunningRef.current) return;
    listRequestRunningRef.current = true;
    const requestUserId = user.id;
    try {
      if (!silent) setLoading(true);
      const rows = await chatService.getConversationsForUser(requestUserId);
      if (String(activeUserIdRef.current) === String(requestUserId)) { setConversations(rows); setListError(''); }
      setConnectionState('connected');
    } catch (err) {
      if (String(activeUserIdRef.current) === String(requestUserId)) { setListError(err.message || 'Không thể tải danh sách trò chuyện.'); setConnectionState('reconnecting'); }
    } finally {
      listRequestRunningRef.current = false;
      if (!silent) setLoading(false);
    }
  }, [user?.id]);

  const refreshActive = useCallback(async ({ silent = false } = {}) => {
    if (!selectedId || !user?.id) {
      activeRequestRunningRef.current = null;
      setActiveLoading(false);
      setActiveConversation(null);
      return;
    }
    const request = { id: selectedId, userId: user.id };
    if (activeRequestRunningRef.current?.id === selectedId && activeRequestRunningRef.current?.userId === user.id) return;
    activeRequestRunningRef.current = request;
    const isCurrent = () => activeRequestRunningRef.current === request && selectedIdRef.current === selectedId && String(activeUserIdRef.current) === String(request.userId);
    try {
      if (!silent) { setActiveLoading(true); setActiveError(''); }
      const conversation = await chatService.getConversationById(selectedId);
      if (!isCurrent()) return;
      setActiveError('');
      const newIncoming = (conversation.messages || []).some(message =>
        !previousMessageIdsRef.current.has(String(message.id)) && String(message.senderId) !== String(user.id));
      setActiveConversation(previous => ({
        ...conversation,
        messages: mergeMessages(conversation.messages || [], String(previous?.id) === String(conversation.id) ? previous.messages : []),
      }));
      setConnectionState('connected');
      previousMessageIdsRef.current = new Set((conversation.messages || []).map(message => String(message.id)));
      const canMarkRead = document.visibilityState === 'visible' && nearBottomRef.current;
      let markedRead = false;
      if (canMarkRead && conversation.unreadCount > 0) {
        try { await chatService.markAsRead(conversation.id, user.id); markedRead = true; } catch { /* Keep unread state; retry during next refresh. */ }
      }
      if (!isCurrent()) return;
      if (newIncoming && !nearBottomRef.current) setShowNewMessages(true);
      setConversations(prev => prev.map(row => String(row.id) === String(conversation.id)
        ? { ...row, ...conversation, messages: row.messages, unreadCount: markedRead ? 0 : conversation.unreadCount }
        : row));
    } catch (err) {
      if (isCurrent()) { setActiveError(err.message || 'Không thể tải cuộc trò chuyện.'); setConnectionState('reconnecting'); }
    } finally {
      if (activeRequestRunningRef.current === request) {
        if (isCurrent()) setActiveLoading(false);
        activeRequestRunningRef.current = null;
      }
    }
  }, [selectedId, user?.id]);

  useEffect(() => {
    activeUserIdRef.current = user?.id;
    setConversations([]);
    setActiveConversation(null);
    previousMessageIdsRef.current = new Set();
    nearBottomRef.current = true;
    setShowNewMessages(false);
    refreshList();
  }, [refreshList, user?.id]);

  useEffect(() => {
    if (realtimeConversations.length > 0) setConversations(realtimeConversations);
  }, [realtimeConversations]);

  useEffect(() => {
    setActiveConversation(null);
    setActiveError('');
    setInputText('');
    setSelectedImage(null);
    setShowActions(false);
    previousMessageIdsRef.current = new Set();
    nearBottomRef.current = true;
    setShowNewMessages(false);
    refreshActive();
  }, [refreshActive]);

  useEffect(() => {
    if (!showActions) return undefined;
    const closeActions = event => {
      if (!actionsRef.current?.contains(event.target)) setShowActions(false);
    };
    const closeOnEscape = event => {
      if (event.key === 'Escape') setShowActions(false);
    };
    document.addEventListener('mousedown', closeActions);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeActions);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [showActions]);

  useEffect(() => {
    const timer = window.setInterval(async () => {
      if (document.visibilityState === 'hidden') return;
      await refreshList({ silent: true });
      if (selectedId) await refreshActive({ silent: true });
    }, POLL_INTERVAL);
    return () => window.clearInterval(timer);
  }, [refreshActive, refreshList, selectedId]);

  useEffect(() => {
    if (!nearBottomRef.current) return undefined;
    const frame = window.requestAnimationFrame(() => {
      const viewport = messagesViewportRef.current;
      if (!viewport) return;
      viewport.scrollTo({
        top: viewport.scrollHeight,
        behavior: activeLoading ? 'auto' : 'smooth',
      });
      setShowNewMessages(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeConversation?.id, activeConversation?.messages?.length, activeLoading]);

  const handleMessagesScroll = () => {
    const viewport = messagesViewportRef.current;
    if (!viewport) return;
    const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    const wasNearBottom = nearBottomRef.current;
    nearBottomRef.current = distance < 96;
    if (!wasNearBottom && nearBottomRef.current && activeConversation?.id && document.visibilityState === 'visible') {
      chatService.markAsRead(activeConversation.id, user.id).then(() => {
        setConversations(prev => prev.map(row => String(row.id) === String(activeConversation.id)
          ? { ...row, unreadCount: 0 }
          : row));
      }).catch(() => {});
      setShowNewMessages(false);
    }
  };

  const scrollToLatest = () => {
    const viewport = messagesViewportRef.current;
    if (!viewport) return;
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' });
    nearBottomRef.current = true;
    setShowNewMessages(false);
  };

  const filteredConversations = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return conversations;
    return conversations.filter(row => [
      row.recipient?.name,
      row.itemTitle,
      row.lastMessage?.text,
    ].some(value => String(value || '').toLowerCase().includes(normalized)));
  }, [conversations, query]);

  const openConversation = conversation => {
    previousMessageIdsRef.current = new Set();
    nearBottomRef.current = true;
    setShowNewMessages(false);
    if (String(conversation.id) === selectedId) { if (activeError) refreshActive(); return; }
    setActiveConversation(null);
    setSearchParams({ conversation: String(conversation.id) });
  };

  const closeMobileConversation = () => {
    setSearchParams({});
  };

  const handleImagePick = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!CHAT_IMAGE_TYPES.has(file.type)) {
      toast.error('Chỉ hỗ trợ ảnh JPG, PNG hoặc WebP.');
      return;
    }
    if (file.size <= 0 || file.size > MAX_CHAT_IMAGE_BYTES) {
      toast.error('Kích thước ảnh tối đa 1,25 MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setSelectedImage(reader.result);
    reader.readAsDataURL(file);
    event.target.value = '';
  };

  const deliverMessage = async pendingMessage => {
    if (!activeConversation) return;
    const conversationId = activeConversation.id;
    const senderId = user.id;
    const stillOpen = prev => prev && String(prev.id) === String(conversationId) && String(activeUserIdRef.current) === String(senderId) && String(selectedIdRef.current) === String(conversationId);
    try {
      const { message } = await chatService.sendMessage({
        conversationId: activeConversation.id,
        itemId: activeConversation.itemId,
        sender: user,
        recipientId: activeConversation.recipient.id,
        text: pendingMessage.text,
        image: pendingMessage.image,
        clientMessageId: pendingMessage.clientId,
      });
      setActiveConversation(prev => !stillOpen(prev) ? prev : ({
        ...prev,
        messages: (prev.messages || []).map(current => current.clientId === pendingMessage.clientId
          ? { ...message, clientId: pendingMessage.clientId, deliveryStatus: 'sent' }
          : current).filter((current, index, rows) => rows.findIndex(candidate => String(candidate.id) === String(current.id)) === index),
        lastMessage: message,
        lastMessageAt: message.createdAt,
      }));
      await refreshList({ silent: true });
    } catch (err) {
      const deliveryStatus = err.isUncertain ? 'uncertain' : 'failed';
      setActiveConversation(prev => !stillOpen(prev) ? prev : ({
        ...prev,
        messages: (prev?.messages || []).map(current => current.clientId === pendingMessage.clientId
          ? { ...current, deliveryStatus, deliveryError: err.message || 'Không thể gửi tin nhắn.' }
          : current),
      }));
      if (err.isUncertain) setConnectionState('reconnecting');
    }
  };

  const handleSend = event => {
    event.preventDefault();
    if (!activeConversation || String(activeConversation.id) !== selectedId || activeConversation.blocked || isReadOnly || (!inputText.trim() && !selectedImage)) return;
    const clientId = createClientMessageId();
    const pendingMessage = {
      id: `pending-${clientId}`,
      clientId,
      senderId: user.id,
      senderName: user.name,
      senderAvatar: user.avatar || user.avatar_url,
      text: inputText.trim(),
      image: selectedImage,
      read: false,
      createdAt: new Date().toISOString(),
      deliveryStatus: 'sending',
    };
    setActiveConversation(prev => ({
      ...prev,
      messages: [...(prev.messages || []), pendingMessage],
    }));
    setInputText('');
    setSelectedImage(null);
    deliverMessage(pendingMessage);
  };

  const retryMessage = message => {
    setActiveConversation(prev => ({
      ...prev,
      messages: (prev.messages || []).map(current => current.clientId === message.clientId
        ? { ...current, deliveryStatus: 'sending', deliveryError: '' }
        : current),
    }));
    deliverMessage({ ...message, deliveryStatus: 'sending', deliveryError: '' });
  };

  const handleToggleBlock = async () => {
    if (!activeConversation?.id) return;
    const nextBlocked = !activeConversation.blockedByMe;
    setShowActions(false);
    try {
      await chatService.setBlocked(activeConversation.id, nextBlocked);
      setActiveConversation(previous => previous ? {
        ...previous,
        blocked: nextBlocked || (previous.blocked && !previous.blockedByMe),
        blockedByMe: nextBlocked,
      } : previous);
      setConversations(previous => previous.map(conversation =>
        String(conversation.id) === String(activeConversation.id)
          ? { ...conversation, blocked: nextBlocked || (conversation.blocked && !conversation.blockedByMe), blockedByMe: nextBlocked }
          : conversation));
      toast.success(nextBlocked ? 'Đã chặn người dùng.' : 'Đã bỏ chặn người dùng.');
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật trạng thái chặn.');
    }
  };

  const isReadOnly = Boolean(activeConversation?.readOnly)
    || activeConversation?.itemStatus === 'RETURNED'
    || activeConversation?.itemStatus === 'CLOSED';
  const activity = recipientActivity(activeConversation?.recipient, connectionState);
  const itemAvailability = ITEM_AVAILABILITY[activeConversation?.itemAvailability] || ITEM_AVAILABILITY.AVAILABLE;
  const canViewItem = activeConversation?.itemAvailability === 'AVAILABLE';

  return (
    <div className="messages-page h-full min-h-0 overflow-hidden bg-[#F8F6F3] py-3 sm:py-4">
      <div className="mx-auto flex h-full min-h-0 max-w-7xl flex-col px-3 sm:px-6 lg:px-8">
        <div className="mb-3 shrink-0 sm:mb-4">
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 flex items-center gap-2">
            <MessageCircle className="w-6 h-6 text-[#8F1822]" /> Tin nhắn
          </h1>
          <p className="mt-1 text-sm text-gray-500">Trao đổi trực tiếp và an toàn với người đăng bài về vật phẩm.</p>
        </div>

        <div className="messages-layout grid min-h-0 flex-1 grid-cols-1 overflow-hidden rounded-2xl border border-[#E5DED8] bg-white shadow-sm md:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]">
          <aside className={`${selectedId ? 'hidden md:flex' : 'flex'} min-h-0 min-w-0 flex-col overflow-hidden border-r border-[#E5DED8] bg-white`}>
            <div className="shrink-0 border-b border-[#E5DED8] p-4">
              <label className="flex items-center gap-2 rounded-xl border border-[#DED7D0] bg-[#FAF8F5] px-3 py-2.5 focus-within:border-[#8F1822] focus-within:ring-2 focus-within:ring-[#8F1822]/10">
                <Search className="w-4 h-4 text-gray-400" aria-hidden="true" />
                <input
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-sm outline-none"
                  placeholder="Tìm người hoặc vật phẩm..."
                  aria-label="Tìm cuộc trò chuyện"
                />
              </label>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {listError && <div role="alert" className="p-3 text-xs text-red-700">{listError} <button type="button" className="underline" onClick={() => refreshList()}>Thử lại</button></div>}
              {loading ? (
                <LoadingSkeleton type="conversation" count={6} className="p-3" />
              ) : filteredConversations.length === 0 ? (
                <div className="p-8 text-center text-sm text-gray-500">
                  <MessageCircle className="w-10 h-10 mx-auto mb-3 text-gray-300" />
                  {listError ? 'Chưa tải được danh sách.' : 'Chưa có cuộc trò chuyện. Mở một bài đăng và chọn nút chat để bắt đầu.'}
                </div>
              ) : filteredConversations.map(conversation => (
                <button
                  key={conversation.id}
                  type="button"
                  onClick={() => openConversation(conversation)}
                  className={`w-full p-4 flex gap-3 text-left border-b border-gray-100 transition-colors ${String(selectedId) === String(conversation.id) ? 'bg-red-50/80' : 'hover:bg-[#FAF8F5]'}`}
                >
                  <Avatar name={conversation.recipient?.name} src={conversation.recipient?.avatar} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-gray-900 truncate">{conversation.recipient?.name || 'Người dùng DNTU'}</span>
                      <span className="text-[11px] text-gray-400 shrink-0">{conversationTime(conversation.lastMessageAt)}</span>
                    </div>
                    <p className="mt-0.5 text-xs font-medium text-[#8F1822] truncate">{conversation.itemTitle}</p>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <p className="text-xs text-gray-500 truncate">{conversation.lastMessage?.text || (conversation.lastMessage?.image ? '[Hình ảnh]' : 'Chưa có tin nhắn')}</p>
                      {conversation.unreadCount > 0 && (
                        <span className="min-w-5 h-5 px-1 rounded-full bg-[#8F1822] text-white text-[10px] font-bold flex items-center justify-center">{conversation.unreadCount}</span>
                      )}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </aside>

          <section className={`${selectedId ? 'flex' : 'hidden md:flex'} chat-panel min-h-0 min-w-0 flex-col overflow-hidden bg-[#FAF9F6]`}>
            {activeLoading ? (
              <LoadingSkeleton type="messages" count={6} className="flex-1" />
            ) : !activeConversation ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center text-gray-500">
                <MessageCircle className="w-14 h-14 text-gray-300 mb-4" />
                <h2 className="font-bold text-gray-800">{selectedId ? 'Chưa tải được cuộc trò chuyện' : 'Chọn một cuộc trò chuyện'}</h2>
                <p className="mt-1 text-sm">{selectedId ? activeError || 'Đang kết nối máy chủ.' : 'Tin nhắn giữa hai người dùng sẽ được đồng bộ qua tài khoản UniFind.'}</p>
                {selectedId && <div className="mt-4 flex gap-3"><button type="button" className="rounded-lg bg-[#8F1822] px-4 py-2 text-white" onClick={() => refreshActive()}>Thử lại</button><button type="button" className="rounded-lg border px-4 py-2" onClick={closeMobileConversation}>Quay lại</button></div>}
              </div>
            ) : (
              <>
                <header className="chat-header shrink-0 border-b border-[#E5DED8] bg-white">
                  <div className="flex min-w-0 items-center gap-2 px-2.5 py-2 sm:gap-3 sm:px-5 sm:py-2.5">
                    <button type="button" onClick={closeMobileConversation} className="md:hidden w-11 h-11 -ml-2 shrink-0 rounded-lg hover:bg-gray-100 flex items-center justify-center" aria-label="Về danh sách trò chuyện">
                      <ArrowLeft className="w-5 h-5" />
                    </button>
                    <div className="relative shrink-0">
                      <Avatar name={activeConversation.recipient?.name} src={activeConversation.recipient?.avatar} size="md" />
                      {activity.online && <span className="absolute bottom-0 right-0 h-3 w-3 rounded-full border-2 border-white bg-emerald-500" aria-label="Đang hoạt động" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-sm font-bold text-gray-900 sm:text-base">{activeConversation.recipient?.name || 'Người dùng DNTU'}</h2>
                      {activity.text && <p className={`truncate text-[11px] sm:text-xs ${activity.online ? 'text-emerald-700' : 'text-gray-500'}`}>{activity.text}</p>}
                    </div>
                    <div className="relative shrink-0" ref={actionsRef}>
                      <button type="button" onClick={() => setShowActions(value => !value)} className="flex h-11 w-11 items-center justify-center rounded-xl text-gray-500 hover:bg-gray-100 hover:text-gray-800" aria-label="Mở menu thao tác" aria-expanded={showActions}>
                        <MoreVertical className="h-5 w-5" />
                      </button>
                      {showActions && (
                        <div className="absolute right-0 top-full z-30 mt-1 w-52 overflow-hidden rounded-xl border border-gray-200 bg-white py-1.5 text-sm shadow-xl">
                          {canViewItem && (
                            <Link to={`/items/${activeConversation.itemId}`} onClick={() => setShowActions(false)} className="flex min-h-10 items-center gap-2 px-3 py-2 text-gray-700 hover:bg-gray-50">
                              <ExternalLink className="h-4 w-4" /> Xem bài đăng
                            </Link>
                          )}
                          <button type="button" onClick={handleToggleBlock} className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-red-700 hover:bg-red-50">
                            <Ban className="h-4 w-4" /> {activeConversation.blockedByMe ? 'Bỏ chặn người dùng' : 'Chặn người dùng'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex min-w-0 items-center gap-2.5 border-t border-[#EEE9E4] bg-[#FAF8F5] px-3 py-2 sm:gap-3 sm:px-5 sm:py-2.5">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-gray-200 bg-white sm:h-12 sm:w-12">
                      {activeConversation.itemImage ? (
                        <img src={activeConversation.itemImage} alt="" className="h-full w-full object-cover" />
                      ) : (
                        <ImageIcon className="h-5 w-5 text-gray-400" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-xs font-bold leading-snug text-gray-900 sm:text-sm [overflow-wrap:anywhere]">{activeConversation.itemTitle}</p>
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-gray-500 sm:text-[11px]">
                        <span className={`inline-flex rounded-full border px-2 py-0.5 font-semibold ${itemAvailability.className}`}>{itemAvailability.label}</span>
                        {activeConversation.itemCreatedAt && (
                          <span className="inline-flex items-center gap-1 whitespace-nowrap"><CalendarDays className="h-3 w-3" /> Đăng {formatDateTime(activeConversation.itemCreatedAt)}</span>
                        )}
                      </div>
                    </div>
                    {canViewItem ? (
                      <Link to={`/items/${activeConversation.itemId}`} className="inline-flex min-h-10 shrink-0 items-center rounded-lg border border-[#8F1822]/20 bg-white px-2.5 text-[11px] font-semibold text-[#8F1822] hover:bg-red-50 sm:px-3 sm:text-xs">Xem bài</Link>
                    ) : (
                      <span className="hidden shrink-0 text-[11px] font-medium text-gray-400 min-[390px]:inline">Không khả dụng</span>
                    )}
                  </div>
                </header>

                <div className="chat-security-warning shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-[11px] text-amber-900">
                  Không chia sẻ mật khẩu, OTP hoặc chuyển tiền. Hãy hẹn gặp tại khu vực đông người trong campus.
                </div>

                <div ref={messagesViewportRef} onScroll={handleMessagesScroll} className="chat-messages relative min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 sm:p-5">
                  {(activeConversation.messages || []).length === 0 ? (
                    <div className="h-full flex items-center justify-center text-sm text-gray-400 text-center px-8">Chưa có tin nhắn trong cuộc trò chuyện này.</div>
                  ) : activeConversation.messages.map(message => {
                    const isMe = String(message.senderId) === String(user.id);
                    return (
                      <div key={message.clientId || message.id} className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
                        <div className={`min-w-0 max-w-[86%] sm:max-w-[70%] rounded-2xl px-3.5 py-2.5 shadow-sm ${isMe ? 'bg-[#8F1822] text-white rounded-br-sm' : 'bg-white text-gray-800 border border-gray-200 rounded-bl-sm'}`}>
                          {message.text && <p className="chat-user-content text-sm">{message.text}</p>}
                          {message.image && <img src={message.image} alt="Ảnh đính kèm" className="mt-2 h-auto max-h-64 max-w-full rounded-xl object-contain" />}
                          <div className={`mt-1 flex items-center justify-end gap-1 text-[10px] ${isMe ? 'text-white/70' : 'text-gray-400'}`}>
                            <span>{messageTime(message.createdAt)}</span>
                            {isMe && message.deliveryStatus === 'sending' && <><Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /><span>Đang gửi</span></>}
                            {isMe && message.deliveryStatus === 'failed' && <span className="font-semibold text-amber-200">Gửi lỗi</span>}
                            {isMe && message.deliveryStatus === 'uncertain' && <span className="font-semibold text-amber-200">Đang xác minh</span>}
                            {isMe && (!message.deliveryStatus || message.deliveryStatus === 'sent') && (message.read
                              ? <><CheckCheck className="w-3 h-3 text-sky-300" aria-hidden="true" /><span>Đã xem</span></>
                              : <><Check className="w-3 h-3" aria-hidden="true" /><span>Đã gửi</span></>)}
                          </div>
                          {message.deliveryStatus === 'failed' && (
                            <button type="button" onClick={() => retryMessage(message)} className="mt-2 text-xs font-semibold underline underline-offset-2">
                              Thử gửi lại
                            </button>
                          )}
                          {message.deliveryStatus === 'uncertain' && <p className="mt-2 text-[11px] text-white/80">Không tự gửi lại để tránh trùng tin.</p>}
                        </div>
                      </div>
                    );
                  })}
                  <div ref={messagesEndRef} />
                  {showNewMessages && (
                    <button type="button" onClick={scrollToLatest} className="sticky bottom-2 left-1/2 -translate-x-1/2 inline-flex items-center gap-2 rounded-full bg-[#8F1822] px-3.5 py-2 text-xs font-semibold text-white shadow-lg">
                      <ArrowDown className="w-4 h-4" /> Tin nhắn mới
                    </button>
                  )}
                </div>

                {selectedImage && (
                  <div className="px-3 sm:px-4 py-2 bg-white border-t flex min-w-0 items-center gap-3 shrink-0">
                    <img src={selectedImage} alt="Ảnh chuẩn bị gửi" className="w-12 h-12 object-cover rounded-lg" />
                    <span className="min-w-0 text-xs text-gray-500 flex-1 break-words">Ảnh đã sẵn sàng gửi</span>
                    <button type="button" onClick={() => setSelectedImage(null)} className="p-2" aria-label="Bỏ ảnh"><X className="w-4 h-4" /></button>
                  </div>
                )}

                <footer className="chat-composer shrink-0 border-t border-[#E5DED8] bg-white px-2.5 pb-2.5 pt-2 sm:p-3">
                  {isReadOnly || activeConversation.blocked ? (
                    <div className="rounded-xl bg-gray-100 p-3 text-center text-xs font-medium text-gray-500">
                      {activeConversation.blocked
                        ? 'Cuộc trò chuyện đang bị chặn.'
                        : activeConversation.recipient?.available === false
                          ? 'Tài khoản người nhận không còn khả dụng; lịch sử trò chuyện được giữ ở chế độ chỉ đọc.'
                          : `${itemAvailability.label}; lịch sử trò chuyện được giữ ở chế độ chỉ đọc.`}
                    </div>
                  ) : (
                    <>
                      <p className="mb-1 min-h-4 px-12 text-[11px] text-gray-500" aria-live="polite">
                        {inputText.trim() ? 'Bạn đang nhập…' : ''}
                      </p>
                      <form onSubmit={handleSend} className="flex min-w-0 items-end gap-1.5 sm:gap-2">
                        <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleImagePick} />
                        <button type="button" onClick={() => fileInputRef.current?.click()} className="w-11 h-11 shrink-0 rounded-xl flex items-center justify-center text-gray-500 hover:text-[#8F1822] hover:bg-red-50" aria-label="Đính kèm ảnh">
                          <ImageIcon className="w-5 h-5" />
                        </button>
                        <textarea
                          value={inputText}
                          onChange={event => setInputText(event.target.value)}
                          onKeyDown={event => {
                            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              handleSend(event);
                            }
                          }}
                          rows={1}
                          maxLength={5000}
                          className="min-w-0 min-h-11 max-h-28 flex-1 resize-none rounded-xl border border-gray-200 bg-gray-50 px-3 sm:px-3.5 py-3 text-sm outline-none focus:border-[#8F1822] focus:ring-2 focus:ring-[#8F1822]/10"
                          placeholder="Nhập tin nhắn..."
                          aria-label="Nội dung tin nhắn. Nhấn Enter để gửi, Shift và Enter để xuống dòng"
                        />
                        <button type="submit" disabled={!inputText.trim() && !selectedImage} className="w-11 h-11 shrink-0 rounded-xl bg-[#8F1822] text-white flex items-center justify-center disabled:opacity-40" aria-label="Gửi tin nhắn">
                          <Send className="w-4 h-4" />
                        </button>
                      </form>
                    </>
                  )}
                </footer>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
