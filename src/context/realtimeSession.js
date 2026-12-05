export const REALTIME_INTERVALS = { inbox: 8000, notifications: 15000, detail: 30000 };
export const EMPTY_SNAPSHOT = Object.freeze({ data: null, error: null });
const COALESCE_MS = 50;
const FOCUS_FRESH_MS = 2000;
const MAX_BACKOFF_MS = 60000;

function retryAfterTime(error, now) {
  const value = error?.retryAfter;
  if (!value) return 0;
  return /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value) || 0;
}

function createFeed({ load, interval, clock, onData }) {
  const { now, setTimer, clearTimer } = clock;
  let snapshot = EMPTY_SNAPSHOT;
  let enabled = false;
  let timer;
  let due = Infinity;
  let request;
  let failures = 0;
  let retryAt = 0;
  let serverRetryAt = 0;
  let lastStarted = -Infinity;
  const listeners = new Set();

  function publish(data, error = null) {
    snapshot = { data, error };
    listeners.forEach(listener => listener());
  }

  function cancelTimer() {
    clearTimer(timer);
    due = Infinity;
  }

  function schedule(when, retry = false) {
    if (!enabled || request) return;
    const next = Math.max(when, serverRetryAt, retry ? 0 : retryAt);
    if (next >= due) return;
    cancelTimer();
    due = next;
    timer = setTimer(run, Math.max(0, next - now()));
  }

  async function run() {
    due = Infinity;
    const pending = { controller: new AbortController(), invalidated: false };
    request = pending;
    lastStarted = now();
    try {
      const data = await load(pending.controller.signal);
      if (request !== pending) return;
      failures = 0;
      retryAt = serverRetryAt = 0;
      if (!pending.invalidated) {
        publish(data);
        onData?.(data);
      }
    } catch (error) {
      if (request !== pending) return;
      failures += 1;
      serverRetryAt = retryAfterTime(error, now());
      retryAt = now() + Math.min(MAX_BACKOFF_MS, interval * 2 ** Math.min(failures, 6));
      const accessLost = [401, 403, 404].includes(error?.status);
      if (!pending.invalidated || accessLost) publish(accessLost ? null : snapshot.data, error);
    } finally {
      if (request === pending) {
        request = undefined;
        schedule(pending.invalidated ? now() + COALESCE_MS : retryAt || now() + interval);
      }
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setEnabled(next) {
      if (next === enabled) return;
      enabled = next;
      if (enabled) {
        schedule(Math.max(now() + COALESCE_MS, lastStarted + interval), true);
      } else {
        cancelTimer();
        const previous = request;
        request = undefined;
        previous?.controller.abort();
      }
    },
    refresh({ invalidate = false, focus = false, retry = false } = {}) {
      if (request) {
        if (invalidate) request.invalidated = true;
        return;
      }
      if (focus && (snapshot.error || now() - lastStarted < FOCUS_FRESH_MS)) return;
      schedule(now() + COALESCE_MS, retry);
    },
    seed(data) {
      if (snapshot.data) return;
      if (request) request.invalidated = true;
      lastStarted = now();
      publish(data);
      cancelTimer();
      schedule(now() + interval);
    },
    // A successful explicit read should not wait for the next poll to update badges.
    update(transform) {
      if (snapshot.data) publish(transform(snapshot.data), snapshot.error);
    },
  };
}

// A summary cannot describe edits to every historical message. Only refresh early
// for changes it does describe; an occasional full GET reconciles the rest.
function conversationHint(row) {
  if (!row) return null;
  const last = row.lastMessage;
  return JSON.stringify([row.updatedAt, row.lastMessageAt, row.unreadCount, row.manualUnread,
    row.blocked, row.blockedByMe, row.archived, row.pinned, row.itemStatus,
    last?.id, last?.read, last?.recalledAt, last?.text]);
}

export function createRealtimeSession({ loadInbox, loadNotifications, loadConversation, markRead,
  openConversation = open => open(), clock = { now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout } }) {
  const details = new Map();
  const reading = new Set();
  const opening = new Map();
  let running = false;
  let available = false;
  let hints = new Map();

  const inbox = createFeed({ load: loadInbox, interval: REALTIME_INTERVALS.inbox, clock, onData(rows) {
    const next = new Map(rows.map(row => [String(row.id), conversationHint(row)]));
    for (const [id, { count, feed }] of details) {
      if (!count) continue;
      const previous = hints.get(id);
      const current = next.get(id);
      const detail = feed.getSnapshot().data;
      if (previous !== current && (!current || conversationHint(detail) !== current)) {
        // An initial inbox response need not discard an initial history GET.
        if (previous !== undefined || detail) feed.refresh();
      }
    }
    hints = next;
  } });
  const notifications = createFeed({ load: loadNotifications, interval: REALTIME_INTERVALS.notifications, clock });

  function detailFor(key) {
    let entry = details.get(key);
    if (!entry) {
      const feed = createFeed({ load: signal => loadConversation(key, signal),
        interval: REALTIME_INTERVALS.detail, clock });
      entry = { count: 0, feed };
      details.set(key, entry);
    }
    return entry;
  }

  function forFeeds(callback) {
    callback(inbox);
    callback(notifications);
    for (const { count, feed } of details.values()) if (count) callback(feed);
  }

  return {
    inbox,
    notifications,
    setAvailable(next) {
      if (next === available) return;
      available = next;
      forFeeds(feed => {
        feed.setEnabled(running && available);
        if (running && available) feed.refresh({ retry: true });
      });
    },
    start(nextAvailable) {
      available = nextAvailable;
      running = true;
      forFeeds(feed => { feed.setEnabled(available); if (available) feed.refresh({ retry: true }); });
    },
    stop() {
      running = false;
      forFeeds(feed => feed.setEnabled(false));
    },
    refreshCounts: () => { inbox.refresh({ retry: true }); notifications.refresh({ retry: true }); },
    focus: () => forFeeds(feed => feed.refresh({ focus: true })),
    invalidate(change = {}) {
      const { scope, conversationId, readId, readAll } = change;
      if (scope !== 'notifications') inbox.refresh({ invalidate: true });
      if (scope !== 'chat') {
        if (readId != null || readAll) notifications.update(rows => rows.map(row =>
          readAll || String(row.id) === String(readId) ? { ...row, read: true } : row));
        notifications.refresh({ invalidate: true });
      }
      if (scope !== 'notifications') {
        if (conversationId != null) details.get(String(conversationId))?.feed.refresh({ invalidate: true });
        else for (const { count, feed } of details.values()) if (count) feed.refresh({ invalidate: true });
      }
    },
    getConversation: id => details.get(String(id))?.feed.getSnapshot() || EMPTY_SNAPSHOT,
    subscribeConversation(id, listener) {
      if (!id) return () => {};
      const key = String(id);
      const entry = detailFor(key);
      entry.count += 1;
      const unsubscribe = entry.feed.subscribe(listener);
      entry.feed.setEnabled(running && available);
      return () => {
        unsubscribe();
        entry.count -= 1;
        if (!entry.count) {
          entry.feed.setEnabled(false);
          details.delete(key);
        }
      };
    },
    openConversation(key, open) {
      if (opening.has(key)) return opening.get(key);
      const pending = openConversation(open).finally(() => opening.delete(key));
      opening.set(key, pending);
      return pending;
    },
    seedConversation(data) {
      if (running && data?.id) detailFor(String(data.id)).feed.seed(data);
    },
    retryConversation: id => details.get(String(id))?.feed.refresh({ retry: true }),
    loadOlderConversation: (id, before, signal) => loadConversation(id, signal, before),
    async markConversationRead(id) {
      const key = String(id);
      const entry = details.get(key);
      const row = entry?.feed.getSnapshot().data;
      if (!running || !available || reading.has(key) || !(row?.unreadCount > 0 || row?.manualUnread)) return;
      reading.add(key);
      try {
        const throughSeq = row.lastMessage?.seq;
        const state = throughSeq === undefined ? await markRead(id) : await markRead(id, throughSeq);
        if (!running) return;
        const clear = row => ({ ...row, unreadCount: state?.unread_count ?? 0, manualUnread: false });
        // Don't clear an unread count that has changed since the user's action.
        const latest = entry.feed.getSnapshot().data;
        if (latest === row) {
          entry.feed.update(clear);
          inbox.update(rows => rows.map(candidate => String(candidate.id) === key &&
            candidate.lastMessage?.id === row.lastMessage?.id ? clear(candidate) : candidate));
        }
      } finally {
        reading.delete(key);
      }
    },
  };
}
