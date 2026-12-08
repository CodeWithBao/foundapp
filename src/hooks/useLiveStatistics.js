import { useEffect, useState } from 'react';
import { STATISTICS_INTERVAL } from '../services/publicStatistics';

export function useLiveStatistics(read) {
  const [data, setData] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let disposed = false;
    let controller = null;
    let timer;
    let nextAllowed = 0;
    const schedule = (ms) => {
      clearTimeout(timer);
      if (!disposed && document.visibilityState === 'visible') timer = setTimeout(refresh, ms);
    };
    async function refresh() {
      if (disposed || document.visibilityState !== 'visible' || controller) return;
      if (!navigator.onLine) { setUnavailable(true); return; }
      if (Date.now() < nextAllowed) { schedule(nextAllowed - Date.now()); return; }
      const current = new AbortController();
      controller = current;
      const timeout = setTimeout(() => current.abort(), 8000);
      const started = Date.now();
      try {
        const result = await read(current.signal);
        if (!disposed) {
          setData(result);
          setUnavailable(false);
        }
        nextAllowed = started + STATISTICS_INTERVAL;
      } catch (error) {
        if (!disposed) {
          setUnavailable(true);
          if (error.status === 401 || error.status === 403) setData(null);
        }
        nextAllowed = Date.now() + ([401, 403, 429].includes(error.status) ? 60_000 : STATISTICS_INTERVAL);
      } finally {
        clearTimeout(timeout);
        controller = null;
        schedule(Math.max(0, nextAllowed - Date.now()));
      }
    }
    const resume = () => {
      if (document.visibilityState === 'visible') refresh();
      else clearTimeout(timer);
    };
    const offline = () => setUnavailable(true);
    schedule(0);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', offline);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', offline);
    };
  }, [read]);

  return { data, unavailable };
}
