function notFound() {
  return new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function unavailable() {
  return new Response('Item service unavailable', {
    status: 503,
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
  const itemId = path.split('/')[0];
  if (!/^\d+$/.test(itemId)) return notFound();
  if (!env.UNIFIND_API || typeof env.UNIFIND_API.fetch !== 'function') return unavailable();

  const itemUrl = new URL(`/api/v1/items/${itemId}`, request.url);
  const response = await env.UNIFIND_API.fetch(new Request(itemUrl, {
    method: 'GET',
    headers: request.headers,
    redirect: 'manual',
  }));

  if (response.status === 404) return notFound();
  if (!response.ok) return unavailable();

  const shellUrl = new URL('/items/index.html', request.url);
  return env.ASSETS.fetch(new Request(shellUrl, request));
}
