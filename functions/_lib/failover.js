import { createManagedGateway } from './managed-gateway.js';

// Legacy fixed-origin compatibility. Managed mode coordinates leases in a DO.
const infra = new Set([502, 503, 504]);
const json = (status, error, message) => new Response(JSON.stringify({ error, message }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
function origin(value, allowLocal) {
  const u = new URL(value);
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/' || (u.protocol !== 'https:' && !(allowLocal && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname)))) throw new Error('Invalid origin');
  return u.origin;
}
export function createGateway({ fetcher = fetch, now = Date.now, log = console.log } = {}) {
  const cache = new Map();
  const managed = createManagedGateway({ fetcher, now, log });
  async function ready(backend, force = false) {
    let s = cache.get(backend.url);
    if (!force && s && now() < s.until) return s.ok;
    if (s?.pending) return s.pending;
    s ||= { ok: false, successes: 0, until: 0 };
    s.pending = (async () => {
      let ok = false;
      try {
        const r = await fetcher(`${backend.url}/api/ready`, { headers: backend.headers, redirect: 'manual', signal: AbortSignal.timeout(400) });
        const data = await r.json();
        ok = r.status === 200 && data.status === 'ok' && data.db === 'ok';
      } catch { /* readiness fails closed */ }
      s.successes = ok ? s.successes + 1 : 0;
      s.ok = ok;
      s.until = now() + (ok ? 1000 : 1500);
      s.pending = null;
      return ok;
    })();
    cache.set(backend.url, s);
    return s.pending;
  }
  return async function gateway(context) {
    const { request, env, params = {} } = context;
    if (env.FAILOVER_MODE === 'managed' || env.FAILOVER_REGISTRY) return managed(context);
    const id = crypto.randomUUID();
    let backends;
    try {
      const primary = env.PRIMARY_BACKEND || env.BACKEND_ORIGIN;
      if (!primary) return json(500, 'BACKEND_ORIGIN_NOT_CONFIGURED', 'Backend is not configured.');
      backends = [primary, env.SECONDARY_BACKEND].filter(Boolean).map((value, i) => {
        const prefix = i ? 'SECONDARY' : 'PRIMARY';
        const headers = new Headers();
        const secret = env[`${prefix}_ORIGIN_PROXY_SECRET`] || env.ORIGIN_PROXY_SECRET;
        if (secret) headers.set('X-Origin-Secret', secret);
        const client = env[`${prefix}_ACCESS_CLIENT_ID`];
        const accessSecret = env[`${prefix}_ACCESS_CLIENT_SECRET`];
        if (!!client !== !!accessSecret) throw new Error('Incomplete Access credentials');
        if (client) { headers.set('CF-Access-Client-Id', client); headers.set('CF-Access-Client-Secret', accessSecret); }
        return { url: origin(value, env.FAILOVER_LOCAL_LAB === 'true'), label: i ? 'secondary' : 'primary', headers };
      });
    } catch { return json(500, 'PROXY_CONFIG_ERROR', 'Invalid backend configuration.'); }
    const input = new URL(request.url);
    const path = Array.isArray(params.path) ? params.path.join('/') : (params.path || input.pathname.replace(/^\/api\//, ''));
    // Never allow normalization to escape /api, even with encoded dot/slash segments.
    if (path.split('/').some(p => { try { return /[.\\/]/.test(decodeURIComponent(p)) && ['.', '..'].includes(decodeURIComponent(p).replaceAll('\\', '/')); } catch { return true; } }) || /%2f|%5c|\\/i.test(path)) return json(400, 'INVALID_PATH', 'Invalid API path.');
    const method = request.method.toUpperCase();
    const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    // Item detail GET increments views: do not replay it. Other routes opt in explicitly.
    const retryable = ['GET', 'HEAD'].includes(method) && /^v1\/(categories|locations|statistics)(\/|$)/.test(path);
    const started = now();
    let selected = backends[0];
    // Legacy single-origin config remains usable without the new readiness endpoint.
    if (env.PRIMARY_BACKEND || backends.length > 1) {
      const primaryOK = await ready(backends[0]);
      if (!primaryOK) {
        if (!backends[1] || !await ready(backends[1])) return finish(json(503, 'BACKENDS_UNAVAILABLE', 'Dịch vụ tạm thời không sẵn sàng.'), 'none');
        selected = backends[1];
      } else if (cache.get(backends[0].url)?.successes < 2 && backends[1] && cache.get(backends[1].url)?.ok && await ready(backends[1])) selected = backends[1];
    }
    let attempts = 0;
    async function send(b) {
      attempts++;
      const headers = new Headers(request.headers);
      for (const key of [...headers.keys()]) if (/^(host|connection|content-length|transfer-encoding|keep-alive|te|trailer|upgrade|proxy-.*|forwarded|x-forwarded-.*|x-origin-secret|x-unifind-.*|cf-access-.*|cf-connecting-ip|x-real-ip)$/i.test(key)) headers.delete(key);
      for (const [k, v] of b.headers) headers.set(k, v);
      headers.set('X-Forwarded-Host', input.host);
      headers.set('X-Forwarded-Proto', input.protocol.slice(0, -1));
      headers.set('X-Request-ID', id);
      const target = new URL(`/api/${path}`, b.url);
      if (!target.pathname.startsWith('/api/')) throw new Error('Invalid path');
      target.search = input.search;
      const upload = method === 'POST' && /^v1\/uploads(?:\/|$)/.test(path);
      const budget = upload ? 55000 : 3600;
      const remaining = budget - (now() - started);
      if (remaining <= 0) throw new Error('Budget exhausted');
      const signal = AbortSignal.timeout(Math.max(1, Math.min(retryable ? 1300 : budget, remaining)));
      const response = await fetcher(target, { method, headers, redirect: 'manual', signal, ...(request.body && !['GET', 'HEAD'].includes(method) ? { body: request.body, duplex: 'half' } : {}) });
      // Await the origin body while its abort signal is active, not just headers.
      const body = method === 'HEAD' || [204, 205, 304].includes(response.status) ? null : await response.arrayBuffer();
      return new Response(body, { status: response.status, headers: response.headers });
    }
    function finish(response, label) {
      const headers = new Headers(response.headers);
      headers.set('X-Backend', label);
      headers.set('X-Request-ID', id);
      // Redirects must not expose private origin locations to the browser.
      headers.delete('Location');
      log(JSON.stringify({ event: 'gateway', requestId: id, backend: label, status: response.status, elapsedMs: now() - started, mutation }));
      return new Response(method === 'HEAD' ? null : response.body, { status: response.status, headers });
    }
    try {
      let response = await send(selected);
      if (infra.has(response.status)) cache.set(selected.url, { ok: false, successes: 0, until: now() + 1500 });
      if (response.status >= 300 && response.status < 400 && response.status !== 304) { await response.body?.cancel(); return finish(json(502, 'ORIGIN_REDIRECT_BLOCKED', 'Origin redirect blocked.'), selected.label); }
      if (retryable && infra.has(response.status) && selected === backends[0] && backends[1] && await ready(backends[1])) {
        await response.body?.cancel();
        selected = backends[1];
        response = await send(selected);
      }
      if (response.status >= 300 && response.status < 400 && response.status !== 304) { await response.body?.cancel(); return finish(json(502, 'ORIGIN_REDIRECT_BLOCKED', 'Origin redirect blocked.'), selected.label); }
      return finish(response, selected.label);
    } catch {
      cache.set(selected.url, { ok: false, successes: 0, until: now() + 1500 });
      // A streamed mutation is sent exactly once, regardless of idempotency headers.
      if (retryable && attempts === 1 && selected === backends[0] && backends[1] && await ready(backends[1])) {
        selected = backends[1];
        try {
          const r = await send(selected);
          if (r.status < 300 || r.status >= 400 || r.status === 304) return finish(r, selected.label);
          await r.body?.cancel();
          return finish(json(502, 'ORIGIN_REDIRECT_BLOCKED', 'Origin redirect blocked.'), selected.label);
        } catch { /* exhausted */ }
      }
      return finish(json(504, mutation ? 'MUTATION_RESULT_UNCERTAIN' : 'PROXY_FETCH_ERROR', mutation ? 'Chưa xác định kết quả. Kiểm tra dữ liệu trước khi gửi lại; yêu cầu không được tự động gửi lại.' : 'Backend request failed or timed out.'), selected.label);
    }
  };
}
export const gateway = createGateway();
