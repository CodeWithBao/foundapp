import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const privateDir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'UniFind-Failover-Lab');
export const context = path.join(privateDir, 'context');
export function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...options });
  if (r.error || r.status !== 0) throw new Error(`${cmd} exit ${r.status}`);
  return r.stdout?.toString().trim();
}
export function compose(args, capture = false) {
  return run('docker', ['compose', '-p', 'failover-lab', '-f', 'infra/failover/compose.lab.yml', ...args], { env: { ...process.env, FAILOVER_CONTEXT: context.replaceAll('\\', '/'), FAILOVER_PRIVATE_DIR: privateDir.replaceAll('\\', '/') }, ...(capture ? { stdio: ['ignore', 'pipe', 'pipe'] } : {}) });
}
export function prepare() {
  mkdirSync(privateDir, { recursive: true });
  if (process.platform === 'win32') run('icacls', [privateDir, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`], { stdio: 'ignore' });
  for (const name of ['db_password', 'jwt_secret', 'proxy_secret']) if (!existsSync(path.join(privateDir, name))) writeFileSync(path.join(privateDir, name), randomBytes(48).toString('hex'), { flag: 'wx', mode: 0o600 });
  const password = readFileSync(path.join(privateDir, 'db_password'), 'utf8');
  writeFileSync(path.join(privateDir, 'database_url'), `postgres://failover_lab:${password}@db:5432/failover_lab?sslmode=disable&connect_timeout=2`);
  const tracked = run('git', ['ls-files', '-z', 'backend'], { stdio: ['ignore', 'pipe', 'pipe'] }).split('\0');
  const files = tracked.filter(p => /^backend\/(cmd\/|internal\/|pkg\/|go\.(mod|sum)$)/.test(p) && !/(^|\/)\.env|\.(db|sql|key|pem|exe)$/.test(p));
  // Working source is deliberate: HA changes are not committed. No ambient files.
  for (const p of [...files, 'infra/failover/backend.Dockerfile', 'infra/failover/entrypoint.sh']) {
    const target = path.join(context, p); mkdirSync(path.dirname(target), { recursive: true }); copyFileSync(path.join(root, p), target);
  }
  mkdirSync(path.join(root, 'test-results/backend-failover'), { recursive: true });
  writeFileSync(path.join(root, 'test-results/backend-failover/context.json'), JSON.stringify({ files: files.length, excludesDotenvAndUntracked: true, source: 'allowlisted tracked working tree', timestamp: new Date().toISOString() }, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2];
  if (action === 'prepare') prepare();
  else if (['build', 'ps', 'stop'].includes(action)) compose([action]);
  else if (action === 'up') compose(['up', '-d', '--wait', '--wait-timeout', '240']);
  else throw new Error('Actions: prepare build up ps stop');
}
