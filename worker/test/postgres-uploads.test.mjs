import assert from 'node:assert/strict';
import test from 'node:test';
import { SignJWT } from 'jose';
import { PostgresDatabase } from '../src/repositories/postgres.ts';
import { handlePostgresUploads } from '../src/controllers/postgres-uploads.ts';

const secret = 'upload-test-secret';
const account = {
  id: 7, name: 'User', email: 'user@example.test', password_hash: null, role: 'USER', phone: '', student_id: 'S001',
  avatar: '', avatar_url: '', google_sub: null, auth_provider: 'LOCAL', status: 'ACTIVE',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', deleted_at: null, auth_revoked_at: 0,
};

async function token() {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ user_id: account.id, email: account.email, role: account.role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(secret));
}

function fixture() {
  const calls = [];
  const client = {
    async connect() {}, async end() {},
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes('FROM users WHERE id = $1')) return { rows: [account], rowCount: 1 };
      if (sql.startsWith('INSERT INTO uploaded_images')) return { rows: [{ id: values[0], content_type: values[2], size: values[4] }], rowCount: 1 };
      if (sql.startsWith('SELECT content_type, data')) return { rows: [{ content_type: 'image/png', data: Uint8Array.from([137, 80, 78, 71]) }], rowCount: 1 };
      if (sql.startsWith('DELETE FROM uploaded_images')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  return { db: new PostgresDatabase(client, { connectionTimeoutMillis: 3000, statementTimeoutMillis: 5000, lockTimeoutMillis: 2000 }), calls };
}

function uploadRequest(jwt, bytes, type = 'image/png') {
  const form = new FormData();
  form.append('image', new File([bytes], 'photo.png', { type }));
  return new Request('https://api.example.test/api/v1/uploads', { method: 'POST', headers: { authorization: `Bearer ${jwt}` }, body: form });
}

test('legacy upload validates image bytes and stores PostgreSQL-compatible metadata', async () => {
  const f = fixture();
  const response = await handlePostgresUploads(uploadRequest(await token(), Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])), '/api/v1/uploads', f.db, { JWT_SECRET: secret });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.match(body.data.url, /^\/api\/v1\/uploads\/[a-f0-9]{32}$/);
  const insert = f.calls.find(call => call.sql.startsWith('INSERT INTO uploaded_images'));
  assert.equal(insert.values[2], 'image/png');
  assert.equal(insert.values[4], 8);
});

test('legacy upload rejects spoofed MIME content before insert', async () => {
  const f = fixture();
  const response = await handlePostgresUploads(uploadRequest(await token(), Uint8Array.from([1, 2, 3]), 'image/png'), '/api/v1/uploads', f.db, { JWT_SECRET: secret });
  assert.equal(response.status, 415);
  assert.equal(f.calls.some(call => call.sql.startsWith('INSERT INTO uploaded_images')), false);
});

test('legacy upload GET returns PostgreSQL bytes and DELETE enforces authenticated owner query', async () => {
  const f = fixture();
  const id = '0123456789abcdef0123456789abcdef';
  const get = await handlePostgresUploads(new Request(`https://api.example.test/api/v1/uploads/${id}`), `/api/v1/uploads/${id}`, f.db, { JWT_SECRET: secret });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await get.arrayBuffer())], [137, 80, 78, 71]);
  const remove = await handlePostgresUploads(new Request(`https://api.example.test/api/v1/uploads/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${await token()}` } }), `/api/v1/uploads/${id}`, f.db, { JWT_SECRET: secret });
  assert.equal(remove.status, 200);
  const deletion = f.calls.find(call => call.sql.startsWith('DELETE FROM uploaded_images'));
  assert.deepEqual(deletion.values, [id, account.id]);
});
