import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { compose, output, run, evidence, privateDir, health, root } from './manage.mjs';
const results = [];
function check(name, passed) { results.push({ name, passed: !!passed }); if (!passed) throw new Error(name); }
const origin = 'http://127.0.0.1:5180';
try {
  await health(); check('DB-aware readiness', true);
  const ids = compose(['ps', '-q'], { stdio: ['ignore', 'pipe', 'pipe'] }).stdout.toString().trim().split(/\s+/);
  const containers = JSON.parse(output('docker', ['inspect', ...ids]));
  check('Only three staging services', containers.length === 3 && containers.every(c => c.Config.Labels['com.docker.compose.project'] === 'unifind-staging'));
  for (const c of containers) {
    const service = c.Config.Labels['com.docker.compose.service'];
    check(`${service} port isolation`, service === 'frontend' ? c.HostConfig.PortBindings['80/tcp'][0].HostIp === '127.0.0.1' && c.HostConfig.PortBindings['80/tcp'][0].HostPort === '5180' : Object.keys(c.HostConfig.PortBindings || {}).length === 0);
    check(`${service} bounded logs`, c.HostConfig.LogConfig.Config['max-size'] === '10m' && c.HostConfig.LogConfig.Config['max-file'] === '3');
  }
  const networks = JSON.parse(output('docker', ['network', 'inspect', 'unifind-staging_database', 'unifind-staging_app']));
  check('Database/app internal networks', networks.every(n => n.Internal));
  const cross = await fetch(`${origin}/api/v1/items`, { headers: { Origin: 'https://not-staging.example' } });
  check('Cross-origin blocked without CORS', cross.status === 403 && !cross.headers.has('access-control-allow-origin'));
  const same = await fetch(`${origin}/api/v1/items`, { headers: { Origin: origin } });
  check('Same-origin allowed, no wildcard CORS', same.status === 200 && !same.headers.has('access-control-allow-origin'));
  check('SPA deep link', (await fetch(`${origin}/saved-items`)).status === 200);
  check('Guest admin denied', (await fetch(`${origin}/api/v1/admin/stats`)).status === 401);
  const suffix = randomBytes(6).toString('hex');
  const auth = await fetch(`${origin}/api/v1/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Staging Docker smoke', email: `docker-${suffix}@example.test`, password: randomBytes(24).toString('hex') }) });
  check('Staging-only register', auth.status === 201);
  const { data } = await auth.json();
  const form = new FormData();
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  form.append('image', new Blob([bytes], { type: 'image/png' }), 'staging-docker.png');
  const up = await fetch(`${origin}/api/v1/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${data.token}` }, body: form });
  check('Staging DB-backed upload', up.status === 201);
  const uploaded = (await up.json()).data;
  const download = await fetch(`${origin}${uploaded.url}`, { headers: { Authorization: `Bearer ${data.token}` } });
  check('Upload byte checksum', download.ok && createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex') === createHash('sha256').update(bytes).digest('hex'));
  run(process.execPath, ['scripts/staging/backup.mjs', 'backup']);
  const backupDir = path.join(privateDir, 'backups');
  const latest = readdirSync(backupDir).filter(f => f.endsWith('.dump')).sort().at(-1);
  run(process.execPath, ['scripts/staging/backup.mjs', 'rehearse', path.join(backupDir, latest)]);
  check('Backup + separate DB restore rehearsal', true);
  // Compare restored upload bytes within staging DB; never export payload to evidence.
  const db = containers.find(c => c.Config.Labels['com.docker.compose.service'] === 'db').Id;
  const restoredDB = JSON.parse(readFileSync(path.join(evidence, 'restore.json'))).target;
  if (!/^unifind_staging_rehearsal_[a-f0-9]{12}$/.test(restoredDB)) throw new Error('Unexpected restore target');
  const digest = output('docker', ['exec', db, 'psql', '-U', 'unifind_staging', '-d', restoredDB, '-At', '-c', `SELECT encode(data,'hex') FROM uploaded_images WHERE id='${uploaded.id}'`]);
  check('Restore retains upload bytes', digest === bytes.toString('hex'));
  const blocked = spawnSync(process.execPath, ['scripts/staging/manage.mjs', 'tunnel'], { cwd: root, env: { ...process.env, STAGING_ACCESS_VERIFIED: 'false' }, encoding: 'utf8' });
  check('Tunnel blocked without Access', blocked.status === 1 && blocked.stderr.includes('FAIL CLOSED'));
} catch (e) {
  results.push({ name: e.message, passed: false }); console.error(e.message); process.exitCode = 1;
} finally { writeFileSync(path.join(evidence, 'docker-smoke.json'), JSON.stringify({ time: new Date().toISOString(), results }, null, 2)); }
