import { gateway } from '../_lib/failover.js';
import { isPreviewHost, previewPasswordGate, privatePreviewResponse } from '../_lib/preview-password-gate.js';

export async function onRequest(context) {
  const { env, request } = context;
  const preview = isPreviewHost(new URL(request.url).hostname);
  if (preview) {
    const response = await previewPasswordGate(request, env);
    if (response) return response;
  } else if (!env.UNIFIND_API_MODE || env.UNIFIND_API_MODE === 'legacy') {
    return gateway(context);
  }
  if (env.UNIFIND_API_MODE === 'worker' && typeof env.UNIFIND_API?.fetch === 'function') {
    try {
      if (!preview) return await env.UNIFIND_API.fetch(request);
      const headers = new Headers(request.headers);
      // UniFind auth uses its own bearer token. Do not forward the entry session.
      headers.delete('cookie');
      return privatePreviewResponse(await env.UNIFIND_API.fetch(new Request(request, { headers })));
    } catch {
      // An error does not prove the Worker failed before writing. Never fall back.
    }
  }
  return Response.json(
    { success: false, error: 'API_UNAVAILABLE', message: 'Dịch vụ tạm thời không khả dụng.' },
    { status: 503, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}
