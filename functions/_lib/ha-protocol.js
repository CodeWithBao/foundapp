export const HA_PROTOCOL = 'unifind-ha-v1';
export const ACCOUNT_POLICY = 'rbac-v1';
export const API_CONTRACT = 'unifind-v1';
export const SCHEMA_CONTRACT = 'unifind-schema-ha-v1';
export const LEASE_MS = 90_000;
export const DRAIN_MS = 65_000;
export const MAX_CONTROL_BODY = 8 * 1024;
const encoder = new TextEncoder();
const readyFields = ['status', 'db', 'schema', 'source_id', 'auth_fingerprint', 'build', 'account_policy', 'api_contract', 'schema_contract'];
const registrationFields = ['environment', 'device_id', 'instance_id', 'nonce', 'origin', 'build', 'database_id', 'auth_fingerprint', 'account_policy', 'api_contract', 'schema_contract'];
const leaseFields = ['environment', 'device_id', 'instance_id', 'nonce', 'lease_id', 'generation', 'origin'];

export function jsonResponse(status, data, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store', ...headers } });
}
export function controlError(status, code, message = 'Failover control request could not be completed.') {
  return jsonResponse(status, { error: code, message });
}
export function canonicalReady(nonce, value) {
  return ['unifind-ready-v1', nonce, ...readyFields.map(key => value[key] ?? '')].join('\n');
}
export function canonicalRegistration(value) {
  return ['unifind-register-v1', ...registrationFields.map(key => value[key] ?? '')].join('\n');
}
export function canonicalLease(operation, value) {
  if (!['renew', 'revoke'].includes(operation)) throw new Error('Unsupported lease operation');
  return [`unifind-${operation}-v1`, ...leaseFields.map(key => value[key] ?? '')].join('\n');
}
function hex(bytes) { return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join(''); }
function unhex(value) { return Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16)); }
export async function sha256Hex(value) { return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value))); }
async function hmacKey(secret, usage) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}
export async function hmacHex(secret, value) {
  return hex(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), encoder.encode(value)));
}
export async function verifyHmac(secret, value, signature) {
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return false;
  return crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), unhex(signature), encoder.encode(value));
}
export function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}
export function nonce() { return crypto.randomUUID().replaceAll('-', ''); }
export function validInstance(value) { return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value); }
export function validBuild(value) { return typeof value === 'string' && /^[a-f0-9]{7,64}$/.test(value); }
export function validSource(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{16,128}$/.test(value); }
export function validDigest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }

export function validateOrigin(value, { local = false, quick = false, named = [], primary = false } = {}) {
  if (typeof value !== 'string' || value.length > 255) throw new Error('Invalid origin');
  const url = new URL(value);
  const localHost = ['127.0.0.1', 'localhost', 'host.docker.internal'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (value !== url.origin && value !== `${url.origin}/`)) throw new Error('Invalid origin');
  if (local && localHost && url.protocol === 'http:') return url.origin;
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.hostname.endsWith('.')) throw new Error('HTTPS origin required');
  if (!primary && !named.includes(url.hostname) && !(quick && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/.test(url.hostname))) throw new Error('Unapproved tunnel hostname');
  return url.origin;
}

export async function readBoundedJSON(input, maxBytes = MAX_CONTROL_BODY) {
  const contentLength = Number(input.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new Error('Body too large');
  const reader = input.body?.getReader();
  if (!reader) throw new Error('JSON body required');
  let length = 0;
  const chunks = [];
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.byteLength;
      if (length > maxBytes) { await reader.cancel(); throw new Error('Body too large'); }
      chunks.push(result.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('JSON object required');
  return value;
}

export function expectedConfig(env) {
  const environment = env.FAILOVER_ENVIRONMENT;
  if (!['staging', 'production'].includes(environment) || (environment === 'production' && env.FAILOVER_PRODUCTION_ENABLED !== 'true')) throw new Error('Environment is not activated');
  const local = environment === 'staging' && env.FAILOVER_LOCAL_LAB === 'true';
  const named = (env.FAILOVER_NAMED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (named.some(host => !/^[a-z0-9.-]+$/.test(host) || host.endsWith('.'))) throw new Error('Invalid named host configuration');
  if (!validSource(env.FAILOVER_DATABASE_ID) || !validBuild(env.FAILOVER_EXPECTED_BUILD) || !validDigest(env.FAILOVER_AUTH_FINGERPRINT)) throw new Error('Compatibility metadata required');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(env.FAILOVER_DEVICE_ID || '') || !validDigest(env.FAILOVER_DEVICE_TOKEN_HASH) || !Number.isFinite(Date.parse(env.FAILOVER_DEVICE_TOKEN_EXPIRES_AT || ''))) throw new Error('Device credential configuration required');
  for (const name of ['PRIMARY_ORIGIN_PROXY_SECRET', 'SECONDARY_ORIGIN_PROXY_SECRET']) if (typeof env[name] !== 'string' || env[name].length < 32) throw new Error('Origin credential configuration required');
  return {
    environment, local, named, quick: env.FAILOVER_ALLOW_QUICK === 'true',
    primary: validateOrigin(env.PRIMARY_BACKEND, { local, primary: true }),
    source: env.FAILOVER_DATABASE_ID, build: env.FAILOVER_EXPECTED_BUILD, fingerprint: env.FAILOVER_AUTH_FINGERPRINT,
    device: env.FAILOVER_DEVICE_ID, deviceHash: env.FAILOVER_DEVICE_TOKEN_HASH, deviceExpires: Date.parse(env.FAILOVER_DEVICE_TOKEN_EXPIRES_AT),
    primarySecret: env.PRIMARY_ORIGIN_PROXY_SECRET, secondarySecret: env.SECONDARY_ORIGIN_PROXY_SECRET,
  };
}
