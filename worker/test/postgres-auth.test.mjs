import assert from 'node:assert/strict';
import test from 'node:test';
import { hash } from 'bcryptjs';
import { HttpError } from '../src/http.ts';
import { PostgresDatabase } from '../src/repositories/postgres.ts';
import { handlePostgresAuth } from '../src/controllers/postgres-auth.ts';
import { handlePostgresAdmin } from '../src/controllers/postgres-admin.ts';
import { handlePostgresInsights } from '../src/controllers/postgres-insights.ts';
import { loginPostgres, registerPostgres, verifyPostgresToken, issuePostgresToken, requestGooglePasswordReset, verifyGooglePasswordReset } from '../src/services/postgres-auth.ts';
import { checkPasswordResetEmailReadiness } from '../src/services/password-reset-email.ts';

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

test('Resend readiness validates the configured sender domain without returning secret values', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ name: 'mail.example.test', status: 'verified', capabilities: { sending: 'enabled', receiving: 'disabled' } }] }));
  const result = await checkPasswordResetEmailReadiness({ RESEND_API_KEY: 'synthetic-resend-key', PASSWORD_RESET_FROM_EMAIL: 'UniFind <no-reply@mail.example.test>' });
  assert.deepEqual(result, { api_reachable: true, sender_domain_verified: true, sending_enabled: true, test_only: false });
  assert.equal(request.mock.calls[0].arguments[0], 'https://api.resend.com/domains');
  assert.doesNotMatch(JSON.stringify(result), /synthetic|example\.test|no-reply/);
});

test('Resend readiness reports an unverified sender as test-only', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ name: 'example.test', status: 'pending', capabilities: { sending: 'disabled' } }] }));
  assert.equal((await checkPasswordResetEmailReadiness({ RESEND_API_KEY: 'synthetic-resend-key', PASSWORD_RESET_FROM_EMAIL: 'no-reply@example.test' })).test_only, true);
});

test('Google password reset sends a one-time OTP and converts the account to password login', async t => {
  const account = { ...base, email: 'google@dntu.edu.vn', auth_provider: 'GOOGLE', google_sub: 'google-sub' };
  const state = { account: structuredClone(account), otp: null };
  const client = {
    async connect() {},
    async end() {},
    async query(sql, values = []) {
      if (sql.includes('LOWER(email)') || sql.includes('SELECT id FROM users WHERE id = $1')) return { rows: [structuredClone(state.account)], rowCount: 1 };
      if (sql.includes('COUNT(*)::int AS count FROM password_reset_otps')) return { rows: [{count: state.otp ? 1 : 0}], rowCount: 1 };
      if (sql.includes('FROM password_reset_otps')) return { rows: state.otp ? [structuredClone(state.otp)] : [], rowCount: state.otp ? 1 : 0 };
      if (sql.startsWith('UPDATE password_reset_otps SET consumed_at')) { if (state.otp) state.otp.consumed_at = new Date().toISOString(); return { rows: [], rowCount: 1 }; }
      if (sql.startsWith('INSERT INTO password_reset_otps')) { state.otp = { id: 1, otp_hash: values[1], expires_at: values[2].toISOString(), attempts: 0, created_at: new Date().toISOString() }; return { rows: [{ id: 1 }], rowCount: 1 }; }
      if (sql.startsWith('UPDATE users SET password_hash')) { state.account.password_hash = values[0]; state.account.auth_revoked_at = Math.floor(Date.now() / 1000); return { rows: [], rowCount: 1 }; }
      if (sql === 'BEGIN' || sql.startsWith('SET LOCAL') || sql === 'COMMIT') return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  const db = new PostgresDatabase(client, { connectionTimeoutMillis: 3000, statementTimeoutMillis: 5000, lockTimeoutMillis: 2000 });
  const sent = t.mock.method(globalThis, 'fetch', async (_url, _init) => Response.json({ id: 'email-id' }, { status: 200 }));
  const env = { RESEND_API_KEY: 'synthetic-resend-key', PASSWORD_RESET_FROM_EMAIL: 'UniFind <no-reply@example.test>' };
  await requestGooglePasswordReset(db, env, account.email);
  assert.equal(sent.mock.callCount(), 1);
  const emailBody = JSON.parse(sent.mock.calls[0].arguments[1].body);
  const otp = emailBody.text.match(/\b\d{6}\b/)[0];
  assert.equal(emailBody.to[0], account.email);
  await verifyGooglePasswordReset(db, account.email, otp, 'NewSecret123!');
  assert.equal(await (await import('bcryptjs')).compare('NewSecret123!', state.account.password_hash), true);
  assert.ok(state.otp.consumed_at);
});

function passwordResetFixture(overrides = {}) {
  const state = {
    account: { ...base, email: 'google@dntu.edu.vn', auth_provider: 'GOOGLE', google_sub: 'google-sub', ...overrides },
    otps: [],
    nextId: 1,
  };
  const client = {
    async connect() {},
    async end() {},
    async query(sql, values = []) {
      if (sql.includes('LOWER(email)') || (sql.includes('WHERE id = $1') && sql.includes('FROM users'))) return { rows: [structuredClone(state.account)], rowCount: 1 };
      if (sql.startsWith('UPDATE password_reset_otps SET consumed_at = NOW() WHERE user_id')) {
        for (const otp of state.otps) if (otp.user_id === values[0] && !otp.consumed_at) otp.consumed_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO password_reset_otps')) {
        const otp = { id: state.nextId++, user_id: values[0], otp_hash: values[1], expires_at: values[2].toISOString(), attempts: 0, created_at: new Date().toISOString(), consumed_at: null };
        state.otps.push(otp);
        return { rows: [{ id: otp.id }], rowCount: 1 };
      }
      if (sql.includes('COUNT(*)::int AS count FROM password_reset_otps')) return { rows: [{count: state.otps.filter(row => row.user_id === values[0] && Date.now() - Date.parse(row.created_at) < 3600000).length}], rowCount: 1 };
      if (sql.includes('FROM password_reset_otps')) {
        const otp = state.otps.filter(row => row.user_id === values[0] && (!sql.includes('consumed_at IS NULL') || !row.consumed_at)).at(-1);
        return { rows: otp ? [structuredClone(otp)] : [], rowCount: otp ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE password_reset_otps SET attempts')) {
        const otp = state.otps.find(row => row.id === values[0] && !row.consumed_at);
        if (otp) otp.attempts++;
        return { rows: [], rowCount: otp ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE password_reset_otps SET consumed_at = NOW() WHERE id')) {
        const otp = state.otps.find(row => row.id === values[0] && !row.consumed_at);
        if (otp) otp.consumed_at = new Date().toISOString();
        return { rows: [], rowCount: otp ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE users SET password_hash')) {
        state.account.password_hash = values[0];
        state.account.auth_revoked_at = Math.floor(Date.now() / 1000);
        return { rows: [], rowCount: 1 };
      }
      if (sql === 'BEGIN' || sql.startsWith('SET LOCAL') || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  return { db: new PostgresDatabase(client, { connectionTimeoutMillis: 3000, statementTimeoutMillis: 5000, lockTimeoutMillis: 2000 }), state };
}

test('Google password reset throttles resend for 60 seconds', async t => {
  const f = passwordResetFixture();
  const sent = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'email-id' }));
  const env = { RESEND_API_KEY: 'synthetic-resend-key', PASSWORD_RESET_FROM_EMAIL: 'UniFind <no-reply@example.test>' };
  await requestGooglePasswordReset(f.db, env, f.state.account.email);
  await requestGooglePasswordReset(f.db, env, f.state.account.email);
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(f.state.otps.length, 1);
});

test('Google password reset rejects wrong and expired OTPs and limits attempts', async () => {
  const f = passwordResetFixture();
  f.state.otps.push({ id: 1, user_id: base.id, otp_hash: await hash('123456', 10), expires_at: new Date(Date.now() + 60_000).toISOString(), attempts: 0, created_at: new Date().toISOString(), consumed_at: null });
  for (let attempt = 1; attempt <= 5; attempt++) {
    await assert.rejects(verifyGooglePasswordReset(f.db, f.state.account.email, '654321', 'StrongPassword123!'), error => error instanceof HttpError && error.code === 'INVALID_OTP');
    assert.equal(f.state.otps[0].attempts, attempt);
  }
  await assert.rejects(verifyGooglePasswordReset(f.db, f.state.account.email, '123456', 'StrongPassword123!'), error => error instanceof HttpError && error.code === 'INVALID_OTP');
  f.state.otps[0] = { ...f.state.otps[0], attempts: 0, expires_at: new Date(Date.now() - 1).toISOString() };
  await assert.rejects(verifyGooglePasswordReset(f.db, f.state.account.email, '123456', 'StrongPassword123!'), error => error instanceof HttpError && error.code === 'INVALID_OTP');
});

test('Google password reset is single-use, preserves Google identity, enables password login, and revokes old sessions', async () => {
  const f = passwordResetFixture();
  const env = { JWT_SECRET: 'test-secret' };
  const oldToken = await issuePostgresToken(f.state.account, env);
  f.state.otps.push({ id: 1, user_id: base.id, otp_hash: await hash('123456', 10), expires_at: new Date(Date.now() + 60_000).toISOString(), attempts: 0, created_at: new Date().toISOString(), consumed_at: null });
  await verifyGooglePasswordReset(f.db, f.state.account.email, '123456', 'StrongPassword123!');
  assert.equal(f.state.account.auth_provider, 'GOOGLE');
  assert.equal(f.state.account.google_sub, 'google-sub');
  assert.equal((await loginPostgres(f.db, env, f.state.account.email, 'StrongPassword123!')).user.auth_provider, 'GOOGLE');
  await assert.rejects(verifyPostgresToken(f.db, oldToken, env), error => error instanceof HttpError && error.code === 'INVALID_SESSION');
  await assert.rejects(verifyGooglePasswordReset(f.db, f.state.account.email, '123456', 'AnotherStrong123!'), error => error instanceof HttpError && error.code === 'INVALID_OTP');
});

test('Google password reset consumes an OTP when email delivery fails', async t => {
  const f = passwordResetFixture();
  t.mock.method(globalThis, 'fetch', async () => new Response('rejected', { status: 403 }));
  const log = t.mock.method(console, 'error', () => {});
  const env = { RESEND_API_KEY: 'synthetic-resend-key', PASSWORD_RESET_FROM_EMAIL: 'no-reply@example.test' };
  assert.deepEqual(await requestGooglePasswordReset(f.db, env, f.state.account.email), {accepted:true});
  assert.ok(f.state.otps[0].consumed_at);
  await requestGooglePasswordReset(f.db, env, f.state.account.email);
  assert.equal(f.state.otps.length,1);
  assert.equal(log.mock.callCount(),1);
  const diagnostic = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(diagnostic.provider_status,403);
  assert.equal(diagnostic.reason,'provider_rejected');
  assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic|example\.test/);
});

test('Google password reset enforces the strong password policy', async () => {
  const f = passwordResetFixture();
  f.state.otps.push({ id: 1, user_id: base.id, otp_hash: await hash('123456', 10), expires_at: new Date(Date.now() + 60_000).toISOString(), attempts: 0, created_at: new Date().toISOString(), consumed_at: null });
  await assert.rejects(verifyGooglePasswordReset(f.db, f.state.account.email, '123456', 'short'), error => error instanceof HttpError && error.code === 'WEAK_PASSWORD');
});

test('Google password reset does not reveal account existence when email is not configured', async () => {
  const f = fixture();
  await assert.rejects(requestGooglePasswordReset(f.db, { }, 'unknown@dntu.edu.vn'), error => error instanceof HttpError && error.code === 'PASSWORD_RESET_NOT_CONFIGURED');
});

test('ADMIN reset refuses to convert a Google account into local-password authentication', async () => {
  const admin = { ...base, id: 1, role: 'ADMIN', email: 'admin@example.test' };
  const f = fixture(admin);
  const original = f.db.query.bind(f.db);
  f.db.query = async (sql, values) => {
    if (sql.includes('SELECT auth_provider, google_sub')) return { rows: [{ auth_provider: 'GOOGLE', google_sub: 'google-sub' }], rowCount: 1 };
    return original(sql, values);
  };
  const path = '/api/v1/admin/users/8/reset-password';
  const token = await issuePostgresToken(admin, { JWT_SECRET: 'test-secret' });
  const response = await handlePostgresAdmin(new Request('https://example.test' + path, {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ new_password: 'StrongPassword123!' }),
  }), path, f.db, { JWT_SECRET: 'test-secret' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'GOOGLE_ACCOUNT_RESET_VIA_OTP');
});

test('ADMIN resets a LOCAL account password and revokes its previous sessions', async () => {
  const admin = { ...base, id: 1, role: 'ADMIN', email: 'admin@example.test' };
  const target = { ...base, id: 8, email: 'local@dntu.edu.vn', password_hash: await hash('OldStrong123!', 10) };
  const oldTargetToken = await issuePostgresToken(target, { JWT_SECRET: 'test-secret' });
  const state = { admin: structuredClone(admin), target: structuredClone(target) };
  const client = {
    async connect() {}, async end() {},
    async query(sql, values = []) {
      if (sql.includes('FROM users WHERE id = $1 LIMIT 1')) {
        const account = Number(values[0]) === admin.id ? state.admin : state.target;
        return { rows: [structuredClone(account)], rowCount: 1 };
      }
      if (sql.includes('SELECT auth_provider, google_sub')) return { rows: [{ auth_provider: 'LOCAL', google_sub: null }], rowCount: 1 };
      if (sql.startsWith('UPDATE users SET password_hash')) {
        state.target.password_hash = values[0];
        state.target.auth_revoked_at = Math.floor(Date.now() / 1000);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  const db = new PostgresDatabase(client, { connectionTimeoutMillis: 3000, statementTimeoutMillis: 5000, lockTimeoutMillis: 2000 });
  const adminToken = await issuePostgresToken(admin, { JWT_SECRET: 'test-secret' });
  const path = '/api/v1/admin/users/8/reset-password';
  const response = await handlePostgresAdmin(new Request('https://example.test' + path, { method: 'PUT', headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' }, body: JSON.stringify({ new_password: 'NewStrongPassword123!' }) }), path, db, { JWT_SECRET: 'test-secret' });
  assert.equal(response.status, 200);
  assert.equal(await (await import('bcryptjs')).compare('NewStrongPassword123!', state.target.password_hash), true);
  await assert.rejects(verifyPostgresToken(db, oldTargetToken, { JWT_SECRET: 'test-secret' }), error => error instanceof HttpError && error.code === 'INVALID_SESSION');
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

test('consumed reset requests count toward hourly cap and ADMIN never uses email recovery', async t => {
  const f = passwordResetFixture();
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({id:'email-id'}));
  const env={RESEND_API_KEY:'synthetic-resend-key', PASSWORD_RESET_FROM_EMAIL:'no-reply@example.test'};
  for(let i=0;i<5;i++) f.state.otps.push({id:i+1,user_id:base.id,created_at:new Date(Date.now()-120000).toISOString(),consumed_at:new Date().toISOString()});
  assert.deepEqual(await requestGooglePasswordReset(f.db,env,f.state.account.email),{accepted:true});
  assert.equal(send.mock.callCount(),0);
  const admin=passwordResetFixture({role:'ADMIN'});
  assert.deepEqual(await requestGooglePasswordReset(admin.db,env,admin.state.account.email),{accepted:true});
  await assert.rejects(verifyGooglePasswordReset(admin.db,admin.state.account.email,'123456','StrongPassword123!'),e=>e.code==='INVALID_OTP');
  assert.equal(send.mock.callCount(),0);
});
