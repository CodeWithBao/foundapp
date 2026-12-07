import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from 'pg';
import { withPostgres } from '../src/repositories/postgres.ts';

const connectionString = process.env.POSTGRES_TEST_URL;
const skip = !connectionString;
const suffix = `${process.pid}_${Date.now()}`.replace(/[^a-zA-Z0-9_]/g, '_');
const uploads = `upload_fixture_${suffix}`;
const conversations = `chat_fixture_${suffix}`;

async function sql(text, values = []) {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await client.query(text, values); } finally { await client.end(); }
}

async function setup() {
  await sql(`CREATE TABLE ${uploads} (
    id TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    file_name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 10485760),
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await sql(`CREATE TABLE ${conversations} (
    id BIGSERIAL PRIMARY KEY,
    item_id BIGINT NOT NULL,
    participant_a BIGINT NOT NULL,
    participant_b BIGINT NOT NULL,
    UNIQUE (item_id, participant_a, participant_b)
  )`);
}

async function teardown() {
  await sql(`DROP TABLE IF EXISTS ${conversations}, ${uploads}`);
}

test('real PostgreSQL fixture enforces bytea, rollback and constraints', { skip }, async t => {
  await setup();
  t.after(teardown);
  await sql(`INSERT INTO ${uploads} (id, user_id, content_type, file_name, size, data) VALUES ($1, $2, $3, $4, $5, $6)`, [
    '0123456789abcdef0123456789abcdef', 7, 'image/png', 'photo.png', 8, Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
  ]);
  const stored = await sql(`SELECT content_type, size, data FROM ${uploads} WHERE id = $1`, ['0123456789abcdef0123456789abcdef']);
  assert.equal(stored.rows[0].content_type, 'image/png');
  assert.equal(stored.rows[0].size, 8);
  assert.deepEqual([...stored.rows[0].data], [137, 80, 78, 71, 13, 10, 26, 10]);
  await assert.rejects(sql(`INSERT INTO ${uploads} (id, user_id, content_type, file_name, size, data) VALUES ($1, $2, $3, $4, $5, $6)`, ['bad', 7, 'image/gif', 'bad.gif', 1, Uint8Array.from([1])]), /violates check constraint/);
  await assert.rejects(withPostgres({ connectionString }, db => db.transaction(async tx => {
    await tx.query(`INSERT INTO ${uploads} (id, user_id, content_type, file_name, size, data) VALUES ($1, $2, $3, $4, $5, $6)`, ['rollback', 7, 'image/png', 'rollback.png', 1, Uint8Array.from([1])]);
    throw new Error('fixture rollback');
  })), /fixture rollback/);
  const rolledBack = await sql(`SELECT COUNT(*)::int AS count FROM ${uploads} WHERE id = 'rollback'`);
  assert.equal(rolledBack.rows[0].count, 0);
});

test('real PostgreSQL fixture serializes concurrent conversation uniqueness', { skip }, async t => {
  await setup();
  t.after(teardown);
  const insert = () => withPostgres({ connectionString }, db => db.transaction(tx => tx.query(
    `INSERT INTO ${conversations} (item_id, participant_a, participant_b) VALUES ($1, $2, $3) ON CONFLICT (item_id, participant_a, participant_b) DO NOTHING RETURNING id`,
    [11, 7, 8],
  )));
  const results = await Promise.all([insert(), insert()]);
  assert.equal(results.filter(result => result.rows.length === 1).length, 1);
  const count = await sql(`SELECT COUNT(*)::int AS count FROM ${conversations}`);
  assert.equal(count.rows[0].count, 1);
});


test('Worker client preserves safe bigint IDs and epoch values as numbers, without rounding unsafe IDs', { skip }, async () => {
  const result = await withPostgres({ connectionString }, db => db.query("SELECT 7::bigint AS id, 8::bigint AS user_id, 0::bigint AS auth_revoked_at, '7'::text AS text_id"));
  assert.deepEqual(result.rows[0], { id: 7, user_id: 8, auth_revoked_at: 0, text_id: '7' });
  await assert.rejects(withPostgres({ connectionString }, db => db.query('SELECT 9007199254740993::bigint AS id')), /outside safe range/);
});
