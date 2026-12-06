import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHECKS, TABLES } from './inventory.mjs';
import { CHUNK_BYTES, MAPPING, projected, quote, sha256, SOURCE_MAP, TRANSFER_SQL } from './transfer-map.mjs';
import { exportFromStream, exportPostgres, transferToSqlite } from './transfer.mjs';

// Deliberate synthetic fixture for all app tables. The addresses are reserved
// .test; there are no passwords, tokens, provider credentials, DSNs or secrets.
const utc = '2024-02-29T17:22:33.456Z';
const url = '/api/v1/uploads/upload-fixture';
const binary = Buffer.alloc(2 * CHUNK_BYTES + 7, 0xab);
binary[0] = 0; binary[CHUNK_BYTES] = 255; binary[binary.length - 1] = 10;
const fixture = {
  service_identities: [{ key: '\uE000', value: 'test-source-label' }, { key: '🔖', value: 'test-schema-label' }],
  users: [
    { id: '2', name: 'Thư viện\n"fixture"', email: 'Fixture@uni.test', role: 'USER', status: 'ACTIVE', auth_provider: 'LOCAL', deleted_at: utc, deleted_by: '8', phone: '', created_at: utc },
    { id: '8', name: 'Staff', email: 'staff@uni.test', role: 'STAFF', status: 'ACTIVE', auth_provider: 'LOCAL' },
  ],
  password_reset_tokens: [{ id: '3', user_id: '2', session_version: '0', expires_at: utc, consumed_at: utc }],
  categories: [{ id: '4', name: 'Books', slug: 'books', is_active: 'false' }],
  locations: [{ id: '5', name: 'Library', code: 'LIB', photos: '', is_active: 'true' }],
  items: [{ id: '6', user_id: '2', title: "Fixture's book", type: 'FOUND', date: '29/02', time: '08:30', category_id: '4', location_id: '5', is_locked: 'false', is_hidden: 'true', deleted_at: utc }],
  item_images: [{ id: '7', item_id: '6', image_url: url, is_primary: 'true' }],
  saved_items: [{ id: '9', user_uid: '8', item_id: '6', created_at: utc }],
  claims: [{ id: '10', item_id: '6', claimant_id: '8', status: 'COMPLETED', reason: 'Synthetic claim', reviewed_by: '8', deleted_at: utc }],
  claim_evidences: [{ id: '11', claim_id: '10', image_url: url }],
  handover_records: [{ id: '12', claim_id: '10', item_id: '6', recipient_id: '8', recipient_name: 'Staff', staff_id: '8', evidence_image: url, evidence_images: `[ ${JSON.stringify(url)}, "https://media.test/fixture" ]`, handover_date: utc }],
  matches: [{ id: '13', lost_item_id: '6', found_item_id: '6', score: '83.50' }],
  reports: [{ id: '14', post_id: '6', reporter_id: '8', reason: 'Fixture reason', handled_by: '8', handled_at: utc }],
  notifications: [{ id: '15', user_id: '8', title: 'Fixture title', message: 'Fixture notification', is_read: 'true', related_id: '0' }],
  audit_logs: [{ id: '16', user_id: '8', action: 'FIXTURE', entity: 'item', entity_id: '6' }],
  support_tickets: [{ id: 'ticket-opaque-id', user_id: '2', status: 'OPEN', unread_by_staff: 'true' }],
  support_ticket_messages: [{ id: '17', ticket_id: 'ticket-opaque-id', sender_id: null, text: 'Fixture support message', time: utc }],
  chat_conversations: [{ id: '18', item_id: '6', participant_a: '2', participant_b: '8', manual_unread_by_a: 'true' }],
  chat_messages: [
    { id: '19', conversation_id: '18', sender_id: '2', text: 'Earlier ID pointing forward', reply_to_id: '20' },
    { id: '20', conversation_id: '18', sender_id: '8', text: 'Fixture chat', forward_source_id: '19' },
  ],
  chat_reports: [{ id: '21', conversation_id: '18', reporter_id: '8', reason: 'Fixture chat report' }],
  uploaded_images: [{ id: 'upload-fixture', user_id: '2', content_type: 'image/png', file_name: 'fixture.png', size: `${binary.length}` }],
};

const cli = fileURLToPath(new URL('./transfer.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const sqlFolder = new URL('../../worker/migrations/', import.meta.url);
const makePaths = (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'unifind-transfer-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, artifact: path.join(root, 'fixture.jsonl'), sqlite: path.join(root, 'fixture.sqlite') };
};
const fixtureRows = () => SOURCE_MAP.flatMap((map) => fixture[map.source].map((row) => ['row', map.source, [
  ...projected(map).map(({ source }) => row[source] ?? null),
  ...(map.source === 'uploaded_images' ? [binary.toString('base64')] : []),
]]));
const aggregates = (overrides = {}, selected = fixture) => CHECKS.map(({ key, columns }) => [key, ...columns.map((col) => {
  const normal = {
    'auth.users': { local_missing_password: `${selected.users?.length ?? 0}`, archived: selected.users ? '1' : '0' },
    'blobs.uploaded_images': selected.uploaded_images ? {
      nonnull_payloads: '1', total_payload_bytes: `${binary.length}`, max_payload_bytes: `${binary.length}`,
      at_or_above_d1_value_row_budget: '1',
    } : {},
  };
  return overrides[key]?.[col] ?? normal[key]?.[col] ?? (key.startsWith('tables.') && col === 'rows' ? `${selected[key.slice(7)]?.length ?? 0}` : col === 'validated' ? '1' : '0');
})]);
const sourceStream = (rows = fixtureRows(), counts = aggregates(), ending = [['transfer_complete']]) => Readable.from(function* () {
  for (const row of [...counts, ...rows, ...ending]) {
    const line = Buffer.from(`${JSON.stringify(row)}\r\n`);
    yield line.subarray(0, 13); // bounded decoder handles split record/UTF-8/CRLF
    yield line.subarray(13);
  }
}());
const readRows = (file) => readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
function dbAt(filename, action, readOnly = false) {
  const db = new DatabaseSync(filename, { readOnly });
  try { return action(db); } finally { db.close(); }
}
function blankTarget(file) {
  writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  dbAt(file, (db) => {
    for (const name of readdirSync(sqlFolder).filter((s) => /^\d{4}_.*\.sql$/.test(s)).sort()) db.exec(readFileSync(new URL(name, sqlFolder), 'utf8'));
  });
}

function checkData(db) {
  const stored = db.prepare('SELECT id, name, email, phone, created_at, deleted_at, deleted_by, firebase_uid, auth_revoked_at FROM users ORDER BY id').all();
  assert.deepEqual({ ...stored[0] }, { id: 2, name: fixture.users[0].name, email: 'Fixture@uni.test', phone: '', created_at: utc, deleted_at: utc, deleted_by: 8, firebase_uid: null, auth_revoked_at: 0 });
  assert.equal(stored[1].phone, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM password_reset_tokens').get().n, 1);
  assert.equal(db.prepare('SELECT is_active FROM categories').get().is_active, 0);
  assert.deepEqual({ ...db.prepare('SELECT date,time,is_locked,is_hidden,deleted_at FROM items').get() }, { date: '29/02', time: '08:30', is_locked: 0, is_hidden: 1, deleted_at: utc });
  assert.equal(db.prepare('SELECT image_url FROM item_images').get().image_url, url);
  assert.equal(db.prepare('SELECT evidence_images FROM handover_records').get().evidence_images, JSON.stringify([url, 'https://media.test/fixture']));
  assert.equal(db.prepare('SELECT score FROM matches').get().score, 83.5);
  assert.equal(db.prepare('SELECT sender_id FROM support_ticket_messages').get().sender_id, null);
  assert.equal(db.prepare('SELECT reply_to_id FROM chat_messages WHERE id = 19').get().reply_to_id, 20);
  assert.equal(db.prepare('SELECT deleted_at FROM claims').get().deleted_at, utc);
  assert.deepEqual({ ...db.prepare('SELECT id,size,sha256,purpose FROM uploaded_images').get() }, { id: 'upload-fixture', size: binary.length, sha256: sha256(binary), purpose: 'general' });
  const chunks = db.prepare('SELECT chunk_index,data FROM media_chunks ORDER BY chunk_index').all();
  assert.deepEqual(chunks.map(({ chunk_index, data }) => [chunk_index, data.length]), [[0, CHUNK_BYTES], [1, CHUNK_BYTES], [2, 7]]);
  assert.deepEqual(Buffer.concat(chunks.map(({ data }) => Buffer.from(data))), binary);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

test('mapping is explicit, omits source credentials, includes all 21 source tables, and excludes operational records', () => {
  const result = run('mapping');
  assert.equal(result.status, 0, result.stderr);
  const resultMap = JSON.parse(result.stdout);
  assert.equal(resultMap.contract.length, 64);
  assert.deepEqual(resultMap.tables, MAPPING);
  assert.deepEqual(new Set(SOURCE_MAP.map(({ source }) => source)), new Set(Object.keys(TABLES)));
  assert.deepEqual(SOURCE_MAP.map(({ source }) => source), Object.keys(fixture));
  assert.doesNotMatch(JSON.stringify(MAPPING), /password_hash|token_hash|rate_limits|site_presence|retired_identities|sqlite_sequence/);
  assert.match(TRANSFER_SQL, /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  assert.match(TRANSFER_SQL, /SET LOCAL TimeZone = 'UTC'/);
  assert.match(TRANSFER_SQL, /FROM ONLY public\."uploaded_images" ORDER BY convert_to\("id", 'UTF8'\)/);
  assert.match(TRANSFER_SQL, /ROLLBACK;\nSELECT json_build_array\('transfer_complete'\);/);
  assert.doesNotMatch(TRANSFER_SQL, /^(?:INSERT|UPDATE|DELETE|COPY|ALTER|DROP|CREATE|COMMIT)\b/im);
});

test('synthetic source exports deterministic rows and round trips atomically with idempotent local verification', async (t) => {
  const { root, artifact, sqlite } = makePaths(t);
  const exported = await exportFromStream(artifact, sourceStream());
  assert.deepEqual(exported.inventory_findings, ['blobs.uploaded_images.at_or_above_d1_value_row_budget', 'auth.users.local_missing_password']);
  assert.equal(exported.manifest.media_payload_bytes, binary.length);
  assert.equal(exported.manifest.tables.media_chunks.count, 3);
  assert.ok(exported.manifest.tables.media_chunks.canonical_row_bytes > exported.manifest.tables.media_chunks.estimated_d1_row_bytes);
  const same = await exportFromStream(path.join(root, 'same.jsonl'), sourceStream());
  assert.deepEqual(same, exported);
  await assert.rejects(exportFromStream(artifact, sourceStream()), /unused filename/);
  const applied = await transferToSqlite(artifact, sqlite);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.checksum, exported.checksum);
  assert.ok(applied.sqlite_database_bytes > binary.length);
  dbAt(sqlite, (db) => {
    checkData(db);
    for (const table of ['rate_limits', 'site_presence', 'retired_identities']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    db.exec("INSERT INTO retired_identities (user_id, email, retired_at) VALUES (999, 'retired@uni.test', '2025-01-01')");
  });
  const before = sha256(readFileSync(sqlite));
  assert.equal((await transferToSqlite(artifact, sqlite)).status, 'already_matches');
  const checked = run('verify', '--artifact', artifact, '--sqlite', sqlite);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).status, 'verified');
  assert.equal(sha256(readFileSync(sqlite)), before);
  dbAt(sqlite, (db) => db.exec("UPDATE chat_messages SET text = 'Changed' WHERE id = 20"));
  const modified = sha256(readFileSync(sqlite));
  await assert.rejects(transferToSqlite(artifact, sqlite), /checksum differs in chat_messages/);
  await assert.rejects(transferToSqlite(artifact, sqlite, true), /checksum differs in chat_messages/);
  assert.equal(sha256(readFileSync(sqlite)), modified);
});

test('blocked inventory, truncated source, unexpected order, unsafe integer and D1 row budget publish nothing', async (t) => {
  const { root, artifact } = makePaths(t);
  await assert.rejects(exportFromStream(artifact, sourceStream(fixtureRows(), aggregates({ 'orphans.items.user_id': { missing_parent_rows: '1' } }))), /Blocking source inventory findings: orphans.items.user_id/);
  await assert.rejects(exportFromStream(artifact, sourceStream(fixtureRows(), aggregates(), [])), /nothing published/);
  await assert.rejects(exportFromStream(artifact, sourceStream(), async () => false), /nothing published/);
  const nonOrdered = fixtureRows();
  [nonOrdered[0], nonOrdered[1]] = [nonOrdered[1], nonOrdered[0]];
  await assert.rejects(exportFromStream(artifact, sourceStream(nonOrdered)), /out of order/);
  const unsafe = fixtureRows();
  unsafe.find(([, table]) => table === 'users')[2][0] = '9007199254740993';
  await assert.rejects(exportFromStream(artifact, sourceStream(unsafe)), /users.id/);
  const wide = fixtureRows();
  wide.find(([, table]) => table === 'users')[2][1] = 'é'.repeat(1_000_000);
  await assert.rejects(exportFromStream(artifact, sourceStream(wide)), /row size exceeds .* users/);
  assert.deepEqual(readdirSync(root), []);
});

test('bad checksum/chunks and SQL constraint failures roll back existing targets and never publish new ones', async (t) => {
  const { root, artifact, sqlite } = makePaths(t);
  await exportFromStream(artifact, sourceStream());
  blankTarget(sqlite);
  const original = sha256(readFileSync(sqlite));
  const bad = path.join(root, 'bad.jsonl');
  const records = readRows(artifact);
  const old = records.at(-1)[1];
  records.at(-1)[1] = '0'.repeat(64);
  writeFileSync(bad, records.map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  await assert.rejects(transferToSqlite(bad, sqlite), /checksum mismatch/);
  const notCreated = path.join(root, 'new.sqlite');
  await assert.rejects(transferToSqlite(bad, notCreated), /checksum mismatch/);
  assert.ok(!readdirSync(root).includes('new.sqlite'));
  assert.equal(sha256(readFileSync(sqlite)), original);
  records.at(-1)[1] = old;
  records.find((row) => row[1] === 'media_chunks')[2][1] = 1;
  writeFileSync(bad, records.map(JSON.stringify).join('\n') + '\n');
  await assert.rejects(transferToSqlite(bad, sqlite), /chunk order or size/);
  assert.equal(sha256(readFileSync(sqlite)), original);
  const rejectedRows = fixtureRows();
  rejectedRows.find((row) => row[1] === 'users')[2][4] = 'INVALID_STATUS';
  const badSqlData = path.join(root, 'bad-sql.jsonl');
  await exportFromStream(badSqlData, sourceStream(rejectedRows));
  await assert.rejects(transferToSqlite(badSqlData, sqlite), /SQLite rejected mapped rows in users/);
  assert.equal(sha256(readFileSync(sqlite)), original);
  dbAt(sqlite, (db) => db.exec("INSERT INTO retired_identities (user_id,email,retired_at) VALUES (2, 'alias@uni.test', '2024-01-01')"));
  const retired = sha256(readFileSync(sqlite));
  await assert.rejects(transferToSqlite(artifact, sqlite), /SQLite rejected mapped rows in users/);
  assert.equal(sha256(readFileSync(sqlite)), retired);
  dbAt(sqlite, (db) => db.exec('DELETE FROM retired_identities'));
  assert.equal((await transferToSqlite(artifact, sqlite)).status, 'applied');
  dbAt(sqlite, checkData, true);
});

test('export rejects repo and alias paths before launching; psql gets only the local read-only environment', async (t) => {
  const { root, artifact, sqlite } = makePaths(t);
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  await assert.rejects(exportPostgres('psql', path.join(repo, 'must-not-exist.jsonl'), {}, assert.fail), /outside Git/);
  mkdirSync(path.join(root, '.git'));
  await assert.rejects(exportFromStream(artifact, sourceStream()), /outside Git/);
  rmSync(path.join(root, '.git'), { recursive: true });
  const psql = path.join(root, process.platform === 'win32' ? 'psql.exe' : 'psql');
  writeFileSync(psql, 'fixture path only; never executed');
  const env = { MIGRATION_PG_HOST: '127.0.0.1', MIGRATION_PG_PORT: '55320', MIGRATION_PG_DATABASE: 'offline_fixture', MIGRATION_PG_USER: 'reader', PGHOST: 'not-used', DATABASE_URL: 'not-used' };
  await assert.rejects(exportPostgres(psql, artifact, { ...env, MIGRATION_PG_HOST: 'remote.test' }, assert.fail), /isolated local restore/);
  const noConfirmation = run('export', '--psql', psql, '--artifact', artifact);
  assert.equal(noConfirmation.status, 1);
  assert.match(noConfirmation.stderr, /explicit local-source confirmation/);
  const result = await exportPostgres(psql, artifact, env, (exe, args, options) => {
    assert.equal(exe, psql);
    assert.ok(args.includes('-X') && args.includes('--set=ON_ERROR_STOP=1'));
    assert.equal(options.env.PGHOST, '127.0.0.1');
    assert.equal(options.env.PGOPTIONS, '-c default_transaction_read_only=on');
    assert.equal(options.env.DATABASE_URL, undefined);
    assert.equal(options.stdio[2], 'ignore');
    assert.equal(options.shell, false);
    const mock = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null });
    mock.kill = () => mock.stdout.destroy();
    const sql = [];
    mock.stdin.on('data', (data) => sql.push(data));
    mock.stdin.once('end', () => {
      assert.equal(Buffer.concat(sql).toString(), TRANSFER_SQL);
      sourceStream().pipe(mock.stdout);
    });
    mock.stdout.once('end', () => { mock.exitCode = 0; mock.emit('close', 0, null); });
    return mock;
  });
  assert.equal(result.status, 'exported');
  const alias = path.join(root, 'alias');
  linkSync(artifact, alias);
  await assert.rejects(transferToSqlite(alias, sqlite), /hard-link/);
  rmSync(alias);
  if (process.platform !== 'win32') {
    chmodSync(artifact, 0o644);
    await assert.rejects(transferToSqlite(artifact, sqlite), /private/);
    chmodSync(artifact, 0o600);
  }
  blankTarget(sqlite);
  dbAt(sqlite, (db) => db.exec('PRAGMA journal_mode = WAL;'));
  await assert.rejects(transferToSqlite(artifact, sqlite), /standalone SQLite/);
});

// Optional in-memory, network-free PostgreSQL engine check. Reuse the same
// fixture; a locally installed PGlite entry module is an explicit test input.
const pgEngine = process.env.MIGRATION_TEST_PGLITE_PATH;
test('PostgreSQL executes real inventory and projection SQL in one snapshot and transfers the synthetic fixture', { skip: !pgEngine }, async (t) => {
  const { PGlite } = await import(pathToFileURL(pgEngine));
  const db = new PGlite();
  t.after(() => db.close());
  const fixtureReferences = {
    users: [['deleted_by', 'users', 'fk_account_archive_actor']],
    password_reset_tokens: [['user_id', 'users', 'fk_account_password_reset_tokens']],
    items: [['user_id', 'users'], ['category_id', 'categories'], ['location_id', 'locations']],
    item_images: [['item_id', 'items']], saved_items: [['user_uid', 'users'], ['item_id', 'items']],
    claims: [['item_id', 'items'], ['claimant_id', 'users'], ['reviewed_by', 'users']], claim_evidences: [['claim_id', 'claims']],
    handover_records: [['claim_id', 'claims'], ['item_id', 'items'], ['recipient_id', 'users'], ['staff_id', 'users']],
    matches: [['lost_item_id', 'items'], ['found_item_id', 'items']], reports: [['post_id', 'items'], ['reporter_id', 'users'], ['handled_by', 'users']],
    notifications: [['user_id', 'users']], audit_logs: [['user_id', 'users', 'fk_account_audit_logs']],
    support_tickets: [['user_id', 'users', 'fk_account_support_tickets']],
    support_ticket_messages: [['ticket_id', 'support_tickets'], ['sender_id', 'users', 'fk_account_support_ticket_messages']],
    chat_conversations: [['item_id', 'items'], ['participant_a', 'users'], ['participant_b', 'users']],
    chat_messages: [['conversation_id', 'chat_conversations'], ['sender_id', 'users']],
    chat_reports: [['reporter_id', 'users', 'fk_account_chat_reports']], uploaded_images: [['user_id', 'users', 'fk_account_uploaded_images']],
  };
  const types = { id: 'bigint', int: 'bigint', real: 'numeric(5,2)', bool: 'boolean', utc: 'timestamptz' };
  for (const map of SOURCE_MAP) {
    const cols = projected(map).map(({ name, type }, i) => `${quote(name)} ${types[type] ?? 'text'}${i ? '' : ' PRIMARY KEY'}`);
    if (map.source === 'users') cols.push('password_hash text', 'session_version bigint');
    if (map.source === 'password_reset_tokens') cols.push('token_hash text');
    if (map.source === 'uploaded_images') cols.push('data bytea');
    await db.exec(`CREATE TABLE public.${quote(map.source)} (${cols.join(',')});`);
    for (const row of fixture[map.source]) {
      const entries = Object.entries(row);
      if (map.source === 'users' && row.created_at) entries.find(([col]) => col === 'created_at')[1] = '2024-03-01 00:22:33.456789+07';
      if (map.source === 'uploaded_images') entries.push(['data', binary]);
      for (const entry of entries) if (map.columns.find(({ name }) => name === entry[0])?.type === 'bool') entry[1] = entry[1] === 'true';
      await db.query(`INSERT INTO public.${quote(map.source)} (${entries.map(([name]) => quote(name)).join(',')}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(',')});`, entries.map(([, value]) => value));
    }
  }
  for (const [child, foreignKeys] of Object.entries(fixtureReferences)) {
    for (const [col, parent, constraint] of foreignKeys) {
      await db.exec(`ALTER TABLE public.${quote(child)} ADD ${constraint ? `CONSTRAINT ${quote(constraint)} ` : ''}FOREIGN KEY (${quote(col)}) REFERENCES public.${quote(parent)}(id)${constraint ? ' ON DELETE RESTRICT' : child === 'saved_items' ? ' ON UPDATE CASCADE ON DELETE CASCADE' : ''};`);
    }
  }
  // psql handles \gset/\if/\set. This checks the same statements on the engine.
  const sql = TRANSFER_SQL.replace(/\n\\gset\n\\if[^\n]*\n/, ';\n').replace(/\n\\else\n[^\n]*\n\\endif\n/, '\n').replace(/^\\set FETCH_COUNT \d+\n/gm, '');
  const results = await db.exec(sql);
  assert.ok(results.find((result) => result.rows[0]?.inventory_schema_ok === true));
  const data = results.flatMap(({ rows }) => rows.map(({ json_build_array }) => json_build_array)).filter(Boolean);
  const { artifact, sqlite } = makePaths(t);
  const exported = await exportFromStream(artifact, Readable.from(data.map((row) => Buffer.from(`${JSON.stringify(row)}\n`))));
  assert.equal(exported.manifest.tables.users.count, 2);
  assert.equal((await transferToSqlite(artifact, sqlite)).status, 'applied');
  dbAt(sqlite, checkData, true);
});
