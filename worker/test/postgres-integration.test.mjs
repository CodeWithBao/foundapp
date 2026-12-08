import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from 'pg';
import { withPostgres } from '../src/repositories/postgres.ts';
import { handlePostgresAdmin } from '../src/controllers/postgres-admin.ts';
import { handlePostgresItems } from '../src/controllers/postgres-items.ts';
import { issuePostgresToken } from '../src/services/postgres-auth.ts';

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


test('real PostgreSQL admin aggregates and paginated users isolate roles, hidden and deleted posts', {skip}, async () => {
  const env = {JWT_SECRET:'synthetic-admin-integration-test'};
  await withPostgres({connectionString}, async db => {
    await db.query(`CREATE TEMP TABLE users (id BIGINT PRIMARY KEY, name TEXT, email TEXT, password_hash TEXT, role TEXT, phone TEXT, student_id TEXT, avatar TEXT, avatar_url TEXT, google_sub TEXT, auth_provider TEXT, status TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(), deleted_at TIMESTAMPTZ, auth_revoked_at BIGINT DEFAULT 0)`);
    await db.query(`CREATE TEMP TABLE items (id BIGINT PRIMARY KEY, user_id BIGINT, title TEXT, type TEXT, status TEXT, category_id BIGINT, location_id BIGINT, is_hidden BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW(), created_at TIMESTAMPTZ DEFAULT NOW())`);
    await db.query(`CREATE TEMP TABLE claims (id BIGINT PRIMARY KEY, status TEXT, deleted_at TIMESTAMPTZ)`);
    await db.query(`CREATE TEMP TABLE categories (id BIGINT PRIMARY KEY, name TEXT)`);
    await db.query(`CREATE TEMP TABLE locations (id BIGINT PRIMARY KEY, name TEXT)`);
    await db.query(`CREATE TEMP TABLE audit_logs (user_id BIGINT,user_name TEXT,action TEXT,entity TEXT,entity_id BIGINT,description TEXT,created_at TIMESTAMPTZ)`);
    await db.query("INSERT INTO users (id,name,email,role,status,auth_provider) VALUES (1,'Admin','admin@example.test','ADMIN','ACTIVE','LOCAL'),(2,'Student','student@example.test','USER','ACTIVE','LOCAL'),(3,'Staff','staff@example.test','STAFF','ACTIVE','LOCAL')");
    await db.query("INSERT INTO categories VALUES (1,'Mouse')");
    await db.query("INSERT INTO locations VALUES (1,'Library')");
    await db.query("INSERT INTO items (id,user_id,title,type,status,category_id,location_id,is_hidden,deleted_at) VALUES (1,2,'Mouse A','LOST','LOST',1,1,FALSE,NULL),(2,2,'Mouse B','FOUND','RETURNED',1,1,TRUE,NULL),(3,2,'Deleted','FOUND','FOUND',1,1,FALSE,NOW())");
    await db.query("INSERT INTO claims VALUES (1,'APPROVED',NULL),(2,'COMPLETED',NULL),(3,'PENDING',NOW())");
    const accounts = (await db.query('SELECT * FROM users ORDER BY id')).rows;
    const adminToken=await issuePostgresToken(accounts[0],env);
    const userToken=await issuePostgresToken(accounts[1],env);
    const route=async (path,token=adminToken,method='GET',body)=>handlePostgresAdmin(new Request('https://example.test'+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),path.split('?')[0],db,env);
    const overview=await route('/api/v1/admin/stats/overview');
    assert.equal(overview.status,200);
    assert.deepEqual((await overview.json()).data,{total_users:3,total_items:2,total_lost_items:1,total_found_items:1,total_returned_items:1});
    assert.equal((await route('/api/v1/admin/stats/overview',userToken)).status,403);
    const users=await route('/api/v1/admin/users?role=USER&status=active&page=1&limit=1');
    assert.equal(users.status,200);
    const page=(await users.json()).data;
    assert.equal(page.total,1);
    assert.equal(page.users[0].post_count,2);
    assert.equal(Object.hasOwn(page.users[0],'password_hash'),false);
    assert.equal((await route('/api/v1/admin/users?page=NaN')).status,400);
    assert.deepEqual((await (await route('/api/v1/admin/stats/claims')).json()).data,[{status:'APPROVED',value:1},{status:'COMPLETED',value:1}]);
    assert.deepEqual((await (await route('/api/v1/admin/stats/distribution')).json()).data,{categories:[{name:'Mouse',value:2}],locations:[{name:'Library',value:2}]});
    assert.equal((await route('/api/v1/admin/posts/1/visibility',userToken,'PUT',{is_hidden:true})).status,403);
    assert.equal((await route('/api/v1/admin/posts/1/visibility',adminToken,'PUT',{is_hidden:true})).status,200);
    assert.deepEqual((await db.query('SELECT status,is_hidden FROM items WHERE id=1')).rows[0],{status:'LOST',is_hidden:true});
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM audit_logs')).rows[0].count,1);
    const forbidden=await handlePostgresItems(new Request('https://example.test/api/v1/items?administration=1',{headers:{authorization:'Bearer '+userToken}}),'/api/v1/items',db,env);
    assert.equal(forbidden.status,403);
  });
});
