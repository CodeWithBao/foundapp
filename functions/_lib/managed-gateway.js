import { controlError, jsonResponse, readBoundedJSON, validateOrigin } from './ha-protocol.js';

const infra = new Set([502, 503, 504]);
const authMarker = 'X-UniFind-Origin-Verified';
const isSafeRead = (method, path) => ['GET', 'HEAD'].includes(method) && /^v1\/(categories|locations|statistics)(\/|$)/.test(path);
function safePath(request, params) {
  const url = new URL(request.url);
  const path = Array.isArray(params.path) ? params.path.join('/') : params.path || url.pathname.replace(/^\/api\/?/, '');
  if (typeof path !== 'string' || path.startsWith('/') || /%2f|%5c|\\/i.test(path) || path.split('/').some(part => {
    try { const decoded = decodeURIComponent(part); return decoded === '.' || decoded === '..' || /[\\/]/.test(decoded); } catch { return true; }
  })) throw new Error('Invalid API path');
  return path;
}
function registryStub(env) {
  if (!env.FAILOVER_REGISTRY || !['staging', 'production'].includes(env.FAILOVER_ENVIRONMENT)) throw new Error('Missing registry');
  return env.FAILOVER_REGISTRY.get(env.FAILOVER_REGISTRY.idFromName(`unifind-${env.FAILOVER_ENVIRONMENT}`));
}
function originFor(selected, env) {
  const local = env.FAILOVER_ENVIRONMENT === 'staging' && env.FAILOVER_LOCAL_LAB === 'true';
  const primary = validateOrigin(env.PRIMARY_BACKEND || env.BACKEND_ORIGIN, { local, primary: true });
  if (selected.selected === 'primary') {
    if (selected.origin !== primary) throw new Error('Wrong primary binding');
    const secret = env.PRIMARY_ORIGIN_PROXY_SECRET || env.ORIGIN_PROXY_SECRET;
    if (typeof secret !== 'string' || secret.length < 32) throw new Error('Origin credential unavailable');
    return { label: 'primary', url: primary, secret };
  }
  if (selected.selected === 'secondary') {
    const url = validateOrigin(selected.origin, { local, quick: env.FAILOVER_ALLOW_QUICK === 'true', named: (env.FAILOVER_NAMED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean) });
    if (typeof env.SECONDARY_ORIGIN_PROXY_SECRET !== 'string' || env.SECONDARY_ORIGIN_PROXY_SECRET.length < 32) throw new Error('Origin credential unavailable');
    return { label: 'secondary', url, secret: env.SECONDARY_ORIGIN_PROXY_SECRET };
  }
  return null;
}
function forwardedClientIP(request) {
  // Only the platform-populated header is authoritative. A local Node adapter
  // cannot manufacture that trust by supplying a client header.
  if (!request.cf) return null;
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip || ip.length > 45) return null;
  if (/^[0-9a-f:]+$/i.test(ip) && ip.includes(':')) return ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip.split('.').every(x => Number(x) <= 255)) return ip;
  return null;
}
function proxyHeaders(request, backend, id) {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (/^(host|connection|content-length|transfer-encoding|keep-alive|te|trailer|upgrade|proxy-.*|forwarded|x-forwarded-.*|x-origin-secret|x-unifind-.*|cf-access-.*|cf-connecting-ip|cf-connecting-ipv6|x-real-ip)$/i.test(name)) headers.delete(name);
  }
  if (typeof backend.secret !== 'string' || backend.secret.length < 32) throw new Error('Origin credential unavailable');
  headers.set('X-Origin-Secret', backend.secret);
  headers.set('X-Request-ID', id);
  headers.set('X-Forwarded-Host', new URL(request.url).host);
  headers.set('X-Forwarded-Proto', 'https');
  const ip = forwardedClientIP(request);
  if (ip) headers.set('X-UniFind-Client-IP', ip);
  return headers;
}
function boundedBody(body, timer, controller) {
  if (!body) { clearTimeout(timer); return null; }
  const reader = body.getReader();
  return new ReadableStream({
    async pull(out) {
      try {
        const chunk = await reader.read();
        if (chunk.done) { clearTimeout(timer); reader.releaseLock(); out.close(); }
        else out.enqueue(chunk.value);
      } catch (error) { clearTimeout(timer); try { reader.releaseLock(); } catch { /* already released */ } out.error(error); }
    },
    async cancel(reason) { clearTimeout(timer); controller.abort(); try { await reader.cancel(reason); } finally { reader.releaseLock(); } },
  });
}

export function createManagedGateway({ fetcher = fetch, now = Date.now, log = console.log } = {}) {
  return async function managed(context) {
    const { request, env, params = {} } = context;
    const id = crypto.randomUUID();
    const started = now();
    const method = request.method.toUpperCase();
    const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    let path;
    try { path = safePath(request, params); }
    catch { return controlError(400, 'INVALID_PATH', 'Invalid API path.'); }
    const uploadOrImage = /^v1\/uploads(?:\/|$)/.test(path) && ['POST', 'GET', 'HEAD'].includes(method);
    const budget = uploadOrImage ? 55_000 : 3600;
    let stub;
    try { stub = registryStub(env); } catch { /* safe primary-only fallback below */ }

    const finish = (response, backend) => {
      const headers = new Headers(response.headers);
      for (const name of ['Location', 'Connection', 'Keep-Alive', 'Transfer-Encoding', 'X-Origin-Secret', authMarker, 'CF-Access-Client-Id', 'CF-Access-Client-Secret']) headers.delete(name);
      headers.set('X-Backend', backend);
      headers.set('X-Request-ID', id);
      headers.set('Cache-Control', 'private, no-store');
      log(JSON.stringify({ event: 'gateway', requestId: id, backend, status: response.status, elapsedMs: now() - started, mutation, mode: 'managed' }));
      return new Response(method === 'HEAD' ? null : response.body, { status: response.status, headers });
    };
    const unavailable = () => finish(jsonResponse(503, { error: 'BACKENDS_UNAVAILABLE', message: 'Dịch vụ tạm thời chưa sẵn sàng. Vui lòng thử lại sau.' }, { 'Retry-After': '5' }), 'none');
    const report = (backend, status, transportError = false) => {
      if (!stub) return;
      const task = stub.fetch(new Request('https://registry.internal/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ backend, status, transport_error: transportError }) })).then(response => response.body?.cancel()).catch(() => {});
      if (context.waitUntil) context.waitUntil(task);
    };
    async function controlJSON(pathname, method = 'GET', body) {
      const remaining = Math.min(3000, budget - (now() - started));
      if (!stub || remaining <= 0) throw new Error('Control budget exhausted');
      const controller = new AbortController();
      let timeout;
      const expired = new Promise((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error('Control timeout')); }, remaining); });
      try {
        return await Promise.race([(async () => {
          const response = await stub.fetch(new Request(`https://registry.internal${pathname}`, { method, headers: { 'Content-Type': 'application/json' }, signal: controller.signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
          if (!response.ok) { await response.body?.cancel(); throw new Error('Control unavailable'); }
          return readBoundedJSON(response);
        })(), expired]);
      } finally { clearTimeout(timeout); }
    }
    async function select(exclude) {
      if (stub) {
        try {
          const data = await controlJSON('/select', 'POST', exclude ? { exclude } : {});
          if (data.selected === 'none') return null;
          if (!['primary', 'secondary'].includes(data.selected)) throw new Error('Invalid selection');
          return originFor(data, env);
        } catch { log(JSON.stringify({ event: 'control_unavailable', requestId: id, fallback: 'primary_only' })); }
      }
      // A control-plane outage must not resurrect a stale backup lease.
      if (exclude === 'primary') return null;
      try {
        const local = env.FAILOVER_ENVIRONMENT === 'staging' && env.FAILOVER_LOCAL_LAB === 'true';
        return originFor({ selected: 'primary', origin: validateOrigin(env.PRIMARY_BACKEND || env.BACKEND_ORIGIN, { local, primary: true }) }, env);
      } catch { return null; }
    }
    let attempts = 0;
    async function send(backend, targetPath = path, authorizationOnly = false) {
      const remaining = budget - (now() - started);
      if (remaining <= 0) throw new Error('Proxy budget exhausted');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      let headers;
      try { headers = proxyHeaders(request, backend, id); }
      catch (error) { clearTimeout(timer); throw error; }
      const target = new URL(`/api/${targetPath}`, backend.url);
      if (!authorizationOnly) target.search = new URL(request.url).search;
      try {
        if (!authorizationOnly) attempts++;
        const response = await fetcher(target, {
          method: authorizationOnly ? 'GET' : method, headers, redirect: 'manual', signal: controller.signal,
          ...(!authorizationOnly && request.body && !['GET', 'HEAD'].includes(method) ? { body: request.body, duplex: 'half' } : {}),
        });
        const body = (authorizationOnly || method !== 'HEAD') && ![204, 205, 304].includes(response.status) ? boundedBody(response.body, timer, controller) : null;
        if (!body) clearTimeout(timer);
        return new Response(body, { status: response.status, headers: response.headers });
      } catch (error) { clearTimeout(timer); controller.abort(); throw error; }
    }
    async function normalize(response, backend) {
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        await response.body?.cancel();
        return controlError(502, 'ORIGIN_REDIRECT_BLOCKED', 'Origin redirect blocked.');
      }
      if ([401, 403].includes(response.status) && response.headers.get(authMarker) !== '1') {
        await response.body?.cancel();
        report(backend.label, 503);
        return controlError(503, 'ORIGIN_AUTH_UNAVAILABLE', 'Backend protection is temporarily unavailable; your login has not been rejected.');
      }
      if (response.ok && response.headers.get(authMarker) !== '1') {
        await response.body?.cancel();
        report(backend.label, 503);
        return controlError(503, 'ORIGIN_CONTRACT_UNAVAILABLE', 'Backend compatibility could not be verified.');
      }
      if (infra.has(response.status)) {
        await response.body?.cancel();
        return controlError(response.status, mutation ? 'MUTATION_RESULT_UNCERTAIN' : 'UPSTREAM_UNAVAILABLE', mutation ? 'Chưa xác định kết quả. Kiểm tra dữ liệu trước khi gửi lại; yêu cầu không được tự động gửi lại.' : 'Backend temporarily unavailable.');
      }
      return response;
    }

    let selected = await select();
    if (!selected) return unavailable();
    if (path === 'v1/admin/server-status') {
      if (method !== 'GET') return finish(controlError(405, 'METHOD_NOT_ALLOWED'), selected.label);
      if (!stub) return finish(controlError(503, 'CONTROL_UNAVAILABLE'), selected.label);
      try {
        const authorization = await send(selected, 'v1/admin/failover/authorize', true);
        if (authorization.headers.get(authMarker) !== '1') { await authorization.body?.cancel(); return finish(controlError(503, 'ORIGIN_AUTH_UNAVAILABLE'), selected.label); }
        if (!authorization.ok) return finish(await normalize(authorization, selected), selected.label);
        const result = await readBoundedJSON(authorization);
        if (result.data?.authorized !== true || result.data?.permission !== 'system.configure') return finish(controlError(503, 'AUTHORIZATION_CONTRACT_INVALID'), selected.label);
        return finish(jsonResponse(200, { success: true, data: await controlJSON('/status') }), selected.label);
      } catch { return finish(controlError(503, 'CONTROL_UNAVAILABLE'), selected.label); }
    }
    try {
      let response = await send(selected);
      if (infra.has(response.status)) report(selected.label, response.status);
      if (isSafeRead(method, path) && infra.has(response.status)) {
        const other = await select(selected.label);
        if (other && other.label !== selected.label) {
          await response.body?.cancel();
          selected = other;
          response = await send(selected);
        }
      }
      return finish(await normalize(response, selected), selected.label);
    } catch {
      report(selected.label, 504, true);
      if (isSafeRead(method, path) && attempts < 2) {
        const other = await select(selected.label);
        if (other && other.label !== selected.label) {
          selected = other;
          try { return finish(await normalize(await send(selected), selected), selected.label); } catch { report(selected.label, 504, true); }
        }
      }
      return finish(controlError(504, mutation ? 'MUTATION_RESULT_UNCERTAIN' : 'PROXY_FETCH_ERROR', mutation ? 'Chưa xác định kết quả. Kiểm tra dữ liệu trước khi gửi lại; yêu cầu không được tự động gửi lại.' : 'Backend request failed or timed out.'), selected.label);
    }
  };
}
