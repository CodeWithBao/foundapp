// Explicit isolated test infrastructure. Never uses repository dotenv or a live DB.
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const pointer = join(root, '.local-5173/ha-current.json');
const purpose = 'ha-v2-test';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const random = () => randomBytes(48).toString('hex');
function clean(text, values = []) {
  let out = String(text || '');
  for (const value of values.filter(Boolean).sort((a, b) => b.length - a.length)) out = out.split(value).join('[REDACTED]');
  return out;
}
export function run(command, args, { env = process.env, cwd = root, input, redact = [], timeout = 120000, includeStderr = false } = {}) {
  const result = spawnSync(command, args, { env, cwd, input, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(clean(`${command} failed: ${result.error?.message || result.stderr || result.stdout}`, redact));
  return (includeStderr ? result.stdout + result.stderr : result.stdout).trim();
}
async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') run('icacls', [path, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`]);
  else await chmod(path, 0o700);
}
export function testEnvironment(secrets, extra = {}) {
  return {
    ...process.env, APP_ENV: 'localtest', HA_MODE: 'true', HA_SSL_REQUIRED: 'true',
    HA_LOCAL_TEST_ALLOW_PRIVATE_PG: 'true', DB_DRIVER: 'postgres', DB_AUTO_MIGRATE: 'false', DB_SEED: 'false',
    ALLOW_SQLITE_FALLBACK: 'false', DEV_SEED_DEMO_DATA: 'false', GIN_MODE: 'release',
    DATABASE_URL: secrets.databaseURL, JWT_SECRET: secrets.jwt, ORIGIN_PROXY_SECRET: secrets.primarySecret,
    PROXY_SECURITY_ENABLED: 'true', GOOGLE_CLIENT_ID: '', RESET_SMTP_HOST: '', RESET_SMTP_PORT: '', RESET_SMTP_USER: '', RESET_SMTP_PASSWORD: '', RESET_SMTP_FROM: '', RESET_PUBLIC_URL: '',
    DB_MAX_OPEN_CONNS: '5', DB_MAX_IDLE_CONNS: '2', DB_POOL_MODE: 'session', ...extra,
  };
}
export async function readLab() {
  const state = JSON.parse(await readFile(pointer, 'utf8'));
  if (state.kind !== 'unifind-ha-lab-v2' || !/^unifind-ha-v2-\d+-[a-f0-9]{8}$/.test(state.container)) throw new Error('Unknown test state');
  if (!state.home || resolve(state.home).startsWith(root)) throw new Error('Private lab state must remain outside repository');
  const label = run('docker', ['inspect', '--format', '{{index .Config.Labels "unifind.purpose"}}', state.container]);
  if (label !== purpose) throw new Error('Refusing to use an unowned database container');
  const secrets = JSON.parse(await readFile(join(state.home, 'runtime.json'), 'utf8'));
  const url = new URL(secrets.databaseURL);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/rbac_test') throw new Error('Only isolated loopback rbac_test database allowed');
  return { state, secrets };
}
export async function initializeLab() {
  const context = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!context.startsWith('npipe://') && !context.startsWith('unix://')) throw new Error('Local Docker context required');
  if (run('docker', ['info', '--format', '{{.OSType}}']) !== 'linux') throw new Error('Linux Docker engine required');
  const stamp = Date.now();
  const suffix = randomUUID().slice(0, 8);
  const home = join(process.env.LOCALAPPDATA || os.homedir(), 'UniFind-HA-Lab', `${stamp}-${suffix}`);
  await privateDirectory(home);
  const container = `unifind-ha-v2-${stamp}-${suffix}`;
  const password = random();
  const dbEnv = join(home, 'postgres.env');
  await writeFile(dbEnv, `POSTGRES_DB=rbac_test\nPOSTGRES_USER=ha_test\nPOSTGRES_PASSWORD=${password}\n`, { mode: 0o600, flag: 'wx' });
  run('docker', ['image', 'inspect', 'postgres:16-alpine']);
  const volume = `${container}-pgdata`;
  run('docker', ['volume', 'create', '--label', `unifind.purpose=${purpose}`, volume]);
  run('docker', ['run', '-d', '--name', container, '--label', `unifind.purpose=${purpose}`, '-p', '127.0.0.1::5432', '--env-file', dbEnv, '-v', `${volume}:/var/lib/postgresql/data`, 'postgres:16-alpine']);
  let ready = false;
  for (let i = 0; i < 80; i++) {
    const result = spawnSync('docker', ['exec', container, 'pg_isready', '-U', 'ha_test', '-d', 'rbac_test'], { encoding: 'utf8', windowsHide: true });
    if (result.status === 0) { ready = true; break; }
    await sleep(500);
  }
  if (!ready) throw new Error('New isolated PostgreSQL did not become ready; container retained');
  const port = run('docker', ['port', container, '5432/tcp']).match(/^127\.0\.0\.1:(\d+)$/m)?.[1];
  if (!port) throw new Error('Loopback database publication required');
  const databaseURL = `postgres://ha_test:${password}@127.0.0.1:${port}/rbac_test?sslmode=disable&connect_timeout=3`;
  const secrets = { databaseURL, password, jwt: random(), primarySecret: random(), secondarySecret: random(), deviceToken: random() };
  const state = { kind: 'unifind-ha-lab-v2', home, container, volume, port: Number(port), databaseId: randomUUID(), createdAt: new Date().toISOString(), environment: 'localtest' };
  await writeFile(join(home, 'database_url'), databaseURL, { mode: 0o600, flag: 'wx' });
  await writeFile(join(home, 'runtime.json'), JSON.stringify(secrets), { mode: 0o600, flag: 'wx' });
  const result = run('go', ['-C', join(root, 'backend'), 'run', './cmd/ha-schema', '--database-url-file', join(home, 'database_url'), '--environment', 'localtest', '--database-id', state.databaseId, '--apply'], {
    env: testEnvironment(secrets, { HA_DATABASE_ID: state.databaseId }), redact: Object.values(secrets), timeout: 120000,
  });
  await writeFile(join(home, 'schema-check.log'), clean(result, Object.values(secrets)), { mode: 0o600 });
  await mkdir(dirname(pointer), { recursive: true });
  try {
    await access(pointer);
    const prior = JSON.parse(await readFile(pointer, 'utf8'));
    if (prior.kind !== 'unifind-ha-lab-v2') throw new Error('Refusing to replace unknown lab pointer');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(pointer, JSON.stringify(state, null, 2));
  console.log(`Isolated PostgreSQL and reviewed schema ready: ${container}. No existing database reset or production access.`);
  return state;
}
async function main() {
  const action = process.argv[2];
  if (action === 'init') { await initializeLab(); return; }
  if (action === 'postgres-tests') {
    const { state, secrets } = await readLab();
    const result = run('go', ['-C', join(root, 'backend'), 'test', './internal/admin', './internal/database', './internal/health', './internal/idempotency', '-count=1', '-v'], {
      env: { ...process.env, RBAC_TEST_POSTGRES_DSN: secrets.databaseURL }, redact: Object.values(secrets), timeout: 120000,
    });
    await writeFile(join(state.home, 'postgres-tests.log'), clean(result, Object.values(secrets)), { mode: 0o600 });
    console.log(result.split(/\r?\n/).filter(line => line.startsWith('===') || line.includes('PASS') || line.startsWith('ok ')).join('\n'));
    return;
  }
  throw new Error('Actions: init, postgres-tests');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
