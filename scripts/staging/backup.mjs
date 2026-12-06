import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, closeSync, statSync } from 'node:fs';
import path from 'node:path';
import { compose, privateDir, output, run, root, release } from './manage.mjs';

function target() {
  const r = compose(['ps', '-q', 'db'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const id = r.stdout.toString().trim();
  if (!id) throw new Error('Staging DB not running');
  const data = JSON.parse(output('docker', ['inspect', id]))[0];
  if (data.Config.Labels['com.docker.compose.project'] !== 'unifind-staging' || data.Config.Labels['com.docker.compose.service'] !== 'db') throw new Error('Wrong backup target');
  const e = data.Config.Env;
  if (!e.includes('POSTGRES_DB=unifind_staging') || !e.includes('POSTGRES_USER=unifind_staging')) throw new Error('Wrong database');
  return id;
}
function exec(id, args, options = {}) { return run('docker', ['exec', id, ...args], options); }
function sql(id, db, query) { return output('docker', ['exec', id, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'unifind_staging', '-d', db, '-At', '-c', query]); }
const action = process.argv[2];
try {
  const id = target();
  const dir = path.join(privateDir, 'backups'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (action === 'backup') {
    const file = path.join(dir, `staging-${new Date().toISOString().replaceAll(/[:.]/g, '-')}.dump`);
    const fd = openSync(file, 'wx', 0o600);
    try { exec(id, ['pg_dump', '-U', 'unifind_staging', '-d', 'unifind_staging', '--format=custom', '--no-owner', '--no-acl'], { stdio: ['ignore', fd, 'pipe'] }); } finally { closeSync(fd); }
    if (statSync(file).size < 100) throw new Error('Empty backup');
    const verify = openSync(file, 'r');
    try { run('docker', ['exec', '-i', id, 'pg_restore', '--list'], { stdio: [verify, 'ignore', 'pipe'] }); } finally { closeSync(verify); }
    writeFileSync(`${file}.json`, JSON.stringify({ project: 'unifind-staging', database: 'unifind_staging', commit: release(), createdAt: new Date().toISOString(), sha256: createHash('sha256').update(readFileSync(file)).digest('hex'), tables: sql(id, 'unifind_staging', "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename") }, null, 2), { mode: 0o600 });
    console.log('Staging backup verified; stored in external private backups directory');
  } else if (action === 'rehearse') {
    const file = path.resolve(process.argv[3] || '');
    if (!file.startsWith(dir + path.sep) || !existsSync(`${file}.json`)) throw new Error('Only registered staging backups accepted');
    const metadata = JSON.parse(readFileSync(`${file}.json`));
    if (metadata.project !== 'unifind-staging' || metadata.database !== 'unifind_staging' || metadata.sha256 !== createHash('sha256').update(readFileSync(file)).digest('hex')) throw new Error('Backup scope/checksum mismatch');
    const db = `unifind_staging_rehearsal_${metadata.sha256.slice(0, 12)}`;
    if (sql(id, 'postgres', `SELECT count(*) FROM pg_database WHERE datname='${db}'`) !== '0') throw new Error('Rehearsal DB already exists; refusing to overwrite');
    exec(id, ['createdb', '-U', 'unifind_staging', db]);
    const fd = openSync(file, 'r');
    try { run('docker', ['exec', '-i', id, 'pg_restore', '-U', 'unifind_staging', '-d', db, '--exit-on-error', '--single-transaction', '--no-owner', '--no-acl'], { stdio: [fd, 'ignore', 'pipe'] }); } finally { closeSync(fd); }
    const tables = sql(id, db, "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
    if (tables !== metadata.tables) throw new Error('Restored tables differ');
    const counts = sql(id, db, 'SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM items), (SELECT count(*) FROM uploaded_images)');
    mkdirSync(path.join(root, 'test-results/staging-setup'), { recursive: true });
    writeFileSync(path.join(root, 'test-results/staging-setup/restore.json'), JSON.stringify({ project: 'unifind-staging', target: db, tablesVerified: true, counts, checksumVerified: true, time: new Date().toISOString() }, null, 2));
    console.log('Restore rehearsal PASS; separate rehearsal database retained for review');
  } else throw new Error('Actions: backup | rehearse <absolute staging dump path>');
} catch (e) { console.error(e.message); process.exitCode = 1; }
