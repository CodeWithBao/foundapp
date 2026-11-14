import { getRouteMetadata, NOINDEX_ROBOTS, SHARE_IMAGE_ALT, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_WIDTH, SITE_NAME } from './metadata.js';

function setUnique(document, selector, tag, attributes, value) {
  const existing = [...document.head.querySelectorAll(selector)];
  const node = existing.shift() || document.createElement(tag);
  existing.forEach(duplicate => duplicate.remove());
  if (value === null) {
    node.remove();
    return;
  }
  Object.entries(attributes).forEach(([name, content]) => node.setAttribute(name, content));
  node.setAttribute('data-seo', 'true');
  if (tag === 'meta') node.setAttribute('content', value);
  if (tag === 'link') node.setAttribute('href', value);
  if (!node.parentNode) document.head.appendChild(node);
}

export function applyRouteMetadata(document, input) {
  const metadata = getRouteMetadata(input);
  const meta = (name, content) => setUnique(document, `meta[name="${name}"]`, 'meta', { name }, content);
  const og = (property, content) => setUnique(document, `meta[property="${property}"]`, 'meta', { property }, content);
  // Fail closed while updating a route, including navigation away from public pages.
  meta('robots', NOINDEX_ROBOTS);
  document.documentElement.lang = 'vi';
  document.title = metadata.title;
  meta('description', metadata.description);
  setUnique(document, 'link[rel="canonical"]', 'link', { rel: 'canonical' }, metadata.canonical);
  og('og:type', 'website');
  og('og:site_name', SITE_NAME);
  og('og:locale', 'vi_VN');
  og('og:title', metadata.title);
  og('og:description', metadata.description);
  og('og:url', metadata.canonical);
  og('og:image', metadata.image);
  og('og:image:alt', SHARE_IMAGE_ALT);
  og('og:image:width', String(SHARE_IMAGE_WIDTH));
  og('og:image:height', String(SHARE_IMAGE_HEIGHT));
  meta('twitter:card', 'summary_large_image');
  meta('twitter:title', metadata.title);
  meta('twitter:description', metadata.description);
  meta('twitter:image', metadata.image);
  meta('twitter:image:alt', SHARE_IMAGE_ALT);
  const oldSchema = document.getElementById('seo-website-schema');
  if (metadata.structuredData) {
    const script = oldSchema || document.createElement('script');
    script.id = 'seo-website-schema';
    script.type = 'application/ld+json';
    script.setAttribute('data-seo', 'true');
    script.textContent = JSON.stringify(metadata.structuredData).replace(/</g, '\\u003c');
    if (!script.parentNode) document.head.appendChild(script);
  } else {
    oldSchema?.remove();
  }
  meta('robots', metadata.robots);
  return metadata;
}
