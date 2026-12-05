import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useAuth } from './AuthContext';
import chatService from '../services/chatService';
import notificationService from '../services/notificationService';
import authService from '../services/authService';
import { getAuthSessionKey } from '../services/apiClient';
import { createRealtimeSession, EMPTY_SNAPSHOT } from './realtimeSession';

const RealtimeContext = createContext(null);
const CHANNEL_NAME = 'unifind-account-sync';
const EMPTY_ROWS = Object.freeze([]);
const emptySnapshot = () => EMPTY_SNAPSHOT;
const capBadge = value => value > 99 ? '99+' : String(value);

export function RealtimeProvider({ children }) {
  const { user } = useAuth();
  const accountId = user?.id ? String(user.id) : '';
  const authKey = accountId ? getAuthSessionKey() : null;
  // Never let a timer or late response use the credentials of a newly signed-in
  // account while React still has the previous provider mounted.
  const session = useMemo(() => {
    const assertAccount = () => {
      if (!authKey || authKey !== getAuthSessionKey() || String(authService.getCurrentUser()?.id) !== accountId) {
        throw Object.assign(new Error('Phiên đăng nhập đã thay đổi.'), { status: 401 });
      }
    };
    const forAccount = async request => {
      assertAccount();
      const result = await request();
      assertAccount();
      return result;
    };
    return createRealtimeSession({
      loadInbox: signal => forAccount(() => chatService.getConversationsForUser(accountId, { signal })),
      loadNotifications: signal => forAccount(() => notificationService.getByUser(accountId, { signal })),
      loadConversation: (id, signal) => forAccount(() => chatService.getConversationById(id, { signal })),
      markRead: id => forAccount(() => chatService.markAsRead(id)),
      openConversation: open => forAccount(open),
      clock: {
        now: Date.now,
        setTimer: (callback, delay) => (typeof window !== 'undefined' && window.setTimeout
          ? window.setTimeout(callback, delay)
          : setTimeout(callback, delay)),
        clearTimer: timer => (typeof window !== 'undefined' && window.clearTimeout
          ? window.clearTimeout(timer)
          : clearTimeout(timer)),
      },
    });
  }, [accountId, authKey]);
  const inbox = useSyncExternalStore(session.inbox.subscribe, session.inbox.getSnapshot, emptySnapshot);
  const notifications = useSyncExternalStore(session.notifications.subscribe, session.notifications.getSnapshot, emptySnapshot);

  useLayoutEffect(() => {
    if (!accountId) return undefined;
    const available = () => document.visibilityState !== 'hidden' && navigator.onLine !== false;
    const syncAvailability = () => session.setAvailable(available());
    let channel;
    try {
      if (typeof BroadcastChannel !== 'undefined') channel = new BroadcastChannel(CHANNEL_NAME);
    } catch {
      // Same-tab sync and polling still work when BroadcastChannel is unavailable.
    }
    const handleChange = event => {
      const change = event.detail || {};
      session.invalidate(change);
      channel?.postMessage({ type: 'refresh', userId: accountId, scope: change.scope,
        conversationId: change.conversationId });
    };
    const handleChannel = event => {
      if (event.data?.type === 'refresh' && String(event.data.userId) === accountId) {
        const { scope, conversationId } = event.data;
        session.invalidate({ scope, conversationId });
      }
    };
    session.start(available());
    window.addEventListener('online', syncAvailability);
    window.addEventListener('offline', syncAvailability);
    window.addEventListener('focus', session.focus);
    window.addEventListener('unifind:data-changed', handleChange);
    document.addEventListener('visibilitychange', syncAvailability);
    channel?.addEventListener('message', handleChannel);
    return () => {
      session.stop();
      window.removeEventListener('online', syncAvailability);
      window.removeEventListener('offline', syncAvailability);
      window.removeEventListener('focus', session.focus);
      window.removeEventListener('unifind:data-changed', handleChange);
      document.removeEventListener('visibilitychange', syncAvailability);
      channel?.close();
    };
  }, [accountId, session]);

  const conversations = inbox.data ?? EMPTY_ROWS;
  const notificationRows = notifications.data ?? EMPTY_ROWS;
  const unreadMessagesCount = useMemo(() => conversations.reduce((total, row) =>
    total + Number(row.unreadCount || (row.manualUnread ? 1 : 0)), 0), [conversations]);
  const unreadNotificationsCount = useMemo(() => notificationRows.filter(row => !row.read).length, [notificationRows]);
  const value = useMemo(() => ({
    session,
    accountId,
    conversations,
    conversationsLoading: !!accountId && !inbox.data && !inbox.error,
    conversationsReady: !!inbox.data,
    conversationsError: inbox.error,
    refreshConversations: () => session.inbox.refresh({ retry: true }),
    notifications: notificationRows,
    notificationsLoading: !!accountId && !notifications.data && !notifications.error,
    notificationsError: notifications.error,
    refreshNotifications: () => session.notifications.refresh({ retry: true }),
    unreadMessagesCount,
    unreadNotificationsCount,
    unreadMessages: unreadMessagesCount,
    unreadNotifications: unreadNotificationsCount,
    unreadMessagesLabel: capBadge(unreadMessagesCount),
    unreadNotificationsLabel: capBadge(unreadNotificationsCount),
    refreshCounts: session.refreshCounts,
  }), [accountId, conversations, inbox, notificationRows, notifications, session, unreadMessagesCount, unreadNotificationsCount]);

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime() {
  const context = useContext(RealtimeContext);
  if (!context) throw new Error('useRealtime must be used within RealtimeProvider');
  return context;
}

export function useRealtimeConversation(id) {
  const { session } = useRealtime();
  const subscribe = useCallback(listener => session.subscribeConversation(id, listener), [session, id]);
  const getSnapshot = useCallback(() => session.getConversation(id), [session, id]);
  return useSyncExternalStore(subscribe, getSnapshot, emptySnapshot);
}

// Opening a thread is a read intent. Later background snapshots never create one.
export function useConversationReadIntent(id, conversation) {
  const { session } = useRealtime();
  const openIntent = useRef(false);
  useLayoutEffect(() => { openIntent.current = Boolean(id); }, [id, session]);
  useEffect(() => {
    if (!openIntent.current || !conversation?.id || String(conversation.id) !== String(id) ||
        document.visibilityState === 'hidden') return;
    openIntent.current = false;
    session.markConversationRead(id).catch(() => {});
  }, [conversation, id, session]);
  return useCallback(() => {
    if (conversation?.id && String(conversation.id) === String(id)) session.markConversationRead(id).catch(() => {});
  }, [conversation?.id, id, session]);
}
