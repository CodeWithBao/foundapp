// Real Go/PostgreSQL/Tunnel lab. No live Render/Supabase origin is contacted.
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { readLab, run, root, pointer, testEnvironment } from './ha-lab.mjs';
import { canonicalReady, verifyHmac } from '../../functions/_lib/ha-protocol.js';

const purpose = 'ha-v2-test';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const redactions = secrets => Object.values(secrets).filter(value => typeof value === 'string');
async function save(state, secrets) {
  await writeFile(join(state.home, 'runtime.json'), JSON.stringify(secrets), { mode: 0o600 });
  await writeFile(pointer, JSON.stringify(state, null, 2));
}
function ownedContainer(name) {
  if (run('docker', ['inspect', '--format', '{{index .Config.Labels "unifind.purpose"}}', name]) !== purpose) throw new Error('Only owned test containers are allowed');
}
async function connectNetwork(state) {
  const network = state.network || `${state.container}-network`;
  const existing = run('docker', ['network', 'ls', '--format', '{{.Name}}']).split(/\r?\n/);
  if (existing.includes(network)) {
    if (run('docker', ['network', 'inspect', '--format', '{{index .Labels "unifind.purpose"}}', network]) !== purpose) throw new Error('Foreign network refused');
  } else run('docker', ['network', 'create', '--label', `unifind.purpose=${purpose}`, network]);
  const networks = JSON.parse(run('docker', ['inspect', '--format', '{{json .NetworkSettings.Networks}}', state.container]));
  if (!networks[network]) run('docker', ['network', 'connect', network, state.container]);
  const current = JSON.parse(run('docker', ['inspect', '--format', '{{json .NetworkSettings.Networks}}', state.container]));
  const ip = current[network].IPAddress;
  if (net.isIP(ip) !== 4 || !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)) throw new Error('Private lab address required');
  state.network = network;
  state.databaseIP = ip;
}
export async function prepareTLS() {
  const { state, secrets } = await readLab();
  await connectNetwork(state);
  const tls = join(state.home, 'tls');
  await mkdir(tls, { recursive: true, mode: 0o700 });
  const ca = join(tls, 'ca.crt');
  const key = join(tls, 'server.key');
  const cert = join(tls, 'server.crt');
  // A test-only CA is scoped through sslrootcert, never installed system-wide.
  if (!state.tlsReady) {
    run('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', join(tls, 'ca.key')]);
    run('openssl', ['req', '-x509', '-new', '-key', join(tls, 'ca.key'), '-sha256', '-days', '2', '-out', ca, '-subj', '/CN=UniFind isolated HA test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    run('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', join(tls, 'server.csr'), '-subj', `/CN=${state.container}`]);
    const extensions = join(tls, 'server.ext');
    await writeFile(extensions, `subjectAltName=IP:127.0.0.1,IP:${state.databaseIP},DNS:postgres,DNS:host.docker.internal,DNS:${state.container}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`, { mode: 0o600 });
    run('openssl', ['x509', '-req', '-in', join(tls, 'server.csr'), '-CA', ca, '-CAkey', join(tls, 'ca.key'), '-CAcreateserial', '-out', cert, '-days', '2', '-sha256', '-extfile', extensions]);
    for (const file of ['ca.key', 'ca.crt', 'server.key', 'server.crt']) await chmod(join(tls, file), 0o600);
    ownedContainer(state.container);
    for (const [source, target] of [[key, 'ha-server.key'], [cert, 'ha-server.crt']]) run('docker', ['cp', source, `${state.container}:/var/lib/postgresql/data/${target}`]);
    run('docker', ['exec', '-u', '0', state.container, 'chown', 'postgres:postgres', '/var/lib/postgresql/data/ha-server.key', '/var/lib/postgresql/data/ha-server.crt']);
    run('docker', ['exec', '-u', '0', state.container, 'chmod', '600', '/var/lib/postgresql/data/ha-server.key']);
    for (const sql of ["ALTER SYSTEM SET ssl_cert_file = 'ha-server.crt'", "ALTER SYSTEM SET ssl_key_file = 'ha-server.key'", "ALTER SYSTEM SET ssl = 'on'", 'SELECT pg_reload_conf()']) run('docker', ['exec', state.container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'ha_test', '-d', 'rbac_test', '-c', sql]);
  }
  const url = new URL(secrets.databaseURL);
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('sslrootcert', ca.replaceAll('\\', '/'));
  const next = { ...secrets, databaseURL: url.href };
  const target = join(state.home, 'database_url');
  await writeFile(target, next.databaseURL, { mode: 0o600 });
  run('go', ['-C', join(root, 'backend'), 'run', './cmd/ha-schema', '--database-url-file', target, '--environment', 'localtest', '--database-id', state.databaseId], { env: testEnvironment(next, { PGSSLROOTCERT: ca }), redact: redactions(next) });
  state.tlsReady = true;
  state.caFile = ca;
  await save(state, next);
  console.log('Isolated PostgreSQL TLS verify-full and database identity verified; no global CA or production change.');
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}
export async function startOrigins(manifestPath) {
  const { state, secrets } = await readLab();
  if (!state.tlsReady) throw new Error('Explicit test TLS provisioning required first');
  await connectNetwork(state);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(manifest.buildId || '') || manifest.buildId !== manifest.sourceSha || !/^sha256:[a-f0-9]{64}$/.test(manifest.images?.backend?.id || '')) throw new Error('Reviewed immutable native backend manifest required');
  const image = JSON.parse(run('docker', ['image', 'inspect', manifest.images.backend.id]))[0];
  if (image.Config.Labels['org.unifind.build-id'] !== manifest.buildId || image.Config.Labels['org.unifind.source-sha'] !== manifest.sourceSha) throw new Error('Image source manifest mismatch');
  state.buildId = manifest.buildId;
  state.backendImage = manifest.images.backend.id;
  state.manifestPath = manifestPath;
  state.origins ||= {};
  for (const label of ['primary', 'secondary']) {
    const name = `${state.container}-${label}`;
    const directory = join(state.home, label);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const db = new URL(secrets.databaseURL); db.hostname = state.databaseIP; db.port = '5432'; db.searchParams.delete('sslrootcert');
    const secret = label === 'primary' ? secrets.primarySecret : secrets.secondarySecret;
    for (const [file, content] of [['database_url', db.href], ['jwt_secret', secrets.jwt], ['proxy_secret', secret], ['database_ca', await readFile(state.caFile, 'utf8')]]) await writeFile(join(directory, file), content, { mode: 0o444 });
    const envFile = join(directory, 'runtime.env');
    await writeFile(envFile, Object.entries({ APP_ENV: 'localtest', HA_MODE: 'true', HA_SSL_REQUIRED: 'true', DB_AUTO_MIGRATE: 'false', DB_SEED: 'false', PROXY_SECURITY_ENABLED: 'true', GIN_MODE: 'release', DB_DRIVER: 'postgres', ALLOW_SQLITE_FALLBACK: 'false', BUILD_ID: state.buildId, HA_DATABASE_ID: state.databaseId, PGSSLROOTCERT: '/run/secrets/database_ca', DB_MAX_OPEN_CONNS: '5', DB_MAX_IDLE_CONNS: '2', DB_POOL_MODE: 'session', CORS_ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173' }).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600 });
    const names = run('docker', ['ps', '-a', '--format', '{{.Names}}']).split(/\r?\n/);
    let port;
    if (names.includes(name)) {
      ownedContainer(name);
      const inspected = JSON.parse(run('docker', ['inspect', name]))[0];
      if (inspected.Image !== state.backendImage) throw new Error('Stop/review old owned origin image before replacing; no automatic reset');
      run('docker', ['start', name]);
      port = Number(run('docker', ['port', name, '8080/tcp']).match(/^127\.0\.0\.1:(\d+)$/m)?.[1]);
    } else {
      port = await freePort();
      const mounts = ['database_url', 'jwt_secret', 'proxy_secret', 'database_ca'].flatMap(file => ['--mount', `type=bind,source=${join(directory, file)},target=/run/secrets/${file},readonly`]);
      run('docker', ['run', '-d', '--name', name, '--label', `unifind.purpose=${purpose}`, '--network', state.network, '--env-file', envFile, '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m', '--cpus', '0.75', '--memory', '384m', '--pids-limit', '128', '-p', `127.0.0.1:${port}:8080`, ...mounts, state.backendImage], { redact: redactions(secrets) });
    }
    const origin = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 90; attempt++) {
      try {
        const challenge = randomBytes(16).toString('hex');
        const response = await fetch(`${origin}/api/ready`, { headers: { 'X-Origin-Secret': secret, 'X-Gateway-Challenge': challenge }, signal: AbortSignal.timeout(3000) });
        const data = await response.json();
        if (response.status === 200 && data.build === state.buildId && data.source_id === state.databaseId && await verifyHmac(secret, canonicalReady(challenge, data), data.proof)) { ready = true; state.authFingerprint = data.auth_fingerprint; break; }
      } catch { /* not ready, never success */ }
      await delay(500);
    }
    if (!ready) throw new Error(`Owned ${label} failed signed readiness; inspect safe container logs`);
    state.origins[label] = { name, origin, port };
    await save(state, secrets);
  }
  console.log('Two immutable Go origins ready against the SAME isolated TLS PostgreSQL; no runtime schema/seed writes.');
}
export async function startTunnels() {
  const { state, secrets } = await readLab();
  if (!state.origins?.primary || !state.origins?.secondary) throw new Error('Real signed origins required first');
  const digests = JSON.parse(run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', 'cloudflare/cloudflared:latest']));
  const image = digests.find(value => /^cloudflare\/cloudflared@sha256:[a-f0-9]{64}$/.test(value));
  if (!image) throw new Error('Pinned official cloudflared digest required');
  state.tunnelImage = image;
  for (const label of ['primary', 'secondary']) {
    const name = `${state.container}-${label}-tunnel`;
    const existing = run('docker', ['ps', '-a', '--format', '{{.Names}}']).split(/\r?\n/);
    if (existing.includes(name)) { ownedContainer(name); run('docker', ['start', name]); }
    else run('docker', ['run', '-d', '--name', name, '--label', `unifind.purpose=${purpose}`, '--network', state.network, '--read-only', '--memory', '128m', '--cpus', '0.25', image, 'tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://${state.origins[label].name}:8080`]);
    let origin;
    for (let attempt = 0; attempt < 120; attempt++) {
      const logs = run('docker', ['logs', name], { includeStderr: true });
      origin = [...logs.matchAll(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/g)].at(-1)?.[0];
      if (origin) break;
      await delay(1000);
    }
    if (!origin) throw new Error('No actual Quick Tunnel URL observed; not claiming external readiness');
    state.origins[label].tunnelName = name;
    state.origins[label].tunnelOrigin = origin;
    await save(state, secrets);
  }
  console.log('Actual Quick Tunnel addresses captured. Gateway-to-tunnel reachability is STILL unverified until edge checks pass.');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  (action === 'tls' ? prepareTLS() : action === 'start' ? startOrigins(resolve(process.argv[3] || '')) : action === 'tunnels' ? startTunnels() : Promise.reject(new Error('Actions: tls, start <manifest>, tunnels'))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
