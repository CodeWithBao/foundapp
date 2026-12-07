function jsonError(status, error, message) {
  return Response.json({ error, message }, { status, headers: { 'cache-control': 'no-store' } });
}

export async function onRequest({ request, env, params }) {
  const requestUrl = new URL(request.url);
  const path = Array.isArray(params.path) ? params.path.join('/') : (params.path || '');
  const headers = new Headers(request.headers);
  headers.delete('X-Origin-Secret');
  headers.set('X-Forwarded-Host', requestUrl.host);
  headers.set('X-Forwarded-Proto', requestUrl.protocol.slice(0, -1));
  const init = { method: request.method, headers, redirect: 'manual', duplex: 'half' };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = request.body;

  try {
    let response;
    if (env.UNIFIND_API && typeof env.UNIFIND_API.fetch === 'function') {
      // Internal service binding preserves the /api path; never retry writes against a second backend.
      response = await env.UNIFIND_API.fetch(new Request(requestUrl.href, init));
    } else {
      const origin = env.BACKEND_ORIGIN?.replace(/\/+$/, '');
      if (!origin) return jsonError(503, 'BACKEND_NOT_CONFIGURED', 'Máy chủ chưa được cấu hình.');
      if (env.ORIGIN_PROXY_SECRET) headers.set('X-Origin-Secret', env.ORIGIN_PROXY_SECRET);
      response = await fetch(`${origin}/api/${path}${requestUrl.search}`, { ...init, signal: AbortSignal.timeout(25000) });
    }
    if (response.status >= 300 && response.status < 400) {
      return jsonError(502, 'BACKEND_REDIRECT', 'Máy chủ chuyển hướng không hợp lệ.');
    }
    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete('Access-Control-Allow-Origin');
    responseHeaders.delete('Access-Control-Allow-Credentials');
    return new Response(response.body, { status: response.status, headers: responseHeaders });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return jsonError(504, 'BACKEND_TIMEOUT', 'Máy chủ phản hồi chậm. Vui lòng thử lại.');
    }
    return jsonError(502, 'PROXY_FETCH_ERROR', 'Không thể kết nối máy chủ.');
  }
}
