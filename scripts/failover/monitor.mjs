// No URLs, request query strings, authorization or response bodies in output.
const target = process.env.FAILOVER_MONITOR_URL;
if (!target) throw new Error('FAILOVER_MONITOR_URL required');
const url = new URL(target);
if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid monitor target');
try {
  const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(4500) });
  const data = await r.json();
  const ready = r.status === 200 && data.status === 'ok' && data.db === 'ok';
  console.log(JSON.stringify({ event: 'readiness_monitor', ready, status: r.status, backend: ['primary', 'secondary', 'none'].includes(r.headers.get('X-Backend')) ? r.headers.get('X-Backend') : 'unknown', requestId: r.headers.get('X-Request-ID') }));
  if (!ready) process.exitCode = 1;
} catch { console.log(JSON.stringify({ event: 'readiness_monitor', ready: false, status: 0 })); process.exitCode = 1; }
