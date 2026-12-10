const VALID_PATHS = new Set(['', 'items', 'claims', 'handovers', 'tickets']);

function notFound() {
  return new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export async function onRequest({ request, env, params }) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
    });
  }

  const path = Array.isArray(params.path) ? params.path.join('/') : (params.path || '');
  const parts = path.split('/').filter(Boolean);
  const valid = VALID_PATHS.has(path) || (parts.length === 2 && parts[0] === 'claims' && /^\d+$/.test(parts[1]));
  if (!valid || !env.ASSETS || typeof env.ASSETS.fetch !== 'function') return notFound();

  const shellUrl = new URL('/staff/index.html', request.url);
  return env.ASSETS.fetch(new Request(shellUrl, request));
}
