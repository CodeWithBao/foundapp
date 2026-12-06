import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, createHmac } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile, rename, rm, realpath, chmod } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createBuildContext, verifyBuildContext, repositoryRoot, sha256 } from './build-context.mjs';

const exec = promisify(execFile);
const secretNames = ['postgres_password', 'database_url', 'jwt_secret', 'proxy_secret'];
const imageId = /^sha256:[a-f0-9]{64}$/;
const digest = /^[a-f0-9]{64}$/;
const modeLabel = 'org.unifind.portable.mode';
const projectLabel = 'org.unifind.portable.project';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Deliberately do not inherit .env, COMPOSE_*, DOCKER_HOST/CONTEXT, VITE_*,
// database URLs, credentials, proxy environment or arbitrary build arguments.
function childEnv(extra = {}) {
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'PROGRAMDATA', 'PROGRAMFILES', 'ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)', 'COMMONPROGRAMFILES']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra, COMPOSE_DISABLE_ENV_FILE: '1' };
}
async function command(program, args, { env = {}, timeout = 120000 } = {}) {
  try {
    return (await exec(program, args, { cwd: path.parse(repositoryRoot).root, env: childEnv(env), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout, windowsHide: true })).stdout.trim();
  } catch {
    // Docker/build logs can contain values supplied by third-party tools. Never
    // relay inherited output or include secret contents in errors.
    throw new Error(`${program} ${args[0] || ''} failed; check local Docker prerequisites/build inputs (captured output withheld)`);
  }
}
async function jsonDocker(args) { return JSON.parse(await command('docker', args)); }
async function prerequisites() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or newer required; no automatic installation');
  const contexts = await jsonDocker(['context', 'inspect']);
  const endpoint = contexts?.[0]?.Endpoints?.docker?.Host || '';
  if (!/^(unix:\/\/\/|npipe:\/\/)/.test(endpoint)) throw new Error('Only a local Docker Engine/Desktop context is allowed, not a remote Docker host');
  const server = await jsonDocker(['version', '--format', '{{json .Server}}']);
  if (server.Os !== 'linux' || !['amd64', 'arm64'].includes(server.Arch)) throw new Error('Docker must run Linux amd64/arm64 containers');
  await command('docker', ['compose', 'version']);
  return `linux/${server.Arch}`;
}
function inside(root, target) {
  const rel = path.relative(root, target);
  return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
async function noLinks(target) {
  let current = path.resolve(target);
  for (;;) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('Symlink/junction private paths are refused'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
async function windowsPrivacy(target, create, directory = true) {
  // No secret bytes are passed to PowerShell; only the private directory path.
  const script = `$ErrorActionPreference='Stop'; $p=$env:UF_PRIVATE_DIR; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $system=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'); ${create ? "$a=[System.Security.AccessControl.DirectorySecurity]::new(); $a.SetOwner($sid); $a.SetAccessRuleProtection($true,$false); foreach($s in @($sid,$system)) { $r=[System.Security.AccessControl.FileSystemAccessRule]::new($s,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $a.AddAccessRule($r) }; Set-Acl -LiteralPath $p -AclObject $a;" : ''} $a=Get-Acl -LiteralPath $p; if($a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Private owner required' }; ${directory ? "if(-not $a.AreAccessRulesProtected) { throw 'Inherited ACL refused' };" : ''} foreach($r in $a.Access) { if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,$system.Value)) { throw 'Non-private ACL refused' } }`;
  await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { UF_PRIVATE_DIR: target } });
}
async function privateDirectory(target) {
  await noLinks(target);
  let created = false;
  try { await mkdir(target, { mode: 0o700 }); created = true; }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  const stat = await lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Private directory required');
  if (process.platform === 'win32') await windowsPrivacy(target, created);
  else if ((stat.mode & 0o077) || stat.uid !== process.getuid()) throw new Error('Private directory requires owner-only 0700 permissions');
}
async function regularFile(file, { delivery = false } = {}) {
  await noLinks(file);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Private regular file required');
  if (process.platform === 'win32') await windowsPrivacy(file, false, false);
  else if (stat.uid !== process.getuid() || (!delivery && (stat.mode & 0o077))) throw new Error('Private file requires owner-only permissions');
  return readFile(file, 'utf8');
}
async function readJSON(file) { return JSON.parse(await regularFile(file)); }
async function exists(file) { try { await lstat(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
async function atomicJSON(file, data) {
  if (await exists(file)) await regularFile(file);
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, file);
}
async function workspace(options) {
  if (!options.home || typeof options.home !== 'string' || !path.isAbsolute(options.home)) throw new Error('An absolute private --home outside the repository is required');
  const home = path.resolve(options.home);
  await noLinks(home);
  const repo = await realpath(repositoryRoot);
  if (inside(repo, home) || inside(home, repo)) throw new Error('Home must be outside and not an ancestor of the repository');
  await privateDirectory(home);
  const canonical = await realpath(home);
  const work = path.join(canonical, 'full-local');
  await privateDirectory(work);
  const project = `unifind-local-${sha256(process.platform === 'win32' ? canonical.toLowerCase() : canonical).slice(0, 16)}`;
  return { home: canonical, work, project, stateFile: path.join(work, 'state.json'), manifestFile: path.join(work, 'manifest.json'), secrets: path.join(work, 'secrets'), delivery: path.join(work, 'runtime-secrets') };
}
async function locked(options, action) {
  const w = await workspace(options);
  const lock = path.join(w.work, '.operation-lock');
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw new Error('Another full-local operation is running, or a stale .operation-lock needs operator review'); }
  try { return await action(w); } finally { await rm(lock, { recursive: true }); }
}
function settings(options) {
  const port = options.port === undefined ? 5173 : Number(options.port);
  const bind = options.bind ?? '127.0.0.1';
  const allowLan = options.allowLan === true;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Frontend port must be an integer between 1024 and 65535');
  if (net.isIP(bind) !== 4 || (bind !== '127.0.0.1' && !allowLan)) throw new Error('Bind must be IPv4; non-loopback requires explicit allowLan:true');
  if (bind !== '127.0.0.1' && bind !== '0.0.0.0' && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(bind)) throw new Error('LAN binding accepts only private IPv4 addresses or 0.0.0.0');
  return { port, bind, allowLan };
}
async function state(w) {
  if (!await exists(w.stateFile)) return null;
  const s = await readJSON(w.stateFile);
  if (s.version !== 1 || s.project !== w.project || !/^localtest-[a-f0-9]{32}$/.test(s.databaseId) || JSON.stringify(settings(s)) !== JSON.stringify({ port: s.port, bind: s.bind, allowLan: s.allowLan })) throw new Error('Invalid full-local state; operator review required');
  return s;
}
function owned(object, w) {
  const labels = object?.Config?.Labels || object?.Labels || {};
  return labels[modeLabel] === 'full-local' && labels[projectLabel] === w.project;
}
async function volume(w) {
  const name = `${w.project}-test-db`;
  const names = (await command('docker', ['volume', 'ls', '--format', '{{.Name}}'])).split(/\s+/);
  if (!names.includes(name)) return null;
  const values = await jsonDocker(['volume', 'inspect', name]);
  if (!values?.[0] || !owned(values[0], w)) throw new Error('Existing volume has different ownership; refusing to use it');
  return values[0];
}
async function requireSecrets(w) {
  await privateDirectory(w.secrets);
  const values = {};
  for (const name of secretNames) {
    try { values[name] = (await regularFile(path.join(w.secrets, name))).trim(); }
    catch { throw new Error('Full-local secret missing/unsafe. Existing data is never reset and secrets are never silently replaced; restore this home backup'); }
  }
  for (const name of ['postgres_password', 'jwt_secret', 'proxy_secret']) if (!digest.test(values[name])) throw new Error('Generated local-test secret format invalid');
  const expected = `postgresql://unifind_localtest:${values.postgres_password}@postgres:5432/unifind_localtest?sslmode=disable`;
  if (values.database_url !== expected) throw new Error('Only the isolated local-test PostgreSQL URL is allowed');
  return values;
}
async function setup(w, options) {
  await prerequisites();
  let s = await state(w);
  const db = await volume(w);
  if (!s) {
    if (db || await exists(w.secrets)) throw new Error('Existing database/secrets without matching state; restore home, never regenerate');
    s = { version: 1, project: w.project, databaseId: `localtest-${randomBytes(16).toString('hex')}`, ...settings(options), createdAt: new Date().toISOString() };
    await privateDirectory(w.secrets);
    const values = Object.fromEntries(['postgres_password', 'jwt_secret', 'proxy_secret'].map(name => [name, randomBytes(32).toString('hex')]));
    values.database_url = `postgresql://unifind_localtest:${values.postgres_password}@postgres:5432/unifind_localtest?sslmode=disable`;
    for (const name of secretNames) await writeFile(path.join(w.secrets, name), `${values[name]}\n`, { flag: 'wx', mode: 0o600 });
    await atomicJSON(w.stateFile, s);
  } else {
    await requireSecrets(w);
    if (['port', 'bind', 'allowLan'].some(key => options[key] !== undefined)) {
      const next = settings({ ...s, ...options });
      const running = await containers(w);
      if (running.some(c => c.State?.Running) && (next.port !== s.port || next.bind !== s.bind)) throw new Error('Stop this project before changing its frontend binding');
      s = { ...s, ...next };
      await atomicJSON(w.stateFile, s);
    }
  }
  await requireSecrets(w);
  return s;
}
async function deliverySecrets(w) {
  const values = await requireSecrets(w);
  await privateDirectory(w.delivery);
  for (const name of secretNames) {
    const file = path.join(w.delivery, name);
    if (await exists(file)) {
      const previous = await regularFile(file, { delivery: true });
      if (previous !== `${values[name]}\n`) throw new Error('Runtime secret copy changed; operator review required');
    } else await writeFile(file, `${values[name]}\n`, { flag: 'wx', mode: 0o444 });
    // Compose local secrets are bind mounts: uid/mode remapping is not supported.
    // Parent directory is 0700/owner ACL. Container sees only its allowed files.
    if (process.platform !== 'win32') await chmod(file, 0o444);
  }
}
async function containers(w) {
  const ids = (await command('docker', ['ps', '-aq', '--filter', `label=${modeLabel}=full-local`, '--filter', `label=${projectLabel}=${w.project}`])).split(/\s+/).filter(Boolean);
  if (!ids.length) return [];
  const objects = await jsonDocker(['inspect', ...ids]);
  if (objects.some(c => !owned(c, w) || c.Config?.Labels?.['com.docker.compose.project'] !== w.project)) throw new Error('Container ownership mismatch');
  return objects;
}
async function checkProject(w) {
  const ids = (await command('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${w.project}`])).split(/\s+/).filter(Boolean);
  if (ids.length && (await jsonDocker(['inspect', ...ids])).some(c => !owned(c, w))) throw new Error('Compose project contains foreign containers; refusing to act');
  await volume(w);
  const networks = (await command('docker', ['network', 'ls', '--format', '{{.Name}}'])).split(/\s+/);
  for (const suffix of ['database', 'frontend']) {
    const name = `${w.project}_${suffix}`;
    if (networks.includes(name)) {
      const [network] = await jsonDocker(['network', 'inspect', name]);
      if (!owned(network, w) || network.Labels?.['com.docker.compose.project'] !== w.project) throw new Error('Existing network has different ownership; refusing to use it');
    }
  }
  return containers(w);
}
async function inspectImage(id, sourceSha, buildId, platform) {
  if (!imageId.test(id)) throw new Error('Immutable sha256 image ID required');
  const [image] = await jsonDocker(['image', 'inspect', id]);
  if (image.Id !== id || `${image.Os}/${image.Architecture}` !== platform) throw new Error('Image platform/identity mismatch');
  if (sourceSha && (image.Config?.Labels?.['org.unifind.source-sha'] !== sourceSha || image.Config?.Labels?.['org.unifind.build-id'] !== buildId)) throw new Error('Image source/build labels mismatch');
  return image;
}
async function loadManifest(w) {
  if (!await exists(w.manifestFile)) return null;
  const m = await readJSON(w.manifestFile);
  if (m.version !== 1 || !digest.test(m.sourceSha) || m.buildId !== m.sourceSha || !['linux/amd64', 'linux/arm64'].includes(m.platform) || !inside(path.join(w.work, 'builds'), m.source?.context || '') || m.source?.sourceSha !== m.sourceSha) throw new Error('Invalid image/source manifest');
  await verifyBuildContext(m.source);
  const compose = await regularFile(path.join(w.work, 'compose.yml'));
  if (sha256(compose) !== m.composeSha) throw new Error('Compose snapshot differs from immutable build manifest');
  for (const name of ['frontend', 'backend', 'postgres']) await inspectImage(m.images?.[name]?.id || '', name === 'postgres' ? null : m.sourceSha, m.buildId, m.platform);
  return m;
}
async function build(w, options) {
  const platform = await prerequisites();
  await setup(w, options);
  const platforms = options.platforms ?? ['linux/amd64'];
  if (!Array.isArray(platforms) || !platforms.length || new Set(platforms).size !== platforms.length || platforms.some(p => !['linux/amd64', 'linux/arm64'].includes(p))) throw new Error('Build platforms must be linux/amd64 and/or linux/arm64');
  if (!options.multiarch && (platforms.length !== 1 || platforms[0] !== platform)) throw new Error(`Native load requires ${platform}; use multiarch:true for OCI archives`);
  if ((await checkProject(w)).some(c => c.State?.Running)) throw new Error('Stop this full-local project before building/replacing its manifest');
  const builds = path.join(w.work, 'builds');
  await privateDirectory(builds);
  const buildDir = path.join(builds, `${Date.now()}-${randomBytes(6).toString('hex')}`);
  await privateDirectory(buildDir);
  const source = await createBuildContext({ destination: path.join(buildDir, 'context') });
  await verifyBuildContext(source);
  const images = {};
  const archives = [];
  for (const [name, dockerfile] of [['frontend', 'infra/portable/frontend.Dockerfile'], ['backend', 'infra/failover/backend.Dockerfile']]) {
    const tag = `unifind-local-${name}:${source.buildId}`;
    const args = ['buildx', 'build', '--platform', platform, '--load', '--provenance=false', '-f', path.join(source.context, dockerfile), '--build-arg', `BUILD_ID=${source.buildId}`, '--build-arg', `SOURCE_SHA=${source.sourceSha}`, '--label', `org.unifind.source-sha=${source.sourceSha}`, '--label', `org.unifind.build-id=${source.buildId}`, '-t', tag, source.context];
    await command('docker', args, { timeout: 1200000 });
    const [image] = await jsonDocker(['image', 'inspect', tag]);
    await inspectImage(image.Id, source.sourceSha, source.buildId, platform);
    images[name] = { id: image.Id, tag, repoDigests: image.RepoDigests || [] };
    if (options.multiarch) {
      const archive = path.join(buildDir, `${name}-linux.oci.tar`);
      await command('docker', ['buildx', 'build', '--platform', platforms.join(','), '--provenance=false', '-f', path.join(source.context, dockerfile), '--build-arg', `BUILD_ID=${source.buildId}`, '--build-arg', `SOURCE_SHA=${source.sourceSha}`, '--output', `type=oci,dest=${archive}`, source.context], { timeout: 1200000 });
      const bytes = await readFile(archive);
      archives.push({ name, path: archive, platforms, bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  // This is a NEW isolated test database, never an externally configured target.
  await command('docker', ['pull', '--platform', platform, 'postgres:17.7-alpine'], { timeout: 600000 });
  const [pg] = await jsonDocker(['image', 'inspect', 'postgres:17.7-alpine']);
  await inspectImage(pg.Id, null, null, platform);
  images.postgres = { id: pg.Id, tag: 'postgres:17.7-alpine', repoDigests: pg.RepoDigests || [] };
  const compose = await readFile(path.join(source.context, 'docker-compose.full-local.yml'), 'utf8');
  const composeFile = path.join(w.work, 'compose.yml');
  if (await exists(composeFile)) await regularFile(composeFile);
  await writeFile(composeFile, compose, { mode: 0o600 });
  const manifest = { version: 1, sourceSha: source.sourceSha, buildId: source.buildId, platform, images, source, archives, composeSha: sha256(compose), builtAt: new Date().toISOString() };
  await atomicJSON(path.join(buildDir, 'manifest.json'), manifest);
  await atomicJSON(w.manifestFile, manifest);
  return manifest;
}
function composeEnv(w, s, m) {
  return { UF_PROJECT: w.project, UF_DATABASE_ID: s.databaseId, UF_BUILD_ID: m.buildId, UF_BIND: s.bind, UF_PORT: String(s.port), UF_WEB_ORIGIN: `http://${s.bind === '0.0.0.0' ? '127.0.0.1' : s.bind}:${s.port}`, UF_FRONTEND_IMAGE: m.images.frontend.id, UF_BACKEND_IMAGE: m.images.backend.id, UF_POSTGRES_IMAGE: m.images.postgres.id, UF_SECRET_DIR: w.delivery.replaceAll('\\', '/') };
}
async function compose(w, s, m, args) {
  return command('docker', ['compose', '--project-name', w.project, '--project-directory', w.work, '--env-file', path.join(w.work, 'empty.env'), '-f', path.join(w.work, 'compose.yml'), ...args], { env: composeEnv(w, s, m), timeout: 240000 });
}
async function freePort(bind, port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Frontend port ${port} is occupied/unavailable; no process will be killed`)));
    server.listen({ host: bind, port, exclusive: true }, () => server.close(resolve));
  });
}
function safeView(w, s, m, values = []) {
  return { mode: 'full-local', home: w.home, project: w.project, configured: !!s, url: s ? `http://${s.bind === '0.0.0.0' ? '127.0.0.1' : s.bind}:${s.port}` : null, bind: s?.bind, port: s?.port, allowLan: s?.allowLan, databaseId: s?.databaseId, buildId: m?.buildId, sourceSha: m?.sourceSha, manifestPath: m ? w.manifestFile : null, services: values.map(c => ({ service: c.Config.Labels['com.docker.compose.service'], state: c.State.Status, health: c.State.Health?.Status || null, exitCode: c.State.ExitCode })) };
}
async function readiness(w, s, m) {
  const values = await containers(w);
  for (const name of ['postgres', 'backend', 'web']) {
    const matches = values.filter(c => c.Config.Labels['com.docker.compose.service'] === name);
    if (matches.length !== 1 || !matches[0].State.Running || matches[0].State.Health?.Status !== 'healthy' || matches[0].Image !== m.images[name === 'web' ? 'frontend' : name].id) return false;
  }
  const init = values.find(c => c.Config.Labels['com.docker.compose.service'] === 'schema-init');
  if (!init || init.State.Running || init.State.ExitCode !== 0 || init.Image !== m.images.backend.id) return false;
  const host = s.bind === '0.0.0.0' ? '127.0.0.1' : s.bind;
  const nonce = randomBytes(16).toString('hex');
  const response = await fetch(`http://${host}:${s.port}/api/ready`, { signal: AbortSignal.timeout(4000), redirect: 'error', headers: { 'X-Gateway-Challenge': nonce } });
  if (response.status !== 200) return false;
  const result = await response.json();
  const secrets = await requireSecrets(w);
  const auth = createHmac('sha256', secrets.jwt_secret).update(`unifind-ha-auth-v1\n${s.databaseId}\nHS256\nrbac-v1`).digest('hex');
  if (result.status !== 'ok' || result.db !== 'ok' || result.schema !== 'ok' || result.source_id !== s.databaseId || result.build !== m.buildId || result.schema_contract !== 'unifind-schema-ha-v1' || result.api_contract !== 'unifind-v1' || result.account_policy !== 'rbac-v1' || result.auth_fingerprint !== auth) return false;
  const canonical = ['unifind-ready-v1', nonce, result.status, result.db, result.schema, result.source_id, result.auth_fingerprint, result.build, result.account_policy, result.api_contract, result.schema_contract].join('\n');
  if (result.proof !== createHmac('sha256', secrets.proxy_secret).update(canonical).digest('hex')) return false;
  const page = await fetch(`http://${host}:${s.port}/`, { signal: AbortSignal.timeout(4000), redirect: 'error' });
  return page.status === 200 && (page.headers.get('content-type') || '').includes('text/html') && (await page.text()).includes('id="root"');
}

export async function setupFullLocal(options = {}) {
  return locked(options, async w => safeView(w, await setup(w, options), null));
}
export async function buildFullLocal(options = {}) {
  return locked(options, async w => {
    const m = await build(w, options);
    return { ...safeView(w, await state(w), m), images: m.images, archives: m.archives, platform: m.platform };
  });
}
export async function startFullLocal(options = {}) {
  return locked(options, async w => {
    const s = await setup(w, options);
    const platform = await prerequisites();
    const values = await checkProject(w);
    const web = values.find(c => c.Config.Labels['com.docker.compose.service'] === 'web' && c.State.Running);
    // Refuse an occupied host port before any potentially expensive build.
    if (!web) await freePort(s.bind, s.port);
    let m = await loadManifest(w);
    if (!m) m = await build(w, { ...options, platforms: options.platforms ?? [platform] });
    if (m.platform !== platform) throw new Error('Manifest platform differs from Docker Engine; build native images explicitly');
    if (web) {
      if (await readiness(w, s, m)) return { ...safeView(w, s, m, values), ready: true };
      throw new Error('Existing frontend is running but readiness failed; inspect/stop this exact project, do not replace another process');
    }
    await freePort(s.bind, s.port);
    await deliverySecrets(w);
    const empty = path.join(w.work, 'empty.env');
    if (await exists(empty)) { if (await regularFile(empty) !== '') throw new Error('Ambient environment file refused'); }
    else await writeFile(empty, '', { flag: 'wx', mode: 0o600 });
    await compose(w, s, m, ['config', '--quiet']);
    // Explicit reviewed schema-init is a dependency, never runtime AutoMigrate.
    await compose(w, s, m, ['up', '-d', '--pull', 'never', '--no-build']);
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline) {
      try { if (await readiness(w, s, m)) return { ...safeView(w, s, m, await containers(w)), ready: true }; }
      catch { /* transient readiness failures are not success */ }
      const current = await containers(w);
      if (current.some(c => c.Config.Labels['com.docker.compose.service'] === 'schema-init' && c.State.Status === 'exited' && c.State.ExitCode !== 0)) throw new Error('Explicit schema initialization failed; database preserved for operator review');
      await sleep(2000);
    }
    throw new Error('Full-local readiness timed out; containers/data retained for diagnosis. No fake success or automatic reset');
  });
}
export async function stopFullLocal(options = {}) {
  return locked(options, async w => {
    await prerequisites();
    const s = await state(w);
    const values = await checkProject(w);
    // Exact doubly-labeled IDs only. Never compose down, volume deletion or a
    // broad project-name prefix. Works even when images/secrets are missing.
    if (values.some(c => c.State.Running)) await command('docker', ['stop', '--time', '20', ...values.filter(c => c.State.Running).map(c => c.Id)], { timeout: 120000 });
    return { ...safeView(w, s, null, await containers(w)), stopped: true, dataPreserved: true };
  });
}
export async function statusFullLocal(options = {}) {
  return locked(options, async w => {
    await prerequisites();
    const s = await state(w);
    if (!s) return { ...safeView(w, null, null), ready: false };
    await requireSecrets(w);
    const m = await loadManifest(w);
    const values = await checkProject(w);
    let ready = false;
    if (m) { try { ready = await readiness(w, s, m); } catch { ready = false; } }
    return { ...safeView(w, s, m, values), ready };
  });
}
