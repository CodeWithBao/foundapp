// Home and search results already own a full search field. Keep the global
// navigation link, but do not mount a second search input or trigger there.
export function hasPageSearch(pathname) {
  const path = (pathname || '/').replace(/\/+$/, '').toLowerCase();
  return path === '' || path === '/search';
}
