import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { canonicalRegistration, canonicalLease, ACCOUNT_POLICY, API_CONTRACT, SCHEMA_CONTRACT, HA_PROTOCOL, validSource, validateOrigin, readBoundedJSON } from '../../functions/_lib/ha-protocol.js';
import { REPO, captured, privateHome, privateFile, rejectLinks, readPrivateJSON, writePrivateJSON, loadSecrets, validateSecrets, windowsAdapter } from './secret-store.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = text => createHash('sha256').update(text).digest('hex');
const sign = (key, text) => createHmac('sha256', key).update(text).digest('hex');
const exists = async file => { try { await fs.lstat(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const seconds = value => Date.parse(value);
export function validateConfig(c) {
  if (c.Mode !== 'staging') throw new Error('Production activation is blocked; staging profile required');
  if (!/^[a-f0-9]{7,64}$/.test(c.BuildId) || !validSource(c.DatabaseId) || !/^[A-Za-z0-9_-]{1,64}$/.test(c.DeviceId)) throw new Error('Invalid source/build/device metadata');
  if (c.SourceKeyType !== undefined && c.SourceKeyType !== 'staging') throw new Error('SourceKeyType must match staging profile (classification is not database authority)');
  c.SourceKeyType ??= c.Mode; // Existing DPAPI bootstrap compatibility; never infer source authority from a DSN.
  if (!Number.isFinite(seconds(c.TokenExpiresAt))) throw new Error('Authoritative TokenExpiresAt required');
  if (!/^cloudflare\/cloudflared@sha256:[a-f0-9]{64}$/.test(c.TunnelImage)) throw new Error('Pinned tunnel image required');
  const control = new URL(c.ControlUrl);
  if (control.protocol !== 'https:' || control.username || control.password || control.search || control.hash || control.pathname !== '/' || control.port) throw new Error('ControlUrl requires an HTTPS origin');
  if (typeof c.CorsOrigins !== 'string' || !c.CorsOrigins || /[\r\n\0$'"\\]/.test(c.CorsOrigins)) throw new Error('Explicit HTTPS browser origins required');
  for (const origin of c.CorsOrigins.split(',')) { const u = new URL(origin); if (u.protocol !== 'https:' || u.origin !== origin) throw new Error('Invalid browser origin'); }
  if (!['quick', 'named'].includes(c.TunnelMode)) throw new Error('Invalid tunnel mode');
  if (c.TunnelMode === 'named') { const u = new URL(c.NamedOrigin); validateOrigin(c.NamedOrigin, { named: [u.hostname] }); }
  return c;
}
export function assertEnrollment(c, now = Date.now(), margin = 30000) { if (seconds(c.TokenExpiresAt) <= now + margin) throw new Error('Enrollment expired or expiring; explicit operator renewal required'); }
export function validateReady(c, s, ready) {
  const fp = sign(s.JwtSecret, `unifind-ha-auth-v1\n${c.DatabaseId}\nHS256\n${ACCOUNT_POLICY}`);
  const expected = { status: 'ok', db: 'ok', schema: 'ok', source_id: c.DatabaseId, build: c.BuildId, auth_fingerprint: fp, account_policy: ACCOUNT_POLICY, api_contract: API_CONTRACT, schema_contract: SCHEMA_CONTRACT, ha_protocol: HA_PROTOCOL };
  if (Object.entries(expected).some(([k, v]) => ready[k] !== v)) throw new Error('Backend source/build/auth readiness mismatch');
  return { build: ready.build, auth_fingerprint: ready.auth_fingerprint };
}
export function quickOrigin(logs) {
  const urls = [...logs.matchAll(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/g)];
  if (!urls.length) throw new Error('No actual Quick Tunnel URL observed');
  return validateOrigin(urls.at(-1)[0], { quick: true });
}
export function validateAck(ack, state, now = Date.now()) {
  if (ack.state !== 'READY' || typeof ack.lease_id !== 'string' || !ack.lease_id || !Number.isSafeInteger(ack.generation) || ack.generation < 1 || !Number.isFinite(seconds(ack.server_time)) || Math.abs(seconds(ack.server_time) - now) > 30000 || !Number.isFinite(seconds(ack.expires_at)) || seconds(ack.expires_at) <= now + 30000 || seconds(ack.expires_at) - seconds(ack.server_time) > 90000) throw new Error('No valid READY lease acknowledgement');
  if (state.lease_id && (ack.lease_id !== state.lease_id || ack.generation !== state.generation)) throw new Error('Lease generation changed');
  return ack;
}
export function reconcileStatus(c, state, status, now = Date.now()) {
  if (status.environment !== c.Mode || !Number.isFinite(seconds(status.observed_at)) || Math.abs(seconds(status.observed_at) - now) > 30000) throw new Error('Unknown: stale registry observation');
  const remote = status.secondary;
  if (!remote?.registered || remote.state !== 'Online' || remote.db !== 'Connected' || remote.tunnel !== 'Connected' || remote.build !== c.BuildId || remote.instance_id !== state.instance_id || !remote.lease_id || !Number.isSafeInteger(remote.generation) || remote.generation < 1 || !Number.isFinite(seconds(remote.lease_expires_at)) || seconds(remote.lease_expires_at) <= now + 5000 || seconds(remote.lease_expires_at) > now + 120000 || (state.lease_id && (remote.lease_id !== state.lease_id || remote.generation !== state.generation))) throw new Error('Unknown: registry does not confirm owned instance/generation');
  return { ...state, lease_id: remote.lease_id, generation: remote.generation, expires_at: remote.lease_expires_at, local_state: 'Unknown' };
}
export function drainDelay(ack, state, now = Date.now()) {
  if (ack?.state !== 'DRAINING' || ack.generation !== state.generation || !Number.isFinite(seconds(ack.drain_until)) || !Number.isFinite(seconds(ack.revoked_at)) || Math.abs(seconds(ack.revoked_at) - now) > 30000 || seconds(ack.drain_until) - seconds(ack.revoked_at) < 65000 || seconds(ack.drain_until) > now + 100000) throw new Error('Unknown revoke acknowledgement');
  return 65000;
}
export const UNCERTAIN_DRAIN_MS = 90000 + 30000 + 65000;
export function cleanDockerEnv(env = process.env) {
  if (['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'].some(k => env[k])) throw new Error('Remove Docker endpoint overrides; local context only');
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(FAILOVER_|COMPOSE_)/.test(k)));
}
export async function ensureDocker({ run = captured, platform = process.platform, env = process.env, startDesktop = false, wait = sleep } = {}) {
  const safeEnv = cleanDockerEnv(env);
  const endpoint = await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { env: safeEnv });
  if (!(platform === 'win32' ? /^npipe:\/{2,4}\.\/pipe\/[A-Za-z0-9_.-]+$/.test(endpoint.replaceAll('\\', '/')) : /^unix:\/\/\//.test(endpoint))) throw new Error('Only local unix socket / Windows named-pipe Docker contexts allowed');
  const info = () => run('docker', ['info', '--format', '{{.OSType}}'], { env: safeEnv, timeout: 10000 });
  try { if (await info() === 'linux') return safeEnv; throw new Error('Linux containers required'); }
  catch {
    if (!startDesktop || platform === 'linux') throw new Error('Local Linux Docker daemon unavailable; start it yourself (no sudo or global changes)');
    if (platform === 'win32') {
      const exe = path.join(env.ProgramFiles || 'C:/Program Files', 'Docker/Docker/Docker Desktop.exe'); await fs.access(exe);
      const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true, shell: false }); child.on('error', () => {}); child.unref();
    } else if (platform === 'darwin') { await fs.access('/Applications/Docker.app'); await run('open', ['-a', '/Applications/Docker.app']); }
    else throw new Error('Unsupported Docker host');
    for (let n = 0; n < 40; n++) { await wait(3000); try { if (await info() === 'linux') return safeEnv; } catch {} }
    throw new Error('Docker Desktop Linux engine unavailable after bounded wait');
  }
}
export function createController({ home, run = captured, fetcher = fetch, now = Date.now, wait = sleep, platform = process.platform, dockerCheck = ensureDocker, secretsReader = loadSecrets, keeperLaunch } = {}) {
  let c, s, env;
  const file = name => path.join(home, name);
  const project = () => `unifind-ha-staging-${hash(path.resolve(home)).slice(0, 12)}`;
  const save = state => writePrivateJSON(home, 'state.json', state);
  function owned(state) {
    if (state.project !== project() || state.device_id !== c.DeviceId || !/^[a-f0-9-]{36}$/.test(state.instance_id)) throw new Error('Unknown: state does not identify this owned profile project/device');
    return state;
  }
  async function load(secret = true) { home = await privateHome(home); c = validateConfig(await readPrivateJSON(home, 'config.json')); if (secret) s = await secretsReader(home); return c; }
  async function docker(startDesktop = false) { env = await dockerCheck({ run, platform, startDesktop }); }
  async function compose(args) {
    env ||= cleanDockerEnv();
    return run('docker', ['compose', '--env-file', file('runtime/compose.env'), '-f', path.join(REPO, 'docker-compose.failover.yml'), '--project-name', project(), '--profile', 'staging', ...args], { env, timeout: 120000 });
  }
  async function control(operation, body) {
    assertEnrollment(c, now(), 0);
    try {
      const r = await fetcher(`${c.ControlUrl.replace(/\/$/, '')}/v1/device/${operation}`, { method: operation === 'status' ? 'GET' : 'POST', headers: { Authorization: `Bearer ${s.DeviceToken}`, 'Content-Type': 'application/json' }, body: operation === 'status' ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error('Control response rejected');
      return await readBoundedJSON(r, 32768);
    } catch { throw new Error(`Control ${operation} unavailable; result unknown`); }
  }
  async function lease(operation, state) {
    const challenge = await control('challenge', { environment: c.Mode, device_id: c.DeviceId, instance_id: state.instance_id, operation });
    if (!/^[a-f0-9]{32}$/.test(challenge.nonce) || !Number.isFinite(seconds(challenge.expires_at)) || seconds(challenge.expires_at) <= now() || seconds(challenge.expires_at) > now() + 90000) throw new Error('Invalid control challenge');
    const body = { environment: c.Mode, device_id: c.DeviceId, instance_id: state.instance_id, nonce: challenge.nonce, origin: state.origin };
    if (operation === 'register') Object.assign(body, { build: state.build, database_id: c.DatabaseId, auth_fingerprint: state.auth_fingerprint, account_policy: ACCOUNT_POLICY, api_contract: API_CONTRACT, schema_contract: SCHEMA_CONTRACT });
    else Object.assign(body, { lease_id: state.lease_id, generation: state.generation });
    if (Object.values(body).some(v => /[\r\n\0]/.test(String(v)))) throw new Error('Invalid canonical control field');
    body.proof = sign(s.ProxySecret, operation === 'register' ? canonicalRegistration(body) : canonicalLease(operation, body));
    state.last_request_at = new Date(now()).toISOString(); state.local_state = 'Unknown'; await save(state);
    return control(operation, body);
  }
  async function ready() { return validateReady(c, s, JSON.parse(await compose(['exec', '-T', 'backend', '/app/healthcheck', '--json']))); }
  async function fresh(state) { return reconcileStatus(c, state, await control('status'), now()); }
  async function runtime() {
    const manifest = await readPrivateJSON(home, 'artifact.json');
    if (manifest.build_id !== c.BuildId || !/^sha256:[a-f0-9]{64}$/.test(manifest.image_id) || !Array.isArray(manifest.files) || hash(manifest.files.join('\n')) !== manifest.source_hash) throw new Error('Reviewed artifact manifest required; run build');
    const images = JSON.parse(await run('docker', ['image', 'inspect', manifest.image_id], { env })), image = images[0];
    if (image.Id !== manifest.image_id || image.Config?.Labels?.['org.unifind.source-sha256'] !== manifest.source_hash || image.Config?.Labels?.['org.unifind.build-id'] !== c.BuildId) throw new Error('Immutable artifact source/build mismatch');
    const dir = await privateHome(file('runtime'), { create: true });
    // File-backed Compose secrets preserve host file mode. Runtime-only copies need
    // read permission for nonroot container UIDs; host access is blocked by dir0700.
    async function mountedSecret(name, data) {
      const target = path.join(dir, name); await rejectLinks(target);
      await fs.rm(target, { force: true }); await fs.writeFile(target, data, { mode: 0o600, flag: 'wx' });
      if (platform !== 'win32') await fs.chmod(target, 0o444);
    }
    for (const [name, key] of [['database_url', 'DatabaseUrl'], ['jwt_secret', 'JwtSecret'], ['proxy_secret', 'ProxySecret'], ['tunnel_token', 'TunnelToken']]) await mountedSecret(name, s[key] || '');
    let ca = ''; if (c.DatabaseCaFile) { await privateFile(c.DatabaseCaFile); ca = await fs.readFile(c.DatabaseCaFile, 'utf8'); }
    await mountedSecret('database_ca', ca);
    if (c.TunnelMode === 'named' && !s.TunnelToken) throw new Error('Named tunnel token missing');
    const command = c.TunnelMode === 'named' ? ['tunnel', '--no-autoupdate', 'run', '--token-file', '/run/secrets/tunnel_token'] : ['tunnel', '--no-autoupdate', '--url', 'http://backend:8080'];
    const values = { FAILOVER_MODE: 'staging', FAILOVER_BACKEND_IMAGE: manifest.image_id, FAILOVER_BUILD_ID: c.BuildId, FAILOVER_DATABASE_ID: c.DatabaseId, FAILOVER_CORS_ORIGINS: c.CorsOrigins, FAILOVER_TUNNEL_IMAGE: c.TunnelImage, FAILOVER_PRIVATE_DIR: dir.replaceAll('\\', '/'), FAILOVER_TUNNEL_COMMAND: JSON.stringify(command) };
    if (Object.values(values).some(v => /[\r\n\0']/.test(v))) throw new Error('Invalid Compose value');
    await fs.writeFile(file('runtime/compose.env'), Object.entries(values).map(([k, v]) => `${k}='${v}'`).join('\n') + '\n', { mode: 0o600 });
  }
  async function lock(action) {
    const handle = await fs.open(file('operation.lock'), 'wx', 0o600).catch(() => { throw new Error('Another operation or unresolved operation lock exists; refusing concurrency'); });
    try { return await action(); } finally { await handle.close(); await fs.rm(file('operation.lock')); }
  }
  async function stopLocal() { await compose(['stop', '--timeout', '15', 'cloudflared', 'backend']); await fs.rm(file('runtime'), { recursive: true, force: true }); }
  async function drain(state) {
    let acked = false;
    try {
      if (!state.lease_id) { state = await fresh(state); await save(state); }
      const ack = await lease('revoke', state);
      const delay = drainDelay(ack, state, now());
      await wait(delay); acked = true;
    } catch { await wait(UNCERTAIN_DRAIN_MS); }
    return acked;
  }
  return {
    async setup({ config, secrets } = {}) {
      home = await privateHome(home, { create: true });
      if (await exists(file('state.json'))) throw new Error('Stop existing instance before setup');
      c = validateConfig(config || await readPrivateJSON(home, 'config.json'));
      if (secrets) { if (platform !== 'win32') throw new Error('Unix secrets must be explicitly provisioned as external home/secrets.json mode0600'); validateSecrets(secrets); await windowsAdapter('write', home, secrets); }
      await secretsReader(home); await writePrivateJSON(home, 'config.json', c);
      return { state: 'Configured', mode: 'failover-staging', started: false };
    },
    async build({ platforms = ['linux/amd64'] } = {}) {
      await load(false); await docker();
      if (platforms.length !== 1 || !['linux/amd64', 'linux/arm64'].includes(platforms[0])) throw new Error('Failover build requires one explicit linux/amd64 or linux/arm64 target per local artifact');
      const context = await privateHome(file(`build-${randomUUID()}`), { create: true });
      try {
        const names = ['backend/go.mod', 'backend/go.sum', 'infra/failover/backend.Dockerfile', 'infra/failover/backend.Dockerfile.dockerignore', 'infra/failover/entrypoint.sh'];
        async function walk(rel) { await rejectLinks(path.join(REPO, rel)); for (const entry of await fs.readdir(path.join(REPO, rel), { withFileTypes: true })) { const name = `${rel}/${entry.name}`; if (entry.isSymbolicLink()) throw new Error('Linked build source prohibited'); if (entry.isDirectory()) await walk(name); else if (entry.isFile() && name.endsWith('.go') && !name.endsWith('_test.go')) names.push(name); } }
        for (const rel of ['backend/cmd', 'backend/internal', 'backend/pkg']) await walk(rel);
        const entries = [];
        for (const rel of names.sort()) { const source = path.join(REPO, rel); await rejectLinks(source); const data = await fs.readFile(source); const dest = path.join(context, rel); await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 }); await fs.writeFile(dest, data, { mode: 0o600 }); entries.push(`${rel} ${hash(data)}`); }
        const source_hash = hash(entries.join('\n')), tag = `unifind-ha-artifact:${source_hash}`;
        await run('docker', ['build', '--platform', platforms[0], '--build-arg', `BUILD_ID=${c.BuildId}`, '--label', `org.unifind.source-sha256=${source_hash}`, '-f', path.join(context, 'infra/failover/backend.Dockerfile'), '-t', tag, context], { env, timeout: 600000 });
        const image_id = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], { env });
        if (!/^sha256:[a-f0-9]{64}$/.test(image_id)) throw new Error('Immutable image ID missing');
        await writePrivateJSON(home, 'artifact.json', { source_hash, build_id: c.BuildId, image_id, files: entries, platform: platforms[0], built_at: new Date(now()).toISOString() });
        return { state: 'Built', platform: platforms[0] };
      } finally { await fs.rm(context, { recursive: true, force: true }); }
    },
    async start() {
      await load(); assertEnrollment(c, now(), 300000);
      return lock(async () => {
        if (await exists(file('state.json')) || await exists(file('keeper.active'))) throw new Error('Existing owned or uncertain instance; status/stop before another generation');
        const before = await control('status');
        if (before.environment !== c.Mode || !Number.isFinite(seconds(before.observed_at)) || Math.abs(seconds(before.observed_at) - now()) > 30000 || !before.secondary || before.secondary.registered !== false) throw new Error('Unknown or occupied backup slot; refusing another active device instance');
        await docker(true); await runtime(); await fs.rm(file('stop.request'), { force: true });
        let state = { project: project(), device_id: c.DeviceId, instance_id: randomUUID(), origin: '', lease_id: '', generation: 0, expires_at: '', local_state: 'Starting' }; await save(state);
        try {
          await compose(['config', '--quiet']); await compose(['up', '-d', '--no-build', 'backend']);
          let metadata;
          for (let n = 0; n < 30; n++) { try { metadata = await ready(); break; } catch { if (n === 29) throw new Error('Backend readiness deadline exceeded'); await wait(3000); } }
          Object.assign(state, metadata); await compose(['up', '-d', '--no-build', 'cloudflared']);
          if (c.TunnelMode === 'named') state.origin = c.NamedOrigin;
          else for (let n = 0; n < 45; n++) { try { state.origin = quickOrigin(await compose(['logs', '--no-color', '--tail', '100', 'cloudflared'])); break; } catch { if (n === 44) throw new Error('Tunnel URL deadline exceeded'); await wait(2000); } }
          await save(state);
          try { const ack = validateAck(await lease('register', state), state, now()); Object.assign(state, { lease_id: ack.lease_id, generation: ack.generation, expires_at: ack.expires_at }); await save(state); }
          catch { state = await fresh(state); await save(state); }
          state = await fresh(state); state.local_state = 'READY'; await save(state);
          if (keeperLaunch) await keeperLaunch(home);
          else { const child = spawn(process.execPath, [path.join(REPO, 'scripts/portable/unifind.mjs'), 'keep', '--mode', 'failover-staging', '--home', home], { detached: true, stdio: 'ignore', windowsHide: true, shell: false }); child.on('error', () => {}); child.unref(); }
          for (let n = 0; n < 40; n++) { if (await exists(file('keeper.active'))) { const active = await readPrivateJSON(home, 'keeper.active'); if (active.instance_id === state.instance_id) return { state: 'READY', generation: state.generation, keeper: true }; } await wait(200); }
          throw new Error('Persistent keeper did not acknowledge startup');
        } catch {
          state.local_state = 'Unknown'; await save(state);
          // Registration/renew may have committed: no immediate unsafe local teardown.
          return { state: 'Unknown', message: 'Activation not confirmed. Use status/stop to reconcile; owned containers retained until safe drain.' };
        }
      });
    },
    async status() {
      await load();
      try { const state = owned(await readPrivateJSON(home, 'state.json')); const remote = await fresh(state); return { state: state.local_state === 'READY' && await exists(file('keeper.active')) ? 'READY' : 'Unknown', generation: remote.generation, expires_at: remote.expires_at }; }
      catch { return { state: 'Unknown', message: 'No fresh matching owned lease confirmation' }; }
    },
    async stop() {
      await load();
      return lock(async () => {
        let state = owned(await readPrivateJSON(home, 'state.json'));
        await writePrivateJSON(home, 'stop.request', { instance_id: state.instance_id });
        for (let n = 0; n < 175 && await exists(file('keeper.active')); n++) await wait(200);
        if (await exists(file('keeper.active'))) throw new Error('Keeper has not cooperatively acknowledged stop; no concurrent revoke or PID kill');
        state = await readPrivateJSON(home, 'state.json'); state.local_state = 'Unknown'; await save(state);
        const acked = await drain(state); await docker(); await stopLocal(); await fs.rm(file('state.json')); await fs.rm(file('stop.request'), { force: true });
        return { state: acked ? 'Stopped' : 'Unknown', stopped: true, revoke_acknowledged: acked, message: acked ? 'Owned generation revoked; full65s drain completed' : 'Local owned services stopped after conservative TTL+clock allowance+65s drain; remote revoke NOT confirmed' };
      });
    },
    async keep() {
      await load(); await docker();
      let state = owned(await readPrivateJSON(home, 'state.json'));
      const active = await fs.open(file('keeper.active'), 'wx', 0o600);
      try {
        await active.writeFile(JSON.stringify({ instance_id: state.instance_id }));
        while (true) {
          for (let n = 0; n < 100; n++) { if (await exists(file('stop.request'))) { const request = await readPrivateJSON(home, 'stop.request'); if (request.instance_id === state.instance_id) return; } await wait(200); }
          assertEnrollment(c, now()); await ready();
          const running = (await compose(['ps', '--status', 'running', '--services'])).split(/\r?\n/);
          if (!running.includes('backend') || !running.includes('cloudflared')) throw new Error('Owned container unavailable');
          if (c.TunnelMode === 'quick' && quickOrigin(await compose(['logs', '--no-color', '--tail', '100', 'cloudflared'])) !== state.origin) throw new Error('Tunnel origin changed');
          try { const ack = validateAck(await lease('renew', state), state, now()); state.expires_at = ack.expires_at; await save(state); }
          catch { state = await fresh(state); await save(state); }
          state = await fresh(state); state.local_state = 'READY'; await save(state);
        }
      } catch { state.local_state = 'Unknown'; await save(state); /* Let the lease expire; stop owns revoke/drain and teardown. */ }
      finally { await active.close(); await fs.rm(file('keeper.active'), { force: true }); }
    },
  };
}
