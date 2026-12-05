import { classifyRoute, getRouteMetadata, NOINDEX_ROBOTS } from '../src/seo/metadata.js';
import { renderSeoHtml } from '../src/seo/html.js';
import { isPreviewHost, previewPasswordGate, privatePreviewResponse } from './_lib/preview-password-gate.js';

const documentPolicy = [
  "default-src 'self'", "base-uri 'self'", "object-src 'none'", "form-action 'self'",
  "frame-ancestors 'self'", "img-src 'self' https: data: blob:", "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/",
  "font-src 'self' https://fonts.gstatic.com",
];
const shellPolicy = [
  ...documentPolicy,
  "script-src 'self' https://accounts.google.com/gsi/ https://apis.google.com https://www.gstatic.com https://www.google.com/recaptcha/",
  "frame-src 'self' https://accounts.google.com https://*.firebaseapp.com https://www.google.com/recaptcha/",
  "connect-src 'self' https://accounts.google.com/gsi/ https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://apis.google.com https://www.google.com/recaptcha/ https://*.firebaseapp.com",
].join('; ');
const mapPolicy = [...documentPolicy,
  "script-src 'self' 'sha256-e5NNl9A5XHRVgW2YKr2GpLmF2g0gMgGkbX1bRFm9ptM='",
].join('; ');

function setDocumentHeaders(headers, policy) {
  headers.set('Content-Security-Policy', policy);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
}

function noindexResponse(response, policy) {
  const headers = new Headers(response.headers);
  headers.set('X-Robots-Tag', NOINDEX_ROBOTS);
  if (policy) setDocumentHeaders(headers, policy);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const legacyCampus = '/DNTU-UniFind-campus-integration/public/campus';
const LEGACY_CAMPUS_PATHS = new Set([legacyCampus, `${legacyCampus}/`, `${legacyCampus}/index.html`]);

// Real standalone HTML shipped by this repository. They are assets, not extra
// indexable application routes. Cloudflare may also serve their clean aliases.
const STANDALONE_HTML = new Set([
  '/campus/map.html', '/campus/map',
  '/DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit/index.html',
  '/DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit/',
  '/DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit',
  '/DNTU_Web_Asset_Kit/examples/picture-srcset-example.html',
  '/DNTU_Web_Asset_Kit/examples/picture-srcset-example',
]);

async function appShell(context, status) {
  const { request, env } = context;
  // Fetch the actual static root (not /index.html, which Pages redirects).
  // ASSETS bypasses Functions: no recursive middleware, backend or API calls.
  const assetUrl = new URL('/', request.url);
  const shell = await env.ASSETS.fetch(new Request(assetUrl, { headers: { Accept: 'text/html' } }));
  if (!shell.ok || !shell.headers.get('Content-Type')?.includes('text/html')) {
    return new Response('SEO application shell unavailable', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': NOINDEX_ROBOTS, 'Cache-Control': 'no-store' },
    });
  }
  let html;
  try {
    html = renderSeoHtml(await shell.text(), request.url);
  } catch {
    // Never silently expose the homepage's indexable tags on a private route.
    return new Response('SEO application shell requires a current build', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': NOINDEX_ROBOTS, 'Cache-Control': 'no-store' },
    });
  }
  const headers = new Headers(shell.headers);
  for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Last-Modified', 'Location']) headers.delete(name);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  setDocumentHeaders(headers, shellPolicy);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  // The HTML varies by pathname and host. Do not reuse a homepage cache entry.
  headers.set('Cache-Control', 'no-store');
  headers.delete('X-Robots-Tag');
  if (!getRouteMetadata(request.url).indexable) {
    headers.set('X-Robots-Tag', NOINDEX_ROBOTS);
  }
  return new Response(request.method === 'HEAD' ? null : html, { status, headers });
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const preview = isPreviewHost(url.hostname);
  if (preview) {
    const response = await previewPasswordGate(context.request, context.env);
    if (response) return response;
  }
  // The API Function also checks the Preview session before forwarding.
  const api = url.pathname === '/api' || url.pathname.startsWith('/api/');
  const response = await (api ? context.next() : servePage(context, url));
  return preview ? privatePreviewResponse(response) : response;
}

async function servePage(context, url) {
  if (!['GET', 'HEAD'].includes(context.request.method)) return context.next();

  if (LEGACY_CAMPUS_PATHS.has(url.pathname)) {
    return new Response(null, { status: 308, headers: { Location: `/campus/map.html${url.search}`, 'X-Robots-Tag': NOINDEX_ROBOTS } });
  }
  if (url.pathname === '/index.html' || /^\/(guide|campus)\/index\.html$/.test(url.pathname)) {
    url.pathname = url.pathname === '/index.html' ? '/' : url.pathname.replace('/index.html', '');
    return new Response(null, { status: 308, headers: { Location: `${url.pathname}${url.search}`, 'X-Robots-Tag': NOINDEX_ROBOTS } });
  }

  const route = classifyRoute(url.pathname);
  if (route.known) {
    if (url.pathname !== route.path) {
      return new Response(null, { status: 308, headers: { Location: `${route.path}${url.search}`, 'X-Robots-Tag': NOINDEX_ROBOTS } });
    }
    return appShell(context, 200);
  }

  const asset = await context.env.ASSETS.fetch(context.request);
  if (url.pathname === '/release.json' && asset.ok && asset.headers.get('Content-Type')?.includes('application/json')) {
    const response = noindexResponse(asset);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  }
  // Cover clean-URL redirects too: _headers does not apply to Functions output.
  if (STANDALONE_HTML.has(url.pathname)) {
    const isMap = url.pathname === '/campus/map.html' || url.pathname === '/campus/map';
    return noindexResponse(asset, isMap ? mapPolicy : undefined);
  }
  // Non-HTML assets are served normally. A missing asset must stay a real 404.
  if (!asset.headers.get('Content-Type')?.includes('text/html')) {
    return asset.status >= 400 ? noindexResponse(asset) : asset;
  }
  // Reject any SPA-fallback 200 for unknown URLs, even if a stale deployment
  // lacks the generated top-level 404.html. The JS NotFound UI can still load.
  return appShell(context, 404);
}
