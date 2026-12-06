import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, createReadStream, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approvedPsql, localConfig, parsePsqlOutput, PSQL_ARGS, reportInventory, SafeError } from './dry-run.mjs';
import { CHECKS, D1_BUDGETS } from './inventory.mjs';
import { CHUNK_BYTES, CONTRACT as MAP_CONTRACT, MAPPING, MAX_MEDIA_BYTES, POLICY, projected, quote, sha256, SOURCE_MAP, TRANSFER_SQL } from './transfer-map.mjs';

const WINDOWS = process.platform === 'win32';
const REPO = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const MIGRATIONS = new URL('../../worker/migrations/', import.meta.url);
const TAG = 'unifind-offline-d1';
const VERSION = 1;
const MAX_LINE = 27 * 1024 * 1024; // max media base64 plus up to 6x JSON escaping of a D1-sized metadata row
const MAX_INVENTORY = 128 * 1024;
const ROW_OVERHEAD = 512; // conservative headroom for SQLite record headers, not physical DB sizing
const byName = new Map(MAPPING.map((map, i) => [map.target, { ...map, i }]));
const media = byName.get('uploaded_images');
const chunks = byName.get('media_chunks');
const sizeIndex = media.columns.findIndex(({ name }) => name === 'size');
const hashIndex = media.columns.findIndex(({ type }) => type === 'media_hash');
const hash = () => createHash('sha256');
const digest = (h) => h.digest('hex');
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = (data) => `${JSON.stringify(data)}\n`;
const need = (condition, message) => { if (!condition) throw new SafeError(message); };
const malformed = 'Transfer stream is invalid, incomplete, or out of order.';

function statIfExists(name) {
  try { return lstatSync(name); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const isWithin = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
};
const localAbsolute = (name) => typeof name === 'string' && (WINDOWS
  ? /^[a-z]:[\\/]/i.test(name) && !name.slice(2).split(/[\\/]/).some((part) => /[:<>"|?*\x00-\x1f]/.test(part)
    || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part) || (!['.', '..'].includes(part) && /[ .]$/.test(part)))
  : name.startsWith('/') && !name.startsWith('//') && !name.includes('\0'));

function outsideRepository(name) {
  if (isWithin(REPO, name)) return false;
  const root = path.parse(name).root;
  for (let dir = path.dirname(name); dir !== root; dir = path.dirname(dir)) {
    if (statIfExists(path.join(dir, '.git'))) return false;
  }
  return !statIfExists(path.join(root, '.git'));
}

function safePath(input, kind) {
  try {
    if (!localAbsolute(input)) throw new Error();
    const requested = path.resolve(input);
    if (!outsideRepository(requested)) throw new Error();
    const parent = realpathSync(path.dirname(requested));
    const name = path.join(parent, path.basename(requested));
    const dir = statSync(parent);
    if (!dir.isDirectory() || !localAbsolute(name) || !outsideRepository(name)
        || (!WINDOWS && (dir.uid !== process.getuid() || (dir.mode & 0o077)))) throw new Error();
    const existing = statIfExists(name);
    if ((kind === 'new' && existing) || (kind === 'existing' && !existing)) throw new Error();
    if (existing && (!existing.isFile() || existing.nlink !== 1 || path.relative(name, realpathSync(name)) !== ''
        || (!WINDOWS && (existing.uid !== process.getuid() || (existing.mode & 0o077))))) throw new Error();
    return { name, parent, existing: Boolean(existing) };
  } catch {
    throw new SafeError('Use an absolute, trusted private local path outside Git repositories, with a regular private file or an unused filename as required. Symlink and hard-link files are not accepted.');
  }
}

function privateWrite(target, action) {
  const staging = mkdtempSync(path.join(target.parent, '.d1-transfer-'));
  const temporary = path.join(staging, 'private-artifact');
  return (async () => {
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      let result;
      try { result = await action(temporary, fd); } finally { closeSync(fd); }
      // Same filesystem; exclusive publish, even if a destination appeared while working.
      try { linkSync(temporary, target.name); } catch {
        throw new SafeError('Cannot publish to this destination. Use a new filename on a trusted local filesystem supporting hard links.');
      }
      return result;
    } finally { rmSync(staging, { recursive: true, force: true }); }
  })();
}

async function* lines(stream, crlf = false) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let parts = [];
  let length = 0;
  for await (const chunk of stream) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      length += part.length;
      need(length <= MAX_LINE, 'Transfer stream line exceeds the supported byte budget.');
      parts.push(part);
      if (newline < 0) break;
      let line;
      try { line = decoder.decode(Buffer.concat(parts, length)); } catch { throw new SafeError(malformed); }
      parts = [];
      length = 0;
      yield crlf && line.endsWith('\r') ? line.slice(0, -1) : line;
      start = end + 1;
    }
  }
  need(!length, malformed);
}

function readRecord(line, canonical = false) {
  let value;
  try { value = JSON.parse(line); } catch { throw new SafeError(malformed); }
  need(Array.isArray(value) && (!canonical || JSON.stringify(value) === line), malformed);
  return value;
}

function approvedInventory(metrics) {
  const report = reportInventory(metrics);
  // Auth credential classifications are advisory (no credential is exported).
  // The inline size finding describes the old schema; D1 uses chunked bytes.
  const blocked = report.findings.filter((key) => !(key.startsWith('auth.users.') && key !== 'auth.users.blank_email')
    && key !== 'blobs.uploaded_images.at_or_above_d1_value_row_budget'
    && key !== 'capacity.raw_blob_bytes_at_or_above_free_database_budget_if_inlined');
  if (blocked.length) throw new SafeError(`Blocking source inventory findings: ${blocked.join(', ')}`);
  need(BigInt(report.metrics['blobs.uploaded_images'].max_payload_bytes) <= BigInt(MAX_MEDIA_BYTES), 'Source media exceeds the 10 MiB upload limit.');
  return report;
}

function base64(value, limit) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(limit / 3) * 4) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length <= limit && bytes.toString('base64') === value ? bytes : null;
}
function evidence(value) {
  const decoded = JSON.parse(value);
  if (decoded !== null && (!Array.isArray(decoded) || !decoded.every((item) => typeof item === 'string' && item.isWellFormed() && !item.includes('\0')))) throw new Error();
  return JSON.stringify(decoded);
}
const validText = (value) => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
const utcPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const validUTC = (value) => typeof value === 'string' && utcPattern.test(value) && !value.startsWith('0000-')
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function validateRow(map, values) {
  need(Array.isArray(values) && values.length === map.columns.length, malformed);
  let storedBytes = ROW_OVERHEAD;
  for (const [i, { name, type, required }] of map.columns.entries()) {
    const value = values[i];
    const invalid = () => new SafeError(`Unsupported normalized value in ${map.target}.${name}.`);
    if (value === null && !required) continue;
    let valid = false;
    let bytes = 8;
    if (type === 'id') valid = Number.isSafeInteger(value) && value > 0;
    else if (type === 'int') valid = Number.isSafeInteger(value);
    else if (type === 'bool') valid = value === 0 || value === 1;
    else if (type === 'real') valid = Number.isFinite(value);
    else if (type === 'no_revocation') valid = value === 0;
    else if (type === 'legacy_media') { valid = value === 'general'; bytes = 7; }
    else if (type === 'unlinked') valid = false; // only NULL above
    else if (type === 'blob') {
      const decoded = base64(value, CHUNK_BYTES);
      valid = Boolean(decoded);
      bytes = decoded?.length;
    } else if (validText(value)) {
      valid = true;
      bytes = Buffer.byteLength(value);
      if (type === 'utc') valid = validUTC(value);
      else if (type === 'media_hash') valid = validHash(value);
      else if (type === 'json') {
        try { valid = evidence(value) === value; } catch { valid = false; }
      }
    }
    if (!valid) throw invalid();
    storedBytes += bytes;
  }
  need(storedBytes < D1_BUDGETS.string_blob_or_row_bytes, `Estimated D1 row size exceeds the limit in ${map.target}.`);
  return storedBytes;
}

function convertSourceRow(map, fields) {
  const count = projected(map).length;
  need(Array.isArray(fields) && fields.length === count + Number(map === media), malformed);
  const bytes = map === media ? base64(fields[count], MAX_MEDIA_BYTES) : null;
  if (map === media) need(bytes, 'Invalid source media payload.');
  let offset = 0;
  const values = map.columns.map(({ name, type, source }) => {
    if (!source) {
      if (type === 'unlinked') return null;
      if (type === 'no_revocation') return 0;
      if (type === 'legacy_media') return 'general';
      return sha256(bytes);
    }
    const value = fields[offset++];
    if (value === null) return null;
    if (typeof value === 'string') {
      if (type === 'int' || type === 'id') {
        if (/^-?(?:0|[1-9]\d*)$/.test(value)) return Number(value);
      } else if (type === 'bool') {
        if (value === 'true' || value === 'false') return Number(value === 'true');
      } else if (type === 'real') {
        if (/^-?(?:\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return Number(value);
      } else if (type === 'json') {
        try { return evidence(value); } catch { /* safe field-level error below */ }
      } else return value;
    }
    throw new SafeError(`Unsupported source value in ${map.target}.${name}.`);
  });
  return { values, bytes };
}

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    return typeof a[i] === 'number' ? Math.sign(a[i] - b[i]) : Buffer.compare(Buffer.from(a[i]), Buffer.from(b[i]));
  }
  return 0;
}

function tally() {
  return { count: 0, canonical_row_bytes: 0, estimated_d1_row_bytes: 0, sha: hash() };
}
function observe(stats, values, bytes) {
  const encoded = record(values);
  stats.count++;
  stats.canonical_row_bytes += Buffer.byteLength(encoded);
  stats.estimated_d1_row_bytes += bytes;
  stats.sha.update(encoded);
}
function summary(stats) {
  const { sha, ...totals } = stats;
  return { ...totals, sha256: digest(sha) };
}

// Verify row order, D1 row budget, and complete media independently of both
// the artifact checksum and the SQLite schema. At most one upload is in flight.
function rows() {
  const stats = MAPPING.map(tally);
  let previous;
  let mediaPending;
  let payloadBytes = 0;
  return {
    accept(map, values) {
      const size = validateRow(map, values);
      const key = values.slice(0, map.key.length);
      if (map === chunks) {
        const data = base64(values[2], CHUNK_BYTES);
        need(mediaPending && key[0] === mediaPending.id && key[1] === mediaPending.index
          && data.length === Math.min(CHUNK_BYTES, mediaPending.remaining), 'Invalid media chunk order or size.');
        mediaPending.sha.update(data);
        mediaPending.remaining -= data.length;
        payloadBytes += data.length;
        mediaPending.index++;
        if (!mediaPending.remaining) {
          need(digest(mediaPending.sha) === mediaPending.checksum, 'Media payload checksum mismatch.');
          mediaPending = undefined;
        }
      } else {
        need(!mediaPending, 'Missing media chunks.');
        need(!previous || map.i > previous.i || (map.i === previous.i && compareKeys(key, previous.key) > 0), malformed);
        previous = { i: map.i, key };
        if (map === media) {
          need(values[sizeIndex] >= 1 && values[sizeIndex] <= MAX_MEDIA_BYTES, 'Invalid normalized media size.');
          mediaPending = { id: key[0], index: 0, remaining: values[sizeIndex], checksum: values[hashIndex], sha: hash() };
        }
      }
      observe(stats[map.i], values, size);
    },
    finish(inventory) {
      need(!mediaPending, 'Missing media chunks.');
      for (const { source, target } of SOURCE_MAP) {
        need(BigInt(stats[byName.get(target).i].count) === BigInt(inventory[`tables.${source}`].rows), `Projection count differs from inventory in ${source}.`);
      }
      need(BigInt(payloadBytes) === BigInt(inventory['blobs.uploaded_images'].total_payload_bytes), 'Projected media bytes differ from inventory.');
      const tables = Object.fromEntries(MAPPING.map(({ target }, i) => [target, summary(stats[i])]));
      const estimated = Object.values(tables).reduce((total, { estimated_d1_row_bytes }) => total + estimated_d1_row_bytes, 0);
      need(estimated < D1_BUDGETS.paid_database_bytes, 'Estimated D1 row bytes exceed the paid database budget before indexes.');
      return {
        tables, media_payload_bytes: payloadBytes, estimated_d1_row_bytes: estimated,
        free_budget_reached_before_indexes: estimated >= D1_BUDGETS.free_database_bytes,
      };
    },
  };
}

// Consume the exact psql line protocol. The test can supply a synthetic stream
// without invoking a PostgreSQL client or using credentials.
export async function exportFromStream(output, stream, complete = async () => true) {
  const target = safePath(output, 'new');
  return privateWrite(target, async (_temporary, fd) => {
    const digestState = hash();
    const append = (value) => { const input = record(value); digestState.update(input); writeFileSync(fd, input); };
    const tracker = rows();
    const aggregateLines = [];
    let aggregateBytes = 0;
    let inventory;
    let finished = false;
    for await (const line of lines(stream, true)) {
      need(!finished, malformed);
      if (aggregateLines.length < CHECKS.length) {
        aggregateBytes += Buffer.byteLength(line) + 1;
        need(aggregateBytes <= MAX_INVENTORY, 'Invalid aggregate inventory output.');
        if (line === '["schema_unavailable"]') parsePsqlOutput(line);
        aggregateLines.push(line);
        if (aggregateLines.length === CHECKS.length) {
          inventory = approvedInventory(parsePsqlOutput(aggregateLines.join('\n'))).metrics;
          append([TAG, VERSION, reviewedTarget().checksum, inventory]);
        }
        continue;
      }
      const row = readRecord(line);
      if (row.length === 1 && row[0] === 'transfer_complete') { finished = true; continue; }
      const map = byName.get(row[1]);
      need(row.length === 3 && row[0] === 'row' && map?.source, malformed);
      const { values, bytes } = convertSourceRow(map, row[2]);
      const add = (entry, data) => { tracker.accept(entry, data); append(['row', entry.target, data]); };
      add(map, values);
      if (bytes) {
        for (let i = 0, index = 0; i < bytes.length; i += CHUNK_BYTES, index++) {
          add(chunks, [values[0], index, bytes.subarray(i, i + CHUNK_BYTES).toString('base64')]);
        }
      }
    }
    need(finished && await complete(), 'Local PostgreSQL export failed or timed out; nothing published. Client diagnostics suppressed.');
    const manifest = tracker.finish(inventory);
    append(['manifest', manifest]);
    const checksum = digest(digestState);
    writeFileSync(fd, record(['sha256', checksum]));
    fsyncSync(fd);
    return { status: 'exported', checksum, manifest, inventory_findings: approvedInventory(inventory).findings };
  });
}

export async function exportPostgres(psql, output, env = process.env, launch = spawn) {
  safePath(output, 'new'); // before opening any connection
  const executable = approvedPsql(psql);
  const pgEnv = { ...localConfig(env), PGAPPNAME: 'unifind_migration_transfer' };
  const child = launch(executable, [...PSQL_ARGS], {
    env: pgEnv, cwd: path.dirname(executable), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = new Promise((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code, signal) => resolve(code === 0 && !signal));
  });
  child.stdin.on('error', () => { /* No client output/diagnostics are trusted. */ });
  child.stdin.end(TRANSFER_SQL);
  const timer = setTimeout(() => child.kill('SIGKILL'), 600_000);
  try {
    return await exportFromStream(output, child.stdout, () => done);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await done;
  }
}

async function readArtifact(filename, accept) {
  const stream = createReadStream(filename, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) });
  const digestState = hash();
  const tracker = rows();
  let inventory, manifest, checksum;
  for await (const line of lines(stream)) {
    need(!checksum, malformed);
    const row = readRecord(line, true);
    if (!inventory) {
      need(row.length === 4 && row[0] === TAG && row[1] === VERSION && row[2] === reviewedTarget().checksum, 'Artifact has an unsupported transfer contract.');
      inventory = approvedInventory(row[3]).metrics;
    } else if (manifest) {
      need(row.length === 2 && row[0] === 'sha256' && row[1] === digest(digestState), 'Artifact checksum mismatch.');
      checksum = row[1];
      continue;
    } else if (row[0] === 'manifest') {
      manifest = tracker.finish(inventory);
      need(row.length === 2 && record(row[1]) === record(manifest), 'Artifact table counts, bytes or row checksums do not match.');
    } else {
      const map = byName.get(row[1]);
      need(row.length === 3 && row[0] === 'row' && map, malformed);
      tracker.accept(map, row[2]);
      accept(map, row[2]);
    }
    digestState.update(`${line}\n`);
  }
  need(checksum, malformed);
  return { manifest, checksum };
}

const mappedNames = MAPPING.map(({ target }) => `'${target}'`).join(', ');
const mappedSchema = (db) => db.prepare(`SELECT type, name, tbl_name, sql FROM main.sqlite_schema
  WHERE tbl_name COLLATE NOCASE IN (${mappedNames}) ORDER BY type, name`).all()
  .map((row) => ({ ...row, sql: row.sql?.replaceAll('\r\n', '\n') ?? null }));
let targetContract;
function reviewedTarget() {
  if (targetContract) return targetContract;
  const names = readdirSync(MIGRATIONS).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const required = ['0001_accounts.sql', '0002_domain.sql', '0003_media.sql', '0006_retired_identities.sql', '0007_avatar_media.sql'];
  need(required.every((name) => names.includes(name)), 'Expected Worker schema migrations are unavailable.');
  const ddl = names.map((name) => readFileSync(new URL(name, MIGRATIONS), 'utf8')).join('\n');
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(ddl);
    for (const { target, columns } of MAPPING) {
      const actual = reference.prepare(`PRAGMA main.table_xinfo(${quote(target)})`).all().map(({ name }) => name);
      need(actual.join() === columns.map(({ name }) => name).join(), 'Worker columns differ from the reviewed transfer map.');
    }
    const schema = record(mappedSchema(reference));
    return targetContract = { ddl, schema, checksum: sha256(record([MAP_CONTRACT, schema])) };
  } finally { reference.close(); }
}
function checkSchema(db) {
  need(record(mappedSchema(db)) === reviewedTarget().schema, 'Target mapped schema differs from the Worker import schema.');
}
function standalone(target) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    need(!statIfExists(`${target}${suffix}`), 'Close the local database and use a detached, checkpointed SQLite file without sidecars.');
  }
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const header = Buffer.alloc(20);
  try { readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
  need(header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')) && header[18] === 1 && header[19] === 1,
    'Existing rehearsal target must be a standalone SQLite database in rollback-journal mode, not a live Wrangler/Miniflare file.');
}

function verifyRows(db, manifest) {
  for (const map of byName.values()) {
    const names = map.columns.map(({ name }) => quote(name)).join(', ');
    const order = map.key.map((key) => `${quote(key)} COLLATE BINARY`).join(', ');
    const statement = db.prepare(`SELECT ${names} FROM ${quote(map.target)} ORDER BY ${order}`);
    statement.setReturnArrays(true);
    const stats = tally();
    for (const values of statement.iterate()) {
      for (const [i, { type }] of map.columns.entries()) {
        if (type === 'blob' && values[i] instanceof Uint8Array) values[i] = Buffer.from(values[i]).toString('base64');
      }
      observe(stats, values, validateRow(map, values));
    }
    need(record(summary(stats)) === record(manifest.tables[map.target]), `SQLite count, bytes or row checksum differs in ${map.target}; no merge or overwrite performed.`);
    need(!db.prepare(`PRAGMA main.foreign_key_check(${quote(map.target)})`).get(), `SQLite foreign-key check failed in ${map.target}.`);
  }
}

async function sqliteTransfer(dbFile, artifact, { create = false, verify = false } = {}) {
  const db = new DatabaseSync(dbFile, { readOnly: verify, enableForeignKeyConstraints: true, timeout: 500 });
  try {
    db.exec('PRAGMA trusted_schema = OFF;');
    db.exec(verify ? 'BEGIN;' : 'BEGIN IMMEDIATE;');
    try {
      if (create) db.exec(reviewedTarget().ddl);
      checkSchema(db);
      const hasRows = MAPPING.some(({ target }) => db.prepare(`SELECT 1 FROM ${quote(target)} LIMIT 1`).get());
      const insert = !verify && !hasRows;
      if (insert) db.exec('PRAGMA defer_foreign_keys = ON;');
      const statements = new Map();
      const result = await readArtifact(artifact, (map, values) => {
        if (!insert) return;
        let statement = statements.get(map.target);
        if (!statement) {
          const names = map.columns.map(({ name }) => quote(name)).join(', ');
          statement = db.prepare(`INSERT INTO ${quote(map.target)} (${names}) VALUES (${map.columns.map(() => '?').join(', ')})`);
          statements.set(map.target, statement);
        }
        try { statement.run(...(map === chunks ? [values[0], values[1], Buffer.from(values[2], 'base64')] : values)); }
        catch { throw new SafeError(`SQLite rejected mapped rows in ${map.target}; the transfer was rolled back.`); }
      });
      verifyRows(db, result.manifest);
      // Zero-row reapply to an existing empty schema is already a match.
      const applied = create || (insert && Object.values(result.manifest.tables).some(({ count }) => count));
      db.exec(applied ? 'COMMIT;' : 'ROLLBACK;');
      const sqliteBytes = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
      return {
        status: verify ? 'verified' : applied ? 'applied' : 'already_matches', ...result, sqlite_database_bytes: sqliteBytes,
        sqlite_free_budget_reached: sqliteBytes >= D1_BUDGETS.free_database_bytes,
        sqlite_paid_budget_reached: sqliteBytes >= D1_BUDGETS.paid_database_bytes,
      };
    } catch (error) { db.exec('ROLLBACK;'); throw error; }
  } finally { db.close(); }
}

export async function transferToSqlite(artifactFile, sqliteFile, verify = false) {
  const artifact = safePath(artifactFile, 'existing');
  const target = safePath(sqliteFile, verify ? 'existing' : 'optional');
  need(path.relative(artifact.name, target.name) !== '', 'Artifact and SQLite destination must be different files.');
  if (target.existing) {
    standalone(target.name);
    return sqliteTransfer(target.name, artifact.name, { verify });
  }
  return privateWrite(target, async (temporary, fd) => {
    const result = await sqliteTransfer(temporary, artifact.name, { create: true });
    fsyncSync(fd);
    return result;
  });
}

const usage = `Usage (Node 24.9+):
  node scripts/migration/transfer.mjs mapping
  node scripts/migration/transfer.mjs sql
  node scripts/migration/transfer.mjs export --confirm-local-nonproduction --psql <absolute-psql> --artifact <new-absolute-file>
  node scripts/migration/transfer.mjs apply --artifact <absolute-file> --sqlite <new-or-empty-absolute-db>
  node scripts/migration/transfer.mjs verify --artifact <absolute-file> --sqlite <absolute-db>

Run export only against an isolated restored local PostgreSQL source, using the
restricted SELECT role and explicit MIGRATION_PG_* options from dry-run.mjs.
Do not use production credentials, a replica, forwarding, a proxy or a tunnel.
Artifact and detached SQLite paths must be in trusted, private directories
outside Git (owner-only mode on POSIX, restrict ACLs yourself on Windows).
Close other access to the SQLite target. New files are never overwritten;
existing targets must be standalone rollback-journal SQLite files with the
reviewed Worker schema. A nonempty mapped target is only verified, never merged.
No Wrangler, network apply, Firebase linking, cutover, or remote D1 import.
Artifacts retain private application rows and original media. Checksums detect
corruption, not substitution; keep the reported checksum separately if needed.
Recorded byte estimates exclude indexes, page overhead and D1 service limits;
this is an offline rehearsal, not evidence of remote capacity or readiness.
`;

function cliArgs(input, expected) {
  const result = new Map();
  for (let i = 0; i < input.length; i++) {
    const option = input[i];
    need(expected.includes(option) && !result.has(option), 'Invalid arguments. Use --help for usage.');
    const value = option === '--confirm-local-nonproduction' ? true : input[++i];
    need(value && (value === true || !value.startsWith('--')), 'Missing argument value. Use --help for usage.');
    result.set(option, value);
  }
  need(result.size === expected.length, 'Pass all required options (including explicit local-source confirmation for export). Use --help for usage.');
  return result;
}
async function main([command, ...input]) {
  if ((!command || command === '--help') && !input.length) return process.stdout.write(usage);
  if (command === 'sql' && !input.length) return process.stdout.write(TRANSFER_SQL);
  if (command === 'mapping' && !input.length) {
    return process.stdout.write(`${JSON.stringify({ version: VERSION, contract: reviewedTarget().checksum, policy: POLICY, tables: MAPPING }, null, 2)}\n`);
  }
  let result;
  if (command === 'export') {
    const opts = cliArgs(input, ['--confirm-local-nonproduction', '--psql', '--artifact']);
    result = await exportPostgres(opts.get('--psql'), opts.get('--artifact'));
  } else if (command === 'apply' || command === 'verify') {
    const opts = cliArgs(input, ['--artifact', '--sqlite']);
    result = await transferToSqlite(opts.get('--artifact'), opts.get('--sqlite'), command === 'verify');
  } else throw new SafeError('Invalid command. Use --help for usage.');
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`${error instanceof SafeError ? error.message : 'Offline transfer failed; details suppressed.'}\n`);
    process.exitCode = 1;
  }
}
