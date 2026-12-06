import {
  ACCOUNT_POLICY, API_CONTRACT, SCHEMA_CONTRACT, HA_PROTOCOL, LEASE_MS, DRAIN_MS,
  canonicalReady, canonicalRegistration, canonicalLease, constantEqual, controlError,
  expectedConfig, jsonResponse, nonce, readBoundedJSON, sha256Hex, validInstance,
  validateOrigin, verifyHmac,
} from './ha-protocol.js';

const infra = new Set([502, 503, 504]);
const at = value => value ? new Date(value).toISOString() : null;
const probeState = () => ({ ok: false, verified: false, checkedAt: 0, nextAt: 0, successes: 0, healthySince: 0, failures: 0, latency: null, reason: 'not_checked', metadata: {} });
function reject(status, code) { throw Object.assign(new Error(code), { status, code }); }

// One object per deployment environment. Only operational metadata is stored here,
// never application users, bearer tokens, SQL credentials or origin secrets.
export class RegistryCore {
  constructor(env, { storage, fetcher = fetch, now = Date.now, log = console.log, probeTimeout = 1500 } = {}) {
    this.env = env;
    this.storage = storage;
    this.fetcher = fetcher;
    this.now = now;
    this.log = log;
    this.probeTimeout = probeTimeout;
    this.queue = Promise.resolve();
    this.requests = { start: 0, count: 0 };
  }

  fetch(request) {
    const result = this.queue.then(() => this.dispatch(request));
    this.queue = result.catch(() => {});
    return result;
  }

  async load() {
    this.config = expectedConfig(this.env);
    if (this.storageFailed) reject(503, 'CONTROL_STORAGE_UNAVAILABLE');
    if (this.state) return;
    const saved = await this.storage.get('state');
    if (saved && (saved.version !== 1 || saved.environment !== this.config.environment)) reject(503, 'CONTROL_STATE_INCOMPATIBLE');
    this.state = saved || {
      version: 1, environment: this.config.environment, generation: 0, lease: null,
      nonces: {}, primary: probeState(), secondary: probeState(), selected: 'none',
      lastTransition: null, transitions: [], configuration: '',
    };
    const revision = await sha256Hex([
      this.config.primary, this.config.source, this.config.build, this.config.fingerprint,
      this.config.deviceHash, this.config.primarySecret, this.config.secondarySecret,
    ].join('\n'));
    if (this.state.configuration !== revision) {
      this.state.configuration = revision;
      this.state.primary = probeState();
      this.state.secondary = probeState();
      this.state.nonces = {};
      if (this.state.lease) this.state.lease.revokedAt = this.now();
      this.transition('none', 'configuration_changed');
      await this.persist();
    }
  }

  async persist() {
    try { await this.storage.put('state', this.state); }
    catch { this.storageFailed = true; reject(503, 'CONTROL_STORAGE_UNAVAILABLE'); }
  }

  async dispatch(request) {
    try {
      await this.load();
      const url = new URL(request.url);
      const path = url.pathname;
      if (url.search) reject(400, 'CONTROL_QUERY_NOT_ALLOWED');
      if (path.startsWith('/v1/device/')) {
        await this.authorizeDevice(request);
        this.limitDevice();
        if (path === '/v1/device/status' && request.method === 'GET') {
          await this.refresh();
          return jsonResponse(200, this.status());
        }
        if (request.method !== 'POST') reject(405, 'METHOD_NOT_ALLOWED');
        if (!request.headers.get('Content-Type')?.includes('application/json')) reject(415, 'JSON_CONTENT_TYPE_REQUIRED');
        let body;
        try { body = await readBoundedJSON(request); } catch { reject(400, 'INVALID_CONTROL_BODY'); }
        this.validateDeviceBody(body);
        if (path === '/v1/device/challenge') return await this.challenge(body);
        if (path === '/v1/device/register') return await this.register(body);
        if (path === '/v1/device/renew') return await this.changeLease('renew', body);
        if (path === '/v1/device/revoke') return await this.changeLease('revoke', body);
        reject(404, 'CONTROL_NOT_FOUND');
      }
      // These paths are reachable by the internal namespace binding only. The
      // public Worker entrypoint never forwards them, including encoded variants.
      if (path === '/select' && request.method === 'POST') {
        const body = await readBoundedJSON(request);
        if (body.exclude && !['primary', 'secondary'].includes(body.exclude)) reject(400, 'INVALID_EXCLUSION');
        await this.refresh();
        const selected = this.choose(body.exclude);
        return jsonResponse(200, {
          selected: selected.label, origin: selected.origin, reason: selected.reason,
          generation: this.state.lease?.generation || 0,
        });
      }
      if (path === '/status' && request.method === 'GET') {
        await this.refresh();
        return jsonResponse(200, this.status());
      }
      if (path === '/report' && request.method === 'POST') {
        const body = await readBoundedJSON(request);
        if (!['primary', 'secondary'].includes(body.backend)) reject(400, 'INVALID_BACKEND');
        if (body.transport_error === true || infra.has(body.status)) {
          const p = this.state[body.backend];
          p.failures++;
          if (p.failures >= 2 || body.transport_error === true) {
            p.ok = false;
            p.successes = 0;
            p.healthySince = 0;
            p.nextAt = this.now() + 5000;
            p.reason = 'infrastructure_failure';
          }
          await this.persist();
        }
        return new Response(null, { status: 204 });
      }
      reject(404, 'CONTROL_NOT_FOUND');
    } catch (error) {
      const status = error.status || 503;
      const code = error.code || 'CONTROL_UNAVAILABLE';
      this.log(JSON.stringify({ event: 'failover_control_error', status, code }));
      return controlError(status, code);
    }
  }

  async authorizeDevice(request) {
    const token = request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/)?.[1];
    if (!token || this.now() >= this.config.deviceExpires || !constantEqual(await sha256Hex(token), this.config.deviceHash)) reject(401, 'DEVICE_CREDENTIAL_INVALID');
  }

  limitDevice() {
    if (this.now() - this.requests.start >= 60_000) this.requests = { start: this.now(), count: 0 };
    if (++this.requests.count > 30) reject(429, 'DEVICE_RATE_LIMITED');
  }

  validateDeviceBody(body) {
    if (body.environment !== this.config.environment || body.device_id !== this.config.device || !validInstance(body.instance_id)) reject(403, 'DEVICE_SCOPE_MISMATCH');
  }

  async challenge(body) {
    if (!['register', 'renew', 'revoke'].includes(body.operation)) reject(400, 'INVALID_OPERATION');
    const now = this.now();
    for (const [key, value] of Object.entries(this.state.nonces)) if (value.expires <= now) delete this.state.nonces[key];
    if (Object.keys(this.state.nonces).length >= 12) reject(429, 'TOO_MANY_CHALLENGES');
    const value = nonce();
    this.state.nonces[value] = { operation: body.operation, instance: body.instance_id, expires: now + 60_000 };
    await this.persist();
    return jsonResponse(200, { nonce: value, expires_at: at(now + 60_000), server_time: at(now) });
  }

  takeChallenge(body, operation) {
    const entry = typeof body.nonce === 'string' && this.state.nonces[body.nonce];
    if (!entry || entry.expires <= this.now() || entry.operation !== operation || entry.instance !== body.instance_id) reject(409, 'CHALLENGE_INVALID_OR_USED');
    delete this.state.nonces[body.nonce];
  }

  validateCompatibility(body) {
    if (body.build !== this.config.build || body.database_id !== this.config.source || body.auth_fingerprint !== this.config.fingerprint || body.account_policy !== ACCOUNT_POLICY || body.api_contract !== API_CONTRACT || body.schema_contract !== SCHEMA_CONTRACT) reject(409, 'BACKEND_COMPATIBILITY_MISMATCH');
  }

  async register(body) {
    let origin;
    try { origin = validateOrigin(body.origin, { local: this.config.local, quick: this.config.quick, named: this.config.named }); }
    catch { reject(400, 'INVALID_TUNNEL_ORIGIN'); }
    if (body.origin !== origin) reject(400, 'NON_CANONICAL_ORIGIN');
    this.validateCompatibility(body);
    // Do not disclose an origin secret to a URL authenticated only by the weaker
    // enrollment credential. The protected operator signs the exact destination.
    if (!await verifyHmac(this.config.secondarySecret, canonicalRegistration(body), body.proof)) reject(403, 'REGISTRATION_PROOF_INVALID');
    this.takeChallenge(body, 'register');
    await this.persist();
    const p = await this.probe(origin, this.config.secondarySecret);
    this.state.secondary = p;
    if (!p.ok) { await this.persist(); reject(409, 'BACKUP_NOT_READY'); }
    const now = this.now();
    this.state.lease = {
      id: crypto.randomUUID(), generation: ++this.state.generation, instance: body.instance_id,
      origin, createdAt: now, expiresAt: Math.min(now + LEASE_MS, this.config.deviceExpires),
      revokedAt: null, build: body.build, source: body.database_id, fingerprint: body.auth_fingerprint,
    };
    await this.persist();
    this.log(JSON.stringify({ event: 'backup_registered', environment: this.config.environment, generation: this.state.generation }));
    return jsonResponse(200, this.leaseAcknowledgement());
  }

  async changeLease(operation, body) {
    if (!Number.isSafeInteger(body.generation) || body.generation < 1 || !validInstance(body.lease_id) || typeof body.origin !== 'string') reject(400, 'INVALID_LEASE');
    if (!await verifyHmac(this.config.secondarySecret, canonicalLease(operation, body), body.proof)) reject(403, 'LEASE_PROOF_INVALID');
    const lease = this.state.lease;
    if (!lease || lease.id !== body.lease_id || lease.generation !== body.generation || lease.instance !== body.instance_id || lease.origin !== body.origin) reject(409, 'STALE_LEASE_GENERATION');
    this.takeChallenge(body, operation);
    await this.persist();
    if (operation === 'revoke') {
      if (!lease.revokedAt) lease.revokedAt = this.now();
      this.state.secondary.ok = false;
      this.state.secondary.reason = 'lease_revoked';
      if (this.state.selected === 'secondary') this.transition(this.state.primary.ok ? 'primary' : 'none', 'backup_revoked');
      await this.persist();
      this.log(JSON.stringify({ event: 'backup_revoked', environment: this.config.environment, generation: lease.generation }));
      return jsonResponse(200, { state: 'DRAINING', revoked_at: at(lease.revokedAt), drain_until: at(lease.revokedAt + DRAIN_MS), generation: lease.generation, server_time: at(this.now()) });
    }
    if (!this.activeLease()) reject(409, 'LEASE_EXPIRED_OR_REVOKED');
    const p = await this.probe(lease.origin, this.config.secondarySecret, this.state.secondary);
    this.state.secondary = p;
    if (!p.ok) { await this.persist(); reject(409, 'BACKUP_NOT_READY'); }
    lease.expiresAt = Math.min(this.now() + LEASE_MS, this.config.deviceExpires);
    await this.persist();
    return jsonResponse(200, this.leaseAcknowledgement());
  }

  activeLease() {
    const lease = this.state.lease;
    return Boolean(lease && !lease.revokedAt && lease.expiresAt > this.now() && this.config.deviceExpires > this.now() && lease.build === this.config.build && lease.source === this.config.source && lease.fingerprint === this.config.fingerprint);
  }

  leaseAcknowledgement() {
    const lease = this.state.lease;
    return { state: 'READY', lease_id: lease.id, generation: lease.generation, expires_at: at(lease.expiresAt), renew_after_seconds: 20, server_time: at(this.now()) };
  }

  async probe(origin, secret, previous = probeState()) {
    const started = this.now();
    const result = { ...previous, ok: false, verified: false, checkedAt: started, latency: null, metadata: {} };
    const challenge = nonce();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.probeTimeout);
    let abort;
    const aborted = new Promise((_, rejectPromise) => {
      abort = () => rejectPromise(new Error('Probe timeout'));
      controller.signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const response = await Promise.race([
        this.fetcher(`${origin}/api/ready`, { redirect: 'manual', headers: { 'X-Origin-Secret': secret, 'X-Gateway-Challenge': challenge, Accept: 'application/json' }, signal: controller.signal }),
        aborted,
      ]);
      if (![200, 503].includes(response.status) || !response.headers.get('Content-Type')?.includes('application/json')) throw new Error('Unexpected readiness response');
      const data = await Promise.race([readBoundedJSON(response), aborted]);
      if (data.ha_protocol !== HA_PROTOCOL || !await verifyHmac(secret, canonicalReady(challenge, data), data.proof)) throw new Error('Invalid readiness proof');
      result.verified = true;
      result.metadata = {
        source: typeof data.source_id === 'string' ? data.source_id : '',
        fingerprint: typeof data.auth_fingerprint === 'string' ? data.auth_fingerprint : '',
        build: typeof data.build === 'string' ? data.build : '', db: data.db, schema: data.schema,
      };
      if (response.status !== 200 || data.status !== 'ok' || data.db !== 'ok' || data.schema !== 'ok') {
        result.reason = data.db !== 'ok' ? 'database_unavailable' : 'schema_unavailable';
      } else if (data.source_id !== this.config.source || data.auth_fingerprint !== this.config.fingerprint || data.build !== this.config.build || data.account_policy !== ACCOUNT_POLICY || data.api_contract !== API_CONTRACT || data.schema_contract !== SCHEMA_CONTRACT) {
        result.reason = 'compatibility_mismatch';
      } else { result.ok = true; result.reason = 'ready'; }
    } catch { result.reason = 'origin_unreachable_or_unverified'; }
    finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', abort);
    }
    result.latency = Math.max(0, this.now() - started);
    result.checkedAt = this.now();
    result.nextAt = this.now() + (result.ok ? 2000 : 5000);
    result.successes = result.ok ? previous.successes + 1 : 0;
    result.healthySince = result.ok ? (previous.ok && previous.healthySince ? previous.healthySince : this.now()) : 0;
    result.failures = result.ok ? 0 : previous.failures + 1;
    return result;
  }

  async refresh() {
    let changed = false;
    if (this.now() >= this.state.primary.nextAt) {
      this.state.primary = await this.probe(this.config.primary, this.config.primarySecret, this.state.primary);
      changed = true;
    }
    if (this.activeLease()) {
      if (this.now() >= this.state.secondary.nextAt) {
        this.state.secondary = await this.probe(this.state.lease.origin, this.config.secondarySecret, this.state.secondary);
        changed = true;
      }
    } else if (this.state.secondary.ok) {
      this.state.secondary.ok = false;
      this.state.secondary.reason = this.state.lease?.revokedAt ? 'lease_revoked' : 'lease_expired';
      changed = true;
    }
    const chosen = this.choose();
    if (chosen.label !== this.state.selected) { this.transition(chosen.label, chosen.reason); changed = true; }
    if (changed) await this.persist();
  }

  choose(exclude) {
    const primary = this.state.primary;
    const secondaryOK = this.activeLease() && this.state.secondary.ok;
    if (exclude === 'primary') return secondaryOK ? { label: 'secondary', origin: this.state.lease.origin, reason: 'safe_read_fallback' } : { label: 'none', origin: null, reason: 'no_eligible_backup' };
    if (exclude === 'secondary') return primary.ok ? { label: 'primary', origin: this.config.primary, reason: 'safe_read_primary' } : { label: 'none', origin: null, reason: 'primary_unavailable' };
    if (primary.ok) {
      if (this.state.selected === 'secondary' && secondaryOK && (primary.successes < 3 || this.now() - primary.healthySince < 10_000)) return { label: 'secondary', origin: this.state.lease.origin, reason: 'primary_recovering' };
      return { label: 'primary', origin: this.config.primary, reason: 'primary_healthy' };
    }
    if (secondaryOK) return { label: 'secondary', origin: this.state.lease.origin, reason: 'primary_unavailable' };
    return { label: 'none', origin: null, reason: 'no_healthy_backend' };
  }

  transition(to, reason) {
    if (this.state.selected === to) return;
    const entry = { at: at(this.now()), from: this.state.selected, to, reason };
    this.state.selected = to;
    this.state.lastTransition = entry;
    this.state.transitions = [...this.state.transitions, entry].slice(-50);
    this.log(JSON.stringify({ event: 'backend_transition', environment: this.config.environment, ...entry }));
  }

  status() {
    const primary = this.state.primary;
    const secondary = this.state.secondary;
    const lease = this.state.lease;
    const registered = this.activeLease();
    const describe = (p, backup = false) => ({
      state: p.ok ? 'Online' : p.verified ? (backup ? 'Offline' : 'Error') : 'Unknown',
      db: p.verified ? (p.metadata.db === 'ok' ? 'Connected' : 'Error') : 'Unknown',
      latency_ms: p.latency, last_checked_at: at(p.checkedAt), reason: p.reason,
      build: p.metadata.build || null, stale: !p.checkedAt || this.now() - p.checkedAt > 10_000,
    });
    const dbConnected = [primary, secondary].some(p => p.ok && p.metadata.db === 'ok');
    const dbError = [primary, secondary].some(p => p.verified && p.metadata.db !== 'ok');
    const verified = [primary, secondary].filter(p => p.verified && p.metadata.source);
    const same = verified.some(p => p.metadata.source !== this.config.source) ? false : verified.length === 2 ? true : null;
    return {
      environment: this.config.environment, observed_at: at(this.now()), selected: this.choose().label,
      last_transition: this.state.lastTransition,
      primary: describe(primary),
      secondary: {
        ...describe(secondary, true), state: !registered ? 'Offline' : secondary.ok ? 'Online' : 'Starting',
        tunnel: registered && secondary.verified ? 'Connected' : !registered ? 'Disconnected' : 'Unknown',
        registered, lease_expires_at: at(lease?.expiresAt), lease_id: lease?.id || null,
        generation: lease?.generation || 0, instance_id: lease?.instance || null,
      },
      database: { state: dbConnected ? 'Connected' : dbError ? 'Error' : 'Unknown', same_source: same },
      control: { state: 'Online' },
    };
  }
}
