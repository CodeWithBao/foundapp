const MAX_ENTRIES = 80;
const MAX_AGE = 60 * 60 * 1000;

export function routePath(location) {
  return (location.pathname || '/') + (location.search || '');
}

export function safeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\\\u0000-\u0020]/.test(value)) return '/search';
  try {
    const url = new URL(value, 'https://unifind.invalid');
    if (url.origin !== 'https://unifind.invalid') return '/search';
    if (url.pathname !== '/' && url.pathname !== '/search' && !/^\/items\/\d+$/.test(url.pathname)) return '/search';
    return url.pathname + url.search;
  } catch { return '/search'; }
}

export function backDestination(state, currentIndex, currentPath) {
  const requested = state?.returnPath;
  const path = safeReturnPath(requested);
  const valid = typeof requested === 'string' && path === requested && path !== currentPath;
  return {
    path: valid ? path : '/search',
    useHistory: valid && Number.isInteger(state?.returnIndex) && Number.isInteger(currentIndex) && state.returnIndex >= 0 && currentIndex === state.returnIndex + 1,
  };
}

export function scrollAction(previous, next, navigationType) {
  if (next.hash && (navigationType !== 'REPLACE' || previous?.hash !== next.hash || routePath(previous || {}) !== routePath(next))) return 'hash';
  if (navigationType === 'POP') return 'restore';
  if (navigationType === 'REPLACE' && routePath(previous || {}) === routePath(next)) return 'preserve';
  return 'top';
}

export function restorationTop({ scrollY, cardTop, rectTop, currentY, maxY, expectsCard }) {
  if (expectsCard && !Number.isFinite(rectTop)) return null;
  const target = Number.isFinite(rectTop)
    ? currentY + rectTop - (Number.isFinite(cardTop) ? cardTop : 100)
    : scrollY;
  if (!Number.isFinite(target)) return 0;
  // Never clamp an obsolete offset to the footer of a much shorter page.
  if (target > maxY + 24) return null;
  return Math.max(0, Math.min(target, maxY));
}

export function createScrollStore(now = Date.now) {
  const entries = new Map();
  const positions = new Map();
  function boundedSet(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
  }
  return {
    saveSnapshot({ key, path, fullPath, scrollY, itemId, cardTop, extra = {} }) {
      if (!key || !path || !fullPath) return;
      boundedSet(entries, key, { path, fullPath, scrollY, itemId: itemId == null ? null : String(itemId), cardTop, extra, timestamp: now() });
    },
    getSnapshot(location) {
      const snapshot = entries.get(location?.key);
      if (!snapshot || snapshot.fullPath !== routePath(location) || now() - snapshot.timestamp > MAX_AGE) return null;
      return snapshot;
    },
    savePosition(location, top) {
      if (location?.key && Number.isFinite(top)) boundedSet(positions, location.key, { path: routePath(location), top });
    },
    getPosition(location) {
      const value = positions.get(location?.key);
      return value?.path === routePath(location) ? value.top : 0;
    },
  };
}

// In-memory per-history-entry state: a fresh tab or reload never inherits an old
// sessionStorage snapshot from a different visit to the same route.
const scrollRestorationService = createScrollStore();
export default scrollRestorationService;
