import assert from 'node:assert/strict';
import test from 'node:test';
import { hash } from 'bcryptjs';
import { HttpError } from '../src/http.ts';
import { PostgresDatabase } from '../src/repositories/postgres.ts';
import { handlePostgresAuth } from '../src/controllers/postgres-auth.ts';
import { handlePostgresAdmin } from '../src/controllers/postgres-admin.ts';
import { handlePostgresInsights } from '../src/controllers/postgres-insights.ts';
import { loginPostgres, registerPostgres, verifyPostgresToken, issuePostgresToken } from '../src/services/postgres-auth.ts';

const base = {
  id: 7, name: 'Existing User', email: 'user@example.test', password_hash: null, role: 'USER', phone: '', student_id: 'S001',
  avatar: '', avatar_url: '', google_sub: null, auth_provider: 'LOCAL', status: 'ACTIVE',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', deleted_at: null, auth_revoked_at: 0,
};

function fixture(account = base, options = {}) {
  const state = { account: structuredClone(account), inserted: 0 };
  const client = {
    async connect() {},
    async end() {},
    async query(sql, values = []) {
      if (sql.startsWith('SELECT') && sql.includes('LOWER(email)')) return { rows: state.account.email.toLowerCase() === String(values[0]).toLowerCase() ? [structuredClone(state.account)] : [], rowCount: 1 };
      if (sql.startsWith('SELECT') && sql.includes('WHERE id = $1')) return { rows: Number(values[0]) === state.account.id ? [structuredClone(state.account)] : [], rowCount: 1 };
      if (sql.startsWith('INSERT INTO users')) {
        if (options.insertError) throw options.insertError;
        state.inserted++;
        state.account = { ...state.account, id: 8, name: values[0], email: values[1], password_hash: values[2], phone: values[3], student_id: values[4] };
        return { rows: [structuredClone(state.account)], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE users SET password_hash')) {
        state.account.password_hash = values[0];
        state.account.auth_revoked_at = Math.floor(Date.now() / 1000);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { db: new PostgresDatabase(client, { connectionTimeoutMillis: 3000, statementTimeoutMillis: 5000, lockTimeoutMillis: 2000 }), state };
}

test('PostgreSQL Auth preserves bcrypt login and signs/verifies Go-compatible JWT claims', async () => {
  const f = fixture({ ...base, password_hash: await hash('secret123', 10) });
  const result = await loginPostgres(f.db, { JWT_SECRET: 'test-secret' }, 'user@example.test', 'secret123');
  assert.equal(result.user.email, base.email);
  assert.equal('password_hash' in result.user, false);
  const identity = await verifyPostgresToken(f.db, result.token, { JWT_SECRET: 'test-secret' });
  assert.equal(identity.account.id, base.id);
  await assert.rejects(loginPostgres(f.db, { JWT_SECRET: 'test-secret' }, 'user@example.test', 'wrong'), error => error.code === 'INVALID_CREDENTIALS');
});

test('PostgreSQL Auth public registration always creates USER and hashes the password', async () => {
  const f = fixture({ ...base, email: 'other@dntu.edu.vn', password_hash: null });
  const result = await registerPostgres(f.db, { JWT_SECRET: 'test-secret' }, { name: 'New User', email: 'new@dntu.edu.vn', password: 'secret123', phone: '', student_id: '' });
  assert.equal(result.user.role, 'USER');
  assert.equal(f.state.inserted, 1);
  assert.equal(await (await import('bcryptjs')).compare('secret123', f.state.account.password_hash), true);
});

test('PostgreSQL Auth rejects registration outside the DNTU domain before database writes', async () => {
  const f = fixture({ ...base, email: 'other@dntu.edu.vn', password_hash: null });
  await assert.rejects(
    registerPostgres(f.db, { JWT_SECRET: 'test-secret' }, { name: 'External', email: 'external@example.com', password: 'secret123', phone: '', student_id: '' }),
    error => error instanceof HttpError && error.status === 400 && error.code === 'INVALID_REQUEST',
  );
  assert.equal(f.state.inserted, 0);
});

test('PostgreSQL Auth maps only duplicate insert errors to account conflict', async () => {
  const duplicate = fixture({ ...base, email: 'other@dntu.edu.vn', password_hash: null }, { insertError: Object.assign(new Error('duplicate'), { code: '23505' }) });
  await assert.rejects(
    registerPostgres(duplicate.db, { JWT_SECRET: 'test-secret' }, { name: 'Duplicate', email: 'new@dntu.edu.vn', password: 'secret123', phone: '', student_id: '' }),
    error => error instanceof HttpError && error.status === 409 && error.code === 'ACCOUNT_ALREADY_EXISTS',
  );

  const unavailable = fixture({ ...base, email: 'other@dntu.edu.vn', password_hash: null }, { insertError: Object.assign(new Error('connection lost'), { code: '08006' }) });
  await assert.rejects(
    registerPostgres(unavailable.db, { JWT_SECRET: 'test-secret' }, { name: 'Unavailable', email: 'new@dntu.edu.vn', password: 'secret123', phone: '', student_id: '' }),
    error => error?.code === '08006',
  );
});

test('PostgreSQL Auth rejects revoked and inactive sessions on every request', async () => {
  const f = fixture({ ...base, password_hash: await hash('secret123', 10) });
  const result = await loginPostgres(f.db, { JWT_SECRET: 'test-secret' }, base.email, 'secret123');
  f.state.account.auth_revoked_at = Math.floor(Date.now() / 1000) + 10;
  await assert.rejects(verifyPostgresToken(f.db, result.token, { JWT_SECRET: 'test-secret' }), error => error instanceof HttpError && error.code === 'INVALID_SESSION');
});

 test('auth me and refresh never return private account columns', async () => {
  const f = fixture({ ...base, password_hash: await hash('secret123', 10), google_sub: 'synthetic-sub' });
  const env = { JWT_SECRET: 'test-secret' };
  const { token } = await loginPostgres(f.db, env, base.email, 'secret123');
  for (const [method, path] of [['GET', '/api/v1/auth/me'], ['POST', '/api/v1/auth/refresh']]) {
    const res = await handlePostgresAuth(new Request('https://example.test' + path, { method, headers: { authorization: 'Bearer ' + token } }), path, f.db, env);
    assert.equal(res.status, 200);
    const data = (await res.json()).data;
    const account = data.user ?? data;
    for (const key of ['password_hash', 'google_sub', 'auth_revoked_at']) assert.equal(Object.hasOwn(account, key), false);
  }
});

test('auth returns safe diagnostics on a missing database column', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const f = fixture();
  t.mock.method(f.db, 'query', async () => { throw Object.assign(new Error('private synthetic database detail'), { code: '42703' }); });
  const path = '/api/v1/auth/login';
  const res = await handlePostgresAuth(new Request('https://example.test' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({email: base.email, password: 'secret123'}) }), path, f.db, { JWT_SECRET: 'test-secret' });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, 'AUTH_DATABASE_CONFIGURATION');
  assert.ok(body.request_id);
  assert.doesNotMatch(JSON.stringify(body), /private synthetic|secret123/);
  assert.match(String(log.mock.calls[0].arguments[0]), /42703/);
  assert.doesNotMatch(String(log.mock.calls[0].arguments[0]), /private synthetic|secret123/);
});


test('online statistics require a persisted ADMIN role', async () => {
  const path = '/api/v1/admin/stats/presence';
  const env = { JWT_SECRET: 'test-secret' };
  const anonymous = await handlePostgresAdmin(new Request('https://example.test'+path), path, fixture().db, env);
  assert.equal(anonymous.status, 401);
  for (const role of ['USER', 'STAFF', 'ADMIN']) {
    const account = {...base, role};
    const f = fixture(account);
    const token = await issuePostgresToken(account, env);
    const original = f.db.query.bind(f.db);
    let reads = 0;
    f.db.query = async (sql, values) => {
      if (sql.includes('FROM site_presence')) { reads++; return {rows:[{active_sessions:3}],rowCount:1}; }
      return original(sql, values);
    };
    const res = await handlePostgresAdmin(new Request('https://example.test'+path,{headers:{authorization:'Bearer '+token}}),path,f.db,env);
    assert.equal(res.status, role === 'ADMIN' ? 200 : 403);
    assert.equal(reads, role === 'ADMIN' ? 1 : 0);
    if (role === 'ADMIN') assert.equal((await res.json()).data.active_sessions,3);
  }
});

test('public statistics and heartbeat do not disclose online totals', async () => {
  const f = fixture();
  f.db.query = async (sql) => {
    if (sql.includes('rate_limits')) return {rows:[{hits:1}],rowCount:1};
    if (sql.includes('FROM items i')) return {rows:[{members:'3',total_posts:'4',returned_posts:'1',active_sessions:'9'}],rowCount:1};
    if (sql.includes('INSERT INTO site_presence')) return {rows:[{session_id:'a'.repeat(32)}],rowCount:1};
    return {rows:[],rowCount:0};
  };
  const path = '/api/v1/statistics';
  const stats = await handlePostgresInsights(new Request('https://example.test'+path),path,f.db);
  assert.equal(stats.status,200);
  const body = await stats.json();
  assert.equal(body.members,3);
  assert.equal(body.returned_post_rate,25);
  assert.equal(Object.hasOwn(body,'active_sessions'),false);
  const beatPath = path+'/heartbeat';
  const beat = await handlePostgresInsights(new Request('https://example.test'+beatPath,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({session_id:'a'.repeat(32)})}),beatPath,f.db);
  assert.equal(beat.status,200);
  assert.equal(Object.hasOwn(await beat.json(),'active_sessions'),false);
});


test('dedicated ADMIN login checks stored role before issuing JWT and preserves ordinary login', async () => {
  const env = { JWT_SECRET: 'test-secret' };
  const password = 'synthetic-admin-test-password';
  const password_hash = await hash(password, 10);
  const route = (db, path, supplied = password) => handlePostgresAuth(new Request('https://example.test'+path, {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({email:base.email,password:supplied,role:'ADMIN'}),
  }),path,db,env);
  const path = '/api/v1/auth/admin/login';
  for (const role of ['USER','STAFF','ADMIN']) {
    const {db} = fixture({...base,role,password_hash});
    const response = await route(db,path);
    const body = await response.json();
    assert.equal(response.status,role==='ADMIN'?200:401);
    if(role==='ADMIN') {
      assert.equal(body.data.user.role,'ADMIN');
      assert.equal((await verifyPostgresToken(db,body.data.token,env)).account.role,'ADMIN');
    } else {
      assert.equal(body.error,'INVALID_CREDENTIALS');
      assert.equal(Object.hasOwn(body,'data'),false);
    }
    assert.equal((await route(db,'/api/v1/auth/login')).status,200);
  }
  const {db}=fixture({...base,role:'ADMIN',password_hash});
  assert.equal((await route(db,path,'wrong')).status,401);
});
