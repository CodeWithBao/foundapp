import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { applyRouteMetadata } from './client.js';

// Mount inside BrowserRouter, before Routes. No UI, API calls or SEO dependency.
export function RouteMetadata() {
  const { pathname, search, hash } = useLocation();
  useLayoutEffect(() => {
    applyRouteMetadata(document, `${window.location.origin}${pathname}${search}${hash}`);
  }, [pathname, search, hash]);
  return null;
}

export default RouteMetadata;
