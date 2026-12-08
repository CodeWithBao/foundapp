import { useLayoutEffect, useState } from 'react';

function edge(selector, side) {
  const element = document.querySelector(selector);
  if (!element || !element.getClientRects().length) return null;
  return element.getBoundingClientRect()[side];
}

function measure() {
  const visual = window.visualViewport;
  return {
    left: visual?.offsetLeft ?? 0,
    top: visual?.offsetTop ?? 0,
    width: visual?.width || window.innerWidth,
    height: visual?.height || window.innerHeight,
    mobile: window.matchMedia('(max-width: 767px)').matches,
    headerBottom: edge('[data-sticky-header]', 'bottom'),
    navTop: edge('[data-mobile-navigation]', 'top'),
    composerTop: edge('.chat-composer', 'top'),
  };
}

export function useOwlViewport(pathname) {
  const [viewport, setViewport] = useState(measure);
  useLayoutEffect(() => {
    let frame;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = measure();
        setViewport(current => Object.keys(next).every(key => next[key] === current[key]) ? current : next);
      });
    };
    const visual = window.visualViewport;
    const media = window.matchMedia('(max-width: 767px)');
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    for (const selector of ['[data-sticky-header]', '[data-mobile-navigation]', '.chat-composer']) {
      const element = document.querySelector(selector);
      if (element) observer?.observe(element);
    }
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, { passive: true });
    visual?.addEventListener('resize', sync);
    visual?.addEventListener('scroll', sync);
    media.addEventListener('change', sync);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync);
      visual?.removeEventListener('resize', sync);
      visual?.removeEventListener('scroll', sync);
      media.removeEventListener('change', sync);
    };
  }, [pathname]);
  return viewport;
}
