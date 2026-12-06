import apiClient from './apiClient';

const oneOf = (value, choices) => choices.includes(value) ? value : 'Unknown';
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const safeText = value => typeof value === 'string' && /^[a-zA-Z0-9_. :/-]{1,160}$/.test(value) && !value.includes('://') ? value : null;
const backend = (value, states) => ({
  state: oneOf(value?.state, states),
  db: oneOf(value?.db, ['Connected', 'Error', 'Unknown']),
  latency_ms: Number.isFinite(value?.latency_ms) && value.latency_ms >= 0 ? value.latency_ms : null,
  last_checked_at: timestamp(value?.last_checked_at),
  reason: safeText(value?.reason),
  build: typeof value?.build === 'string' && /^[a-fA-F0-9]{7,64}$/.test(value.build) ? value.build : null,
});

// Allowlist the public DTO: never spread a registry payload into the UI.
export function parseServerStatus(data) {
  if (data?.topology === 'worker-d1' && timestamp(data.observed_at) && data.database === 'Connected' &&
      Number.isFinite(data.latency_ms) && data.latency_ms >= 0) {
    return { topology: 'worker-d1', observed_at: timestamp(data.observed_at),
      database: { state: 'Connected' }, latency_ms: data.latency_ms };
  }
  if (!data || Object.hasOwn(data, 'topology') || !timestamp(data.observed_at) || !data.primary || !data.secondary || !data.database || !data.control) {
    const error = new Error('Dữ liệu giám sát không hợp lệ; chưa thể xác định sức khỏe máy chủ.');
    error.code = 'INVALID_SERVER_STATUS';
    throw error;
  }
  return {
    environment: ['staging', 'production'].includes(data.environment) ? data.environment : 'Unknown',
    observed_at: timestamp(data.observed_at),
    selected: ['primary', 'secondary', 'none'].includes(data.selected) ? data.selected : 'Unknown',
    last_transition: data.last_transition ? {
      at: timestamp(data.last_transition.at),
      from: ['primary', 'secondary', 'none'].includes(data.last_transition.from) ? data.last_transition.from : 'Unknown',
      to: ['primary', 'secondary', 'none'].includes(data.last_transition.to) ? data.last_transition.to : 'Unknown',
      reason: safeText(data.last_transition.reason),
    } : null,
    primary: backend(data.primary, ['Online', 'Error', 'Unknown']),
    secondary: {
      ...backend(data.secondary, ['Online', 'Offline', 'Starting', 'Unknown']),
      tunnel: oneOf(data.secondary.tunnel, ['Connected', 'Disconnected', 'Unknown']),
      registered: typeof data.secondary.registered === 'boolean' ? data.secondary.registered : null,
      lease_expires_at: timestamp(data.secondary.lease_expires_at),
    },
    database: {
      state: oneOf(data.database.state, ['Connected', 'Error', 'Unknown']),
      same_source: typeof data.database.same_source === 'boolean' ? data.database.same_source : null,
    },
    control: { state: oneOf(data.control.state, ['Online', 'Unknown']) },
  };
}

export default {
  async getStatus() {
    // Same-origin, read-only. Authorization is checked against the live account by the gateway.
    return parseServerStatus(await apiClient.get('/admin/server-status', { timeout: 12000 }));
  },
};
