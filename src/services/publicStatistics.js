export const STATISTICS_INTERVAL = 10_000;
export const PRESENCE_INTERVAL = 30_000;
export const PRESENCE_KEY = 'unifind:anonymous-presence:v1';
const SESSION_ID = /^[0-9a-f]{32}$/;
let browserId;

export function getPresenceId(storage, generate) {
  try {
    const existing = storage?.getItem(PRESENCE_KEY);
    if (SESSION_ID.test(existing || '')) return existing;
  } catch { /* Storage may be disabled. */ }
  const id = generate();
  if (!SESSION_ID.test(id)) throw new Error('Invalid anonymous presence ID');
  try { storage?.setItem(PRESENCE_KEY, id); } catch { /* In-memory fallback. */ }
  return id;
}

export function getBrowserPresenceId() {
  let storage;
  try { storage = globalThis.localStorage; } catch { /* Storage may be disabled. */ }
  browserId ||= getPresenceId(storage, () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''));
  return browserId;
}

export function normalizePublicStatistics(value) {
  if (!value || !Number.isSafeInteger(value.active_sessions) || value.active_sessions < 0 ||
      !Number.isSafeInteger(value.total_posts) || value.total_posts < 0 ||
      !Number.isFinite(Date.parse(value.updated_at)) ||
      !Number.isSafeInteger(value.window_seconds) || value.window_seconds <= 0) {
    throw new Error('Invalid public statistics response');
  }
  return { online: value.active_sessions, posts: value.total_posts, updatedAt: value.updated_at, windowSeconds: value.window_seconds };
}

async function request(path, options = {}) {
  const response = await fetch('/api/v1/statistics' + path, {
    ...options, cache: 'no-store', credentials: 'omit',
    headers: { 'content-type': 'application/json' },
  });
  if (!response.ok) throw Object.assign(new Error('Statistics unavailable'), { status: response.status });
  return response.json();
}

export async function readPublicStatistics(signal) {
  return normalizePublicStatistics(await request('', { signal }));
}

export function sendPresence(signal) {
  return request('/heartbeat', { method: 'POST', body: JSON.stringify({ session_id: getBrowserPresenceId() }), signal });
}
