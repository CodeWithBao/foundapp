// Unit-only fixtures. No sockets, real upstream fetches, environment reads, or deployment bindings.
import assert from 'node:assert/strict';
import { RegistryCore } from '../../functions/_lib/registry-core.js';
import { ACCOUNT_POLICY, API_CONTRACT, SCHEMA_CONTRACT, HA_PROTOCOL, canonicalReady, canonicalRegistration, canonicalLease, hmacHex, sha256Hex } from '../../functions/_lib/ha-protocol.js';

export class CloneMapStorage {
  values = new Map();
  failGet = false;
  failPut = false;
  async get(key) { if (this.failGet) throw new Error('test storage read failure'); return structuredClone(this.values.get(key)); }
  async put(key, value) { if (this.failPut) throw new Error('test storage write failure'); this.values.set(key, structuredClone(value)); }
}
export async function fixture() {
  const token = `unit_${crypto.randomUUID().replaceAll('-', '')}`;
  const env = {
    FAILOVER_ENVIRONMENT: 'staging', FAILOVER_ALLOW_QUICK: 'true', FAILOVER_DEVICE_ID: `unit-${crypto.randomUUID()}`,
    FAILOVER_DEVICE_TOKEN_HASH: await sha256Hex(token), FAILOVER_DEVICE_TOKEN_EXPIRES_AT: '2031-01-01T00:00:00Z',
    PRIMARY_BACKEND: 'https://primary.unit.test', PRIMARY_ORIGIN_PROXY_SECRET: `primary-unit-${crypto.randomUUID()}`,
    SECONDARY_ORIGIN_PROXY_SECRET: `secondary-unit-${crypto.randomUUID()}`, FAILOVER_DATABASE_ID: 'unit-account-source-123456',
    FAILOVER_EXPECTED_BUILD: 'abcdef1234567', FAILOVER_AUTH_FINGERPRINT: 'a'.repeat(64),
  };
  const clock = { value: Date.parse('2030-01-01T00:00:00Z'), advance(ms) { this.value += ms; } };
  const storage = new CloneMapStorage();
  const calls = [], logs = [];
  const modes = { primary: {}, secondary: {} };
  const backup = 'https://unit-backup.trycloudflare.com';
  const f = { token, env, clock, storage, calls, logs, modes, backup, instance: crypto.randomUUID() };
  f.ready = async (url, init) => {
    const label = new URL(url).origin === env.PRIMARY_BACKEND ? 'primary' : 'secondary';
    const mode = modes[label];
    if (mode.throw) throw new Error('unit upstream failure');
    const data = {
      ha_protocol: HA_PROTOCOL, status: 'ok', db: 'ok', schema: 'ok', source_id: env.FAILOVER_DATABASE_ID,
      auth_fingerprint: env.FAILOVER_AUTH_FINGERPRINT, build: env.FAILOVER_EXPECTED_BUILD,
      account_policy: ACCOUNT_POLICY, api_contract: API_CONTRACT, schema_contract: SCHEMA_CONTRACT, ...mode.data,
    };
    const secret = label === 'primary' ? env.PRIMARY_ORIGIN_PROXY_SECRET : env.SECONDARY_ORIGIN_PROXY_SECRET;
    data.proof = mode.proof ?? await hmacHex(secret, canonicalReady(mode.nonce ?? init.headers['X-Gateway-Challenge'], data));
    return new Response(JSON.stringify(data), { status: mode.status ?? 200, headers: { 'Content-Type': 'application/json', ...mode.headers } });
  };
  f.core = new RegistryCore(env, { storage, now: () => clock.value, log: line => logs.push(line), fetcher: async (url, init) => { calls.push({ url: String(url), init }); return f.ready(url, init); } });
  f.internal = (path, body, method = body === undefined ? 'GET' : 'POST') => f.core.fetch(new Request(`https://registry.unit.test${path}`, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }));
  f.device = (path, body, credential = token) => f.core.fetch(new Request(`https://registry.unit.test/v1/device/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  f.scope = () => ({ environment: env.FAILOVER_ENVIRONMENT, device_id: env.FAILOVER_DEVICE_ID, instance_id: f.instance });
  f.challenge = async (operation = 'register', overrides = {}) => {
    const response = await f.device('challenge', { ...f.scope(), operation, ...overrides });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).nonce;
  };
  f.registration = async (overrides = {}) => {
    const body = { ...f.scope(), nonce: await f.challenge(), origin: backup, build: env.FAILOVER_EXPECTED_BUILD, database_id: env.FAILOVER_DATABASE_ID, auth_fingerprint: env.FAILOVER_AUTH_FINGERPRINT, account_policy: ACCOUNT_POLICY, api_contract: API_CONTRACT, schema_contract: SCHEMA_CONTRACT, ...overrides };
    body.proof = await hmacHex(env.SECONDARY_ORIGIN_PROXY_SECRET, canonicalRegistration(body));
    return body;
  };
  f.register = async () => {
    const response = await f.device('register', await f.registration());
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  f.leaseBody = async (operation, lease, overrides = {}) => {
    const body = { ...f.scope(), nonce: await f.challenge(operation), origin: backup, lease_id: lease.lease_id, generation: lease.generation, ...overrides };
    body.proof = await hmacHex(env.SECONDARY_ORIGIN_PROXY_SECRET, canonicalLease(operation, body));
    return body;
  };
  return f;
}
export const verifiedResponse = (status = 200, data = {}, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'X-UniFind-Origin-Verified': '1', ...headers } });
export function gatewayContext(env, path = 'v1/categories', method = 'GET', headers = {}) {
  return { env, params: { path: path.split('/') }, request: new Request(`https://pages.unit.test/api/${path}`, { method, headers, ...(!['GET', 'HEAD'].includes(method) ? { body: '{}' } : {}) }), waitUntil(task) { this.tasks.push(task); }, tasks: [] };
}
export function mockBinding(handler) {
  const calls = [];
  return { calls, idFromName(name) { assert.equal(name, 'unifind-staging'); return name; }, get() { return { fetch: async request => { const path = new URL(request.url).pathname; const body = request.method === 'POST' ? await request.json() : undefined; calls.push({ path, body }); return handler(path, body, request); } }; } };
}
export function actualCoreBinding(core) {
  return { idFromName(name) { assert.equal(name, 'unifind-staging'); return name; }, get() { return { fetch: request => core.fetch(request) }; } };
}
export async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
