import { DurableObject } from 'cloudflare:workers';
import { RegistryCore } from '../../../../functions/_lib/registry-core.js';
import { controlError } from '../../../../functions/_lib/ha-protocol.js';

export class FailoverRegistry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new RegistryCore(env, { storage: ctx.storage });
  }
  fetch(request) { return this.core.fetch(request); }
}

const publicPaths = new Set([
  '/v1/device/challenge', '/v1/device/register', '/v1/device/renew',
  '/v1/device/revoke', '/v1/device/status',
]);
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Never expose /select, /report or raw operational state by adding a generic
    // catch-all proxy here. Pages Functions access those through the DO binding.
    if (!publicPaths.has(url.pathname) || url.search || !['staging', 'production'].includes(env.FAILOVER_ENVIRONMENT)) return controlError(404, 'CONTROL_NOT_FOUND');
    if (!env.FAILOVER_REGISTRY) return controlError(503, 'CONTROL_NOT_CONFIGURED');
    const id = env.FAILOVER_REGISTRY.idFromName(`unifind-${env.FAILOVER_ENVIRONMENT}`);
    return env.FAILOVER_REGISTRY.get(id).fetch(request);
  },
};
