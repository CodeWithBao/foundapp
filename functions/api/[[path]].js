import { gateway } from '../_lib/failover.js';

export async function onRequest(context) {
  const { env, request } = context;
  // Both branch aliases and immutable Pages preview deployments are subdomains.
  const preview = new URL(request.url).hostname.endsWith('.unifind-dntu.pages.dev');
  if (!preview && (!env.UNIFIND_API_MODE || env.UNIFIND_API_MODE === 'legacy')) return gateway(context);
  if (env.UNIFIND_API_MODE === 'worker' && typeof env.UNIFIND_API?.fetch === 'function') {
    try {
      return await env.UNIFIND_API.fetch(request);
    } catch {
      // An error does not prove the Worker failed before writing. Never fall back.
    }
  }
  return Response.json(
    { success: false, error: 'API_UNAVAILABLE', message: 'Dịch vụ tạm thời không khả dụng.' },
    { status: 503, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}
