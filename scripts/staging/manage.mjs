import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const privateDir = path.resolve(process.env.STAGING_PRIVATE_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'UniFind-Staging'));
if (privateDir.toLowerCase().startsWith(root.toLowerCase() + path.sep) || privateDir === root) throw new Error('Secrets must be outside repository');
export const context = path.join(root, '.staging-context');
export const evidence = path.join(root, 'test-results/staging-setup');
export function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...options });
  if (r.error || r.status !== 0) throw new Error(`${cmd} failed (exit ${r.status})`);
  return r;
}
export function output(cmd, args, options = {}) {
  return run(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options }).stdout.toString().trim();
}
export function init() {
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') run('icacls', [privateDir, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`], { stdio: 'ignore' });
  for (const name of ['db_password', 'jwt_secret', 'proxy_secret']) {
    const f = path.join(privateDir, name);
    if (!existsSync(f)) writeFileSync(f, randomBytes(48).toString('hex'), { mode: 0o600, flag: 'wx' });
    if (!/^[a-f0-9]{96}$/.test(readFileSync(f, 'utf8'))) throw new Error(`Invalid staging secret format: ${name}`);
  }
  // Disabled profile still requires a resolvable secret path in Compose.
  const disabled = path.join(privateDir, 'tunnel-disabled');
  if (!existsSync(disabled)) writeFileSync(disabled, '', { mode: 0o600 });
}
export function release() { return output('git', ['rev-parse', 'HEAD']); }
export function environment() {
  return { ...process.env, STAGING_PRIVATE_DIR: privateDir.replaceAll('\\', '/'), STAGING_RELEASE: process.env.STAGING_RELEASE || release(), STAGING_ORIGIN: process.env.STAGING_ORIGIN || 'http://127.0.0.1:5180' };
}
export function compose(args, opts = {}) {
  return run('docker', ['compose', '--env-file', path.join(root, 'infra/staging/.env.example'), '-p', 'unifind-staging', '-f', path.join(root, 'infra/staging/compose.yml'), ...args], { env: environment(), ...opts });
}
export function isBuildInput(p) {
  return /^(src\/|public\/|scripts\/seo\/|backend\/(internal\/|pkg\/|cmd\/|go\.(mod|sum)$))/.test(p) || ['package.json', 'package-lock.json', 'index.html', 'vite.config.js', 'postcss.config.js', 'tailwind.config.js'].includes(p);
}
export function prepare() {
  if (existsSync(context)) throw new Error('Context exists; archive it outside repository or remove ONLY .staging-context before preparing again');
  mkdirSync(context);
  const files = output('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD']).split('\0').filter(isBuildInput);
  for (const p of files) {
    if (/(^|\/)\.env(?:\.|$)|\.(db|dump|sql|sqlite|exe|pem|key)$|(^|\/)(backups|node_modules|browser-profile)\//i.test(p)) throw new Error(`Forbidden build input: ${p}`);
    const target = path.join(context, p);
    mkdirSync(path.dirname(target), { recursive: true });
    // Read committed blobs only; no ambient untracked files or working-tree dotenv.
    writeFileSync(target, run('git', ['show', `HEAD:${p}`], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).stdout);
  }
  const staging = path.join(root, 'infra/staging');
  for (const name of readdirSync(staging)) {
    if (!statSync(path.join(staging, name)).isFile() || name === '.env.example') continue;
    mkdirSync(path.join(context, 'infra/staging'), { recursive: true });
    copyFileSync(path.join(staging, name), path.join(context, 'infra/staging', name));
  }
  const manifest = { sourceCommit: release(), files: files.length, createdAt: new Date().toISOString() };
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'context.json'), JSON.stringify(manifest, null, 2));
}
export async function health(url = 'http://127.0.0.1:5180') {
  const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5000) });
  const data = await r.json();
  if (!r.ok || data.db !== 'ok' || data.status !== 'ok') throw new Error('Database readiness failed');
  return data;
}
function gate() {
  const g = JSON.parse(readFileSync(path.join(privateDir, 'local-gate.json')));
  if (g.commit !== release() || g.passed !== true || Date.now() - g.timestamp > 86400000) throw new Error('Run local-gate successfully for this exact commit within 24h first');
}
function tunnelGuard() {
  const origin = process.env.STAGING_ORIGIN;
  const hostname = process.env.STAGING_TUNNEL_HOSTNAME;
  if (!hostname || origin !== `https://${hostname}` || !process.env.STAGING_ACCESS_AUD || !process.env.STAGING_ACCESS_POLICY_REFERENCE || process.env.STAGING_ACCESS_VERIFIED !== 'true') throw new Error('FAIL CLOSED: exact hostname, Access audience, reviewed allowlist/policy reference and verification are mandatory');
  const token = process.env.STAGING_TUNNEL_TOKEN_FILE;
  if (!token || path.resolve(token).startsWith(root) || !existsSync(token) || !readFileSync(token, 'utf8').trim()) throw new Error('External staging-only named tunnel token required');
}
async function main() {
  const action = process.argv[2];
  if (action === 'init') return init();
  if (action === 'prepare') return prepare();
  if (action === 'validate') return compose(['config', '--quiet']);
  if (action === 'build') { gate(); return compose(['build', '--pull']); }
  if (action === 'up') { gate(); compose(['up', '-d', '--wait', '--wait-timeout', '240', 'db', 'backend', 'frontend']); await health(); return; }
  if (action === 'stop') return compose(['stop']);
  if (action === 'status') return compose(['ps']);
  if (action === 'logs') return compose(['logs', '--tail', '100', 'frontend']);
  if (action === 'health') { await health(); console.log('Staging readiness: status ok, db ok'); return; }
  if (action === 'tunnel') { tunnelGuard(); gate(); return compose(['--profile', 'tunnel', 'up', '-d', '--no-build', 'tunnel']); }
  throw new Error('Actions: init prepare validate build up stop status logs health tunnel');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e.message); process.exitCode = 1; });
