import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AUTH_BUCKETS, CHECKS, SCOPE, SQL, TABLES } from './inventory.mjs';
import { localConfig, parsePsqlOutput, readInventory, writeCheckpoint, readCheckpoint, reconcile, reportInventory } from './dry-run.mjs';

const cli = fileURLToPath(new URL('./dry-run.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const temp = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'unifind-migration-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const mockOutput = (overrides = {}) => CHECKS.map(({ key, columns }) => JSON.stringify([
  key, ...columns.map((column) => overrides[key]?.[column] ?? (column === 'validated' ? '1' : '0')),
])).join('\r\n') + '\r\n';

const localEnv = {
  MIGRATION_PG_HOST: '127.0.0.1', MIGRATION_PG_PORT: '55432',
  MIGRATION_PG_DATABASE: 'restored_test', MIGRATION_PG_USER: 'inventory', MIGRATION_PG_PASSWORD: 'synthetic-secret',
  DATABASE_URL: 'postgresql://not-a-local-target/', PGHOST: 'not-a-local-target', PGSERVICE: 'ambient-service',
  PSQLRC: 'untrusted-rc', PGOPTIONS: 'untrusted-options', PGPASSFILE: 'ambient-password-file',
};

test('inventory table set matches AutoMigrate, without renaming app tables', () => {
  const source = readFileSync(new URL('../../backend/internal/database/database.go', import.meta.url), 'utf8');
  const migrate = source.split('if err := db.AutoMigrate(')[1].split('); err != nil')[0];
  const models = Array.from(migrate.matchAll(/&models\.(\w+)\{\}/g), ([, name]) => name);
  assert.equal(models.length, 21);
  assert.deepEqual(Object.values(TABLES), models);
  assert.deepEqual(Object.keys(TABLES).sort(), [
    'audit_logs', 'categories', 'chat_conversations', 'chat_messages', 'chat_reports', 'claim_evidences',
    'claims', 'handover_records', 'item_images', 'items', 'locations', 'matches', 'notifications',
    'password_reset_tokens', 'reports', 'saved_items', 'service_identities', 'support_ticket_messages',
    'support_tickets', 'uploaded_images', 'users',
  ]);
  assert.deepEqual(SCOPE.d1_user_fields_not_assessed, ['firebase_uid', 'auth_revoked_at']);
  assert.doesNotMatch(SQL, /firebase_uid|auth_revoked_at/);
});

test('offline SQL sample is the fixed aggregate query, not a copy or a write', () => {
  const result = run('sql');
  assert.equal(result.status, 0);
  assert.equal(result.stdout.replaceAll('\r\n', '\n'), SQL);
  assert.match(SQL, /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  assert.match(SQL, /SET LOCAL row_security = off;/);
  assert.match(SQL, /LOCK TABLE ONLY public.*IN ACCESS SHARE MODE;/);
  assert.match(SQL, /ROLLBACK;\n$/);
  assert.doesNotMatch(SQL, /^(?:INSERT|UPDATE|DELETE|COPY|ALTER|DROP|CREATE|COMMIT)\b/im);
  assert.match(SQL, /octet_length\(data\)/);
  assert.match(SQL, /HAVING count\(\*\) > 1/);
  assert.match(SQL, /NOT EXISTS \(SELECT 1 FROM ONLY public/);
  const fk = readFileSync(new URL('../../backend/internal/database/account_constraints.go', import.meta.url), 'utf8');
  for (const [, table, col, name] of fk.matchAll(/\{"(\w+)", "(\w+)", "(fk_account_\w+)"\}/g)) {
    assert.ok(CHECKS.some(({ key }) => key === `orphans.${table}.${col}`));
    assert.ok(CHECKS.some(({ key }) => key === `foreign_keys.${table}.${col}`));
    assert.ok(SQL.includes(`fk.conname = '${name}' AND fk.confdeltype = 'r'`));
  }
});

test('launcher confines configuration and does not pass secrets in arguments or accept raw diagnostics', (t) => {
  for (const host of ['localhost', '127.0.0.1,127.0.0.2', 'production.example', '127.0.0.1\n', '/socket']) {
    assert.throws(() => localConfig({ ...localEnv, MIGRATION_PG_HOST: host }), /isolated local restore/);
  }
  assert.throws(() => localConfig({ DATABASE_URL: localEnv.DATABASE_URL }), /explicit/);
  assert.throws(() => localConfig({ ...localEnv, MIGRATION_PG_DATABASE: 'host=example' }), /explicit/);
  assert.throws(() => localConfig({ ...localEnv, MIGRATION_PG_PORT: '65536' }), /explicit/);
  assert.equal(localConfig({ ...localEnv, MIGRATION_PG_HOST: '::1' }).PGHOSTADDR, '::1');
  assert.equal(run('inventory', '--psql', 'psql').status, 1);
  assert.throws(() => readInventory('psql', localEnv, assert.fail), /absolute path/);
  const psql = path.join(temp(t), process.platform === 'win32' ? 'psql.exe' : 'psql');
  writeFileSync(psql, 'fixture path only; never executed');
  const metrics = readInventory(psql, localEnv, (file, args, options) => {
    assert.equal(path.basename(file), path.basename(psql));
    assert.deepEqual(args, ['-X', '--no-password', '--quiet', '--no-align', '--tuples-only', '--set=ON_ERROR_STOP=1', '--file=-']);
    assert.equal(options.input, SQL);
    assert.equal(options.shell, false);
    assert.equal(options.env.PGPASSWORD, 'synthetic-secret');
    assert.equal(options.env.PGHOST, localEnv.MIGRATION_PG_HOST);
    assert.equal(options.env.PGHOSTADDR, options.env.PGHOST);
    assert.equal(options.env.PGOPTIONS, '-c default_transaction_read_only=on');
    for (const name of ['DATABASE_URL', 'PGSERVICE', 'PSQLRC', 'MIGRATION_PG_PASSWORD']) assert.equal(options.env[name], undefined);
    assert.notEqual(options.env.PGPASSFILE, localEnv.PGPASSFILE);
    assert.doesNotMatch(JSON.stringify([args, options.input]), /synthetic-secret/);
    return { status: 0, stdout: mockOutput(), stderr: 'sensitive warning' };
  });
  assert.equal(reportInventory(metrics).status, 'no_findings_in_checked_scope');
  assert.throws(() => readInventory(psql, localEnv, () => ({ status: 1, stderr: 'sensitive warning' })),
    (err) => err.message.includes('diagnostics suppressed') && !err.message.includes('sensitive warning'));
});

test('parsing rejects incomplete output, unexpected data, and inconsistent coverage', () => {
  assert.throws(() => parsePsqlOutput('["schema_unavailable"]\n'), /expected public app tables/);
  assert.throws(() => parsePsqlOutput(mockOutput().split('\r\n').slice(1).join('\n')), /Incomplete/);
  assert.throws(() => parsePsqlOutput(mockOutput({ 'tables.users': { rows: 'person@example.test' } })),
    (err) => err.message.includes('Invalid') && !err.message.includes('person@example.test'));
  assert.throws(() => parsePsqlOutput(mockOutput({ 'tables.users': { rows: '1' } })), /Invalid/);
  assert.throws(() => parsePsqlOutput(mockOutput({ 'tables.uploaded_images': { rows: '1' } })), /Invalid/);
  const huge = '9007199254740999';
  const report = reportInventory(parsePsqlOutput(mockOutput({
    'tables.audit_logs': { rows: huge },
    'duplicates.items.user_client_request': { groups: '1', affected_rows: '3', excess_rows: '2' },
    'orphans.users.deleted_by': { missing_parent_rows: '1', null_rows: '2' },
    'foreign_keys.audit_logs.user_id': { validated: '0', not_validated: '1' },
    'foreign_keys.items.user_id': { validated: '0' },
    'blobs.uploaded_images': { total_payload_bytes: '10000000000' },
  })));
  assert.equal(report.metrics['tables.audit_logs'].rows, huge);
  assert.deepEqual(report.findings, [
    'duplicates.items.user_client_request.groups', 'orphans.users.deleted_by.missing_parent_rows',
    'foreign_keys.items.user_id.no_matching_fk', 'foreign_keys.audit_logs.user_id.not_validated',
    'capacity.raw_blob_bytes_at_or_above_free_database_budget_if_inlined',
    'capacity.raw_blob_bytes_at_or_above_paid_database_budget_if_inlined',
  ]);
});

test('checkpoint publication never overwrites and reconciliation reports aggregate differences only', (t) => {
  const dir = temp(t);
  const before = path.join(dir, 'before.json');
  const after = path.join(dir, 'after.json');
  const tampered = path.join(dir, 'tampered.json');
  const initial = parsePsqlOutput(mockOutput());
  const current = parsePsqlOutput(mockOutput({ 'tables.items': { rows: '1' } }));
  writeCheckpoint(before, initial);
  const published = readFileSync(before, 'utf8');
  assert.throws(() => writeCheckpoint(before, current), /Cannot publish/);
  assert.equal(readFileSync(before, 'utf8'), published);
  assert.deepEqual(readdirSync(dir), ['before.json']);
  assert.deepEqual(readCheckpoint(before), initial);
  assert.equal(reconcile(initial, initial).status, 'aggregates_match');
  writeCheckpoint(after, current);
  const result = run('reconcile', '--before', before, '--after', after);
  assert.equal(result.status, 2);
  const diff = JSON.parse(result.stdout);
  assert.equal(diff.status, 'aggregate_differences');
  assert.deepEqual(diff.changes, [{ metric: 'tables.items.rows', before: '0', after: '1' }]);
  assert.doesNotMatch(result.stdout, /checksum|contract/);
  const edited = JSON.parse(published);
  edited.metrics['tables.items'].rows = '100';
  writeFileSync(tampered, JSON.stringify(edited));
  assert.throws(() => readCheckpoint(tampered), /checksum/);
  const rejected = run('reconcile', '--before', before, '--after', tampered);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
});

// Optional PostgreSQL engine check without any DSN, external connections or
// installed service. Supply an absolute path to an installed @electric-sql/pglite
// entry point through MIGRATION_TEST_PGLITE_PATH to exercise it.
const wasmModule = process.env.MIGRATION_TEST_PGLITE_PATH;
test('PostgreSQL executes the generated checks against synthetic duplicates, orphans, BLOBs and auth rows', { skip: !wasmModule }, async (t) => {
  const { PGlite } = await import(pathToFileURL(wasmModule));
  const db = new PGlite();
  t.after(() => db.close());
  const fields = {
    service_identities: 'key text', users: 'email text, password_hash text, auth_provider text, google_sub text, status text, deleted_at timestamptz, deleted_by bigint',
    password_reset_tokens: 'user_id bigint, token_hash text', categories: 'slug text', locations: 'code text',
    items: 'user_id bigint, category_id bigint, location_id bigint, client_request_id text', item_images: 'item_id bigint',
    saved_items: 'user_uid bigint, item_id bigint', uploaded_images: 'user_id bigint, data bytea, size bigint, client_request_id text',
    claims: 'item_id bigint, claimant_id bigint, reviewed_by bigint, status text, client_request_id text', claim_evidences: 'claim_id bigint',
    handover_records: 'claim_id bigint, item_id bigint, recipient_id bigint, staff_id bigint, client_request_id text',
    notifications: 'user_id bigint', audit_logs: 'user_id bigint', matches: 'lost_item_id bigint, found_item_id bigint',
    reports: 'post_id bigint, reporter_id bigint, handled_by bigint', support_tickets: 'user_id bigint, client_request_id text',
    support_ticket_messages: 'sender_id bigint, ticket_id text, client_request_id text',
    chat_conversations: 'item_id bigint, participant_a bigint, participant_b bigint',
    chat_messages: 'conversation_id bigint, sender_id bigint, client_message_id text, reply_to_id bigint, forward_source_id bigint',
    chat_reports: 'conversation_id bigint, reporter_id bigint',
  };
  const schema = Object.entries(fields).map(([name, columns]) => {
    const id = ['uploaded_images', 'support_tickets'].includes(name) ? 'id text' : 'id bigint';
    return `CREATE TABLE public.${name} (${name === 'service_identities' ? '' : `${id}, `}${columns});`;
  });
  const bcrypt = `$2b$12$${'.'.repeat(53)}`;
  await db.exec(`${schema.join('\n')}
    ALTER TABLE users ADD PRIMARY KEY (id);
    ALTER TABLE locations ADD PRIMARY KEY (id);
    ALTER TABLE items ADD FOREIGN KEY (location_id) REFERENCES locations(id);
    INSERT INTO locations VALUES (1, 'X');
    INSERT INTO users (id, email, password_hash, auth_provider, google_sub, status, deleted_at, deleted_by) VALUES
      (1, ' Alice@example.test ', '${bcrypt}', 'LOCAL', NULL, 'ACTIVE', NULL, NULL),
      (2, 'alice@example.test', NULL, 'GOOGLE', 'subject-one', 'ACTIVE', NULL, NULL),
      (3, 'ALICE@example.test', NULL, 'GOOGLE', 'subject-other', 'DISABLED', now(), NULL),
      (4, 'four@example.test', NULL, 'GOOGLE', 'subject-one', 'ACTIVE', NULL, NULL),
      (5, 'five@example.test', NULL, 'LOCAL', NULL, 'ACTIVE', NULL, NULL),
      (6, 'six@example.test', 'not-bcrypt', 'LOCAL', NULL, 'ACTIVE', NULL, NULL),
      (7, 'seven@example.test', NULL, 'LOCAL', 'unexpected-subject', 'ACTIVE', NULL, NULL),
      (8, 'eight@example.test', NULL, 'GOOGLE', 'bad subject', 'ACTIVE', NULL, NULL),
      (9, 'nine@example.test', '${bcrypt}', 'GOOGLE', 'with-password', 'ACTIVE', NULL, NULL),
      (10, ' ', NULL, NULL, NULL, 'ACTIVE', NULL, NULL);
    INSERT INTO items VALUES (1, 1, 42, 1, 'same'), (2, 999, 42, 1, 'same'), (3, 1, 42, 1, 'same');
    INSERT INTO claims (id, item_id, claimant_id, status) VALUES (1, 1, 1, 'APPROVED'), (2, 1, 2, 'COMPLETED'), (3, 1, 3, 'PENDING');
    INSERT INTO uploaded_images VALUES ('a', 1, decode('abcd', 'hex'), 2, NULL),
      ('b', 999, ''::bytea, 1, NULL), ('c', 1, NULL, NULL, NULL),
      ('d', 1, decode(repeat('ab', 2000000), 'hex'), 2000000, NULL);
    ALTER TABLE uploaded_images ADD CONSTRAINT fk_account_uploaded_images FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT NOT VALID;
  `);
  const [preamble, branches] = SQL.split('\n\\gset\n\\if :inventory_schema_ok\n');
  const [query] = branches.split('\n\\else\n');
  const checks = await db.exec(`${preamble};`);
  assert.equal(checks.at(-1).rows[0].inventory_schema_ok, true);
  const results = await db.exec(`${query}\nROLLBACK;`);
  const output = results.flatMap(({ rows }) => rows.map((row) => JSON.stringify(row.json_build_array))).join('\n');
  const report = reportInventory(parsePsqlOutput(output));
  const m = report.metrics;
  assert.equal(m['tables.users'].rows, '10');
  assert.deepEqual(m['duplicates.users.normalized_email'], { groups: '1', affected_rows: '3', excess_rows: '2' });
  assert.equal(m['duplicates.users.google_sub'].groups, '1');
  assert.equal(m['duplicates.claims.winning_item'].affected_rows, '2');
  assert.deepEqual(m['orphans.items.user_id'], { missing_parent_rows: '1', null_rows: '0' });
  assert.deepEqual(m['foreign_keys.items.location_id'], { validated: '1', not_validated: '0' });
  assert.deepEqual(m['foreign_keys.uploaded_images.user_id'], { validated: '0', not_validated: '1' });
  assert.equal(m['orphans.uploaded_images.user_id'].missing_parent_rows, '1');
  assert.deepEqual(m['blobs.uploaded_images'], {
    nonnull_payloads: '3', null_payloads: '1', empty_payloads: '1', total_payload_bytes: '2000002', max_payload_bytes: '2000000',
    missing_or_mismatched_declared_sizes: '2', at_or_above_d1_value_row_budget: '1',
  });
  assert.deepEqual(AUTH_BUCKETS.map((key) => m['auth.users'][key]), ['1', '1', '1', '1', '3', '1', '1', '1']);
  assert.equal(m['auth.users'].archived, '1');
  assert.equal(m['auth.users'].blank_email, '1');
  assert.deepEqual(m['auth.email_provider_overlap'], {
    groups: '1', affected_rows: '3', groups_with_local_and_google_providers: '1', groups_with_distinct_google_subjects: '1',
  });
  assert.doesNotMatch(output, /example\.test|subject-one|not-bcrypt|\$2b\$|abcd/);
  await db.exec('DROP TABLE public.chat_reports; CREATE VIEW public.chat_reports AS SELECT 1;');
  const rejected = await db.exec(`${preamble}; ROLLBACK;`);
  assert.equal(rejected.at(-2).rows[0].inventory_schema_ok, false);
});
