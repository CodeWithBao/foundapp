import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
export const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Explicit review boundary. New untracked files never enter merely by extension.
export const reviewedNewSources = Object.freeze([
  'backend/cmd/ha-schema/main.go',
  'backend/cmd/healthcheck/main.go',
  'backend/internal/buildinfo/buildinfo.go',
  'backend/internal/database/ha_config.go',
  'backend/internal/database/ha_catalog.go',
  'backend/internal/database/ha_identity.go',
  'backend/internal/database/ha_schema.go',
  'backend/internal/health/health.go',
  'backend/internal/middleware/access_log.go',
  'backend/internal/idempotency/domain.go',
  'backend/internal/idempotency/schema.go',
  'backend/internal/models/service_identity.go',
  'backend/internal/patterns/facade/idempotency.go',
  'src/pages/admin/AdminServerStatus.jsx',
  'src/services/pendingOperation.js',
  'src/services/serverStatusService.js',
]);
export const packagingSources = Object.freeze([
  'docker-compose.full-local.yml',
  'infra/failover/backend.Dockerfile',
  'infra/failover/entrypoint.sh',
  'infra/portable/frontend.Dockerfile',
  'infra/portable/frontend-entrypoint.sh',
  'infra/portable/nginx.conf.template',
]);
const rootSources = new Set(['package.json', 'package-lock.json', 'index.html', 'vite.config.js', 'postcss.config.js', 'tailwind.config.js', 'backend/go.mod', 'backend/go.sum', 'scripts/seo/vite-plugin.mjs', 'scripts/seo/validate.mjs', 'public/_headers', 'public/_redirects']);
const forbidden = /(^|\/)(\.env[^/]*|node_modules|secrets?|\.git|dist|test-results)(\/|$)|\.(?:db|sqlite\w*|pem|key|pfx|exe|zip|tar|gz)$/i;
export function isBuildSource(name) {
  if (typeof name !== 'string' || name.includes('\\') || name.includes('\0') || name.split('/').some(p => !p || p === '.' || p === '..') || forbidden.test(name)) return false;
  if (rootSources.has(name)) return true;
  if (/^backend\/(cmd\/(server|ha-schema|healthcheck)|internal|pkg)\/.+\.go$/.test(name)) return !name.endsWith('_test.go');
  if (/^src\/.+\.(?:jsx?|tsx?|css|svg|png|jpe?g|webp|woff2?)$/i.test(name)) return true;
  return /^public\/.+\.(?:js|css|json|html|svg|png|jpe?g|webp|gif|ico|woff2?|mp3|ogg|wav|webmanifest|txt|xml)$/i.test(name);
}
export const sha256 = data => createHash('sha256').update(data).digest('hex');
export function manifestHash(files) { return sha256(JSON.stringify(files)); }

async function safeInput(root, name) {
  if (path.isAbsolute(name) || name.includes('\\') || name.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Unsafe source path');
  let current = root;
  for (const piece of name.split('/')) {
    current = path.join(current, piece);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`Symlink source refused: ${name}`);
  }
  const stat = await lstat(current);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Non-regular or hardlinked source refused: ${name}`);
  return current;
}

// Captures current reviewed working-tree bytes, including modified owned work.
// Does not use git archive (which would silently lose new/modified HA sources).
export async function createBuildContext({ destination, root = repositoryRoot } = {}) {
  if (!destination || !path.isAbsolute(destination)) throw new Error('Absolute context destination required');
  root = await realpath(root);
  const dest = path.resolve(destination);
  const relative = path.relative(root, dest);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Build context must be outside repository');
  // Refuse a symlinked destination parent before writing any source bytes.
  await noContextSymlinks(path.dirname(dest));
  // mkdir must fail if this context already exists. Never mix with old files.
  await mkdir(dest, { mode: 0o700 });
  const { stdout } = await exec('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const files = [...new Set([...stdout.split('\0').filter(isBuildSource), ...reviewedNewSources, ...packagingSources])].sort();
  const manifest = [];
  for (const name of files) {
    const source = await safeInput(root, name);
    const data = await readFile(source);
    const target = path.join(dest, ...name.split('/'));
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, data, { flag: 'wx', mode: 0o600 });
    manifest.push({ path: name, bytes: data.length, sha256: sha256(data) });
  }
  // No broad COPY rules can escape this closed context.
  const ignore = Buffer.from('**/.env*\n**/*_test.go\n**/*.db\n**/*.sqlite*\n**/secrets/**\n');
  await writeFile(path.join(dest, '.dockerignore'), ignore, { flag: 'wx', mode: 0o600 });
  manifest.push({ path: '.dockerignore', bytes: ignore.length, sha256: sha256(ignore) });
  manifest.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const sourceSha = manifestHash(manifest);
  return { version: 1, sourceSha, buildId: sourceSha, files: manifest, context: dest };
}

async function noContextSymlinks(directory) {
  let current = path.resolve(directory);
  for (;;) {
    if ((await lstat(current)).isSymbolicLink()) throw new Error('Symlink context path');
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export async function verifyBuildContext(manifest) {
  if (manifest?.version !== 1 || !Array.isArray(manifest.files) || manifestHash(manifest.files) !== manifest.sourceSha || manifest.buildId !== manifest.sourceSha || !/^[a-f0-9]{64}$/.test(manifest.sourceSha)) throw new Error('Invalid source manifest');
  const expected = new Set(manifest.files.map(f => f.path));
  if (expected.size !== manifest.files.length) throw new Error('Duplicate manifest paths');
  for (const name of [...rootSources, ...reviewedNewSources, ...packagingSources, '.dockerignore']) if (!expected.has(name)) throw new Error('Incomplete source manifest');
  async function walk(directory, prefix = '') {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (item.isSymbolicLink()) throw new Error('Symlink in build snapshot');
      if (item.isDirectory()) await walk(path.join(directory, item.name), `${name}/`);
      else if (!expected.has(name)) throw new Error(`Unexpected file in sanitized context: ${name}`);
    }
  }
  await noContextSymlinks(manifest.context);
  await walk(manifest.context);
  for (const entry of manifest.files) {
    if (!isBuildSource(entry.path) && !packagingSources.includes(entry.path) && entry.path !== '.dockerignore') throw new Error('Unreviewed manifest path');
    const bytes = await readFile(await safeInput(manifest.context, entry.path));
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) throw new Error(`Source snapshot changed: ${entry.path}`);
  }
  return true;
}
