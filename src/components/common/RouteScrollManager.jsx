import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';
import scrollRestorationService, { routePath, restorationTop, scrollAction } from '../../services/scrollRestorationService';

export function scrollImmediately(top) {
  const root = document.documentElement;
  const previousBehavior = root.style.scrollBehavior;
  root.style.scrollBehavior = 'auto';
  window.scrollTo({ top: Math.max(0, top), left: 0, behavior: 'auto' });
  root.style.scrollBehavior = previousBehavior;
}

export function scrollToPageAnchor(element) {
  if (!element) return false;
  const header = document.querySelector('[data-sticky-header], header.sticky');
  const offset = (header?.getBoundingClientRect().height || 0) + 12;
  scrollImmediately(window.scrollY + element.getBoundingClientRect().top - offset);
  return true;
}

function getHashTarget(hash) {
  let name = hash.slice(1);
  try { name = decodeURIComponent(name); } catch { /* use literal anchor */ }
  return document.getElementById(name) || document.getElementsByName(name)[0] || null;
}

function currentTop() {
  return window.scrollY || document.documentElement.scrollTop || 0;
}

export default function RouteScrollManager() {
  const location = useLocation();
  const navigationType = useNavigationType();
  const previousRef = useRef(null);

  useLayoutEffect(() => {
    const previous = previousRef.current;
    previousRef.current = location;
    const action = scrollAction(previous, location, navigationType);
    const snapshot = action === 'restore' ? scrollRestorationService.getSnapshot(location) : null;
    const savedTop = snapshot?.scrollY ?? scrollRestorationService.getPosition(location);
    const entryKey = location.key;
    const isCurrent = () => (window.history.state?.key || 'default') === entryKey &&
      window.location.pathname + window.location.search === routePath(location);
    let frame;
    let restoring = action === 'restore' || action === 'hash';
    let disposed = false;
    const deadline = performance.now() + 4000;
    const intentEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

    const save = () => {
      if (!disposed && !restoring && isCurrent()) scrollRestorationService.savePosition(location, currentTop());
    };
    const stop = () => {
      restoring = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      save();
    };
    const onIntent = event => {
      if (event.type === 'keydown' && !['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)) return;
      stop();
    };
    const attempt = () => {
      if (disposed || !restoring || !isCurrent()) return;
      const pending = document.querySelector('[data-route-scroll-pending="true"]');
      if (!pending) {
        if (action === 'hash') {
          if (scrollToPageAnchor(getHashTarget(location.hash))) { stop(); return; }
        } else {
          const card = snapshot?.itemId ? document.getElementById('item-card-' + snapshot.itemId) : null;
          const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const top = restorationTop({
            scrollY: savedTop, cardTop: snapshot?.cardTop, rectTop: card?.getBoundingClientRect().top,
            currentY: currentTop(), maxY, expectsCard: Boolean(snapshot?.itemId),
          });
          if (top !== null) { scrollImmediately(top); stop(); return; }
        }
      }
      if (performance.now() >= deadline) { scrollImmediately(0); stop(); return; }
      frame = requestAnimationFrame(attempt);
    };

    window.addEventListener('scroll', save, { passive: true });
    for (const event of intentEvents) window.addEventListener(event, onIntent, { passive: true });
    if (action !== 'preserve') {
      scrollImmediately(0);
      if (restoring) frame = requestAnimationFrame(attempt);
      else save();
    } else {
      save();
    }
    return () => {
      // Do not read scrollY during cleanup: React may already have committed
      // the next page, clamping the old scroll offset to its footer.
      disposed = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('scroll', save);
      for (const event of intentEvents) window.removeEventListener(event, onIntent);
    };
  }, [location, navigationType]);
  return null;
}
