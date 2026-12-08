import { useEffect } from 'react';
import { PRESENCE_INTERVAL, sendPresence } from '../services/publicStatistics';

export function useSitePresence() {
  useEffect(() => {
    let disposed = false;
    let controller = null;
    let timer;
    let nextAllowed = 0;
    const schedule = (ms) => {
      clearTimeout(timer);
      if (!disposed && document.visibilityState === 'visible') timer = setTimeout(tick, ms);
    };
    async function tick() {
      if (disposed || document.visibilityState !== 'visible' || !navigator.onLine || controller) return;
      if (Date.now() < nextAllowed) { schedule(nextAllowed - Date.now()); return; }
      const current = new AbortController();
      controller = current;
      const timeout = setTimeout(() => current.abort(), 8000);
      try {
        await sendPresence(current.signal);
        nextAllowed = Date.now() + PRESENCE_INTERVAL;
      } catch (error) {
        nextAllowed = Date.now() + (error.status === 429 ? 60_000 : PRESENCE_INTERVAL);
      } finally {
        clearTimeout(timeout);
        controller = null;
        schedule(Math.max(0, nextAllowed - Date.now()));
      }
    }
    const resume = () => {
      if (document.visibilityState === 'visible') tick();
      else clearTimeout(timer);
    };
    // Delay the first call one tick so StrictMode's initial cleanup cancels it.
    schedule(0);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, []);
}
