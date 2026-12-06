import assert from 'node:assert/strict';
import test from 'node:test';
import { hash } from 'bcryptjs';
import { HttpError } from '../src/http.ts';
import { PostgresDatabase } from '../src/repositories/postgres.ts';
import { loginPostgres, registerPostgres, verifyPostgresToken } from '../src/services/postgres-auth.ts';

const base = {
  id: 7, name: 'Existing User', email: 'user@example.test', password_hash: null, role: 'USER', phone: '', student_id: 'S001',
  avatar: '', avatar_url: '', google_sub: null, auth_provider: 'LOCAL', status: 'ACTIVE',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', deleted_at: null, auth_revoked_at: 0,
};

function fixture(account = base) {
  const state = { account: structuredClone(account), inserted: 0 };
  const client = {
    async connect() {},
    async end() {},
    async query(sql, values = []) {
      if (sql.startsWith('SELECT') && sql.includes('LOWER(email)')) return { rows: state.account.email.toLowerCase() === String(values[0]).toLowerCase() ? [structuredClone(state.account)] : [], rowCount: 1 };
      if (sql.startsWith('SELECT') && sql.includes('WHERE id = $1')) return { rows: Number(values[0]) === state.account.id ? [structuredClone(state.account)] : [], rowCount: 1 };
      if (sql.startsWith('INSERT INTO users')) {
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
  const f = fixture({ ...base, email: 'other@example.test', password_hash: null });
  const result = await registerPostgres(f.db, { JWT_SECRET: 'test-secret' }, { name: 'New User', email: 'new@example.test', password: 'secret123', phone: '', student_id: '' });
  assert.equal(result.user.role, 'USER');
  assert.equal(f.state.inserted, 1);
  assert.equal(await (await import('bcryptjs')).compare('secret123', f.state.account.password_hash), true);
});

test('PostgreSQL Auth rejects revoked and inactive sessions on every request', async () => {
  const f = fixture({ ...base, password_hash: await hash('secret123', 10) });
  const result = await loginPostgres(f.db, { JWT_SECRET: 'test-secret' }, base.email, 'secret123');
  f.state.account.auth_revoked_at = Math.floor(Date.now() / 1000) + 10;
  await assert.rejects(verifyPostgresToken(f.db, result.token, { JWT_SECRET: 'test-secret' }), error => error instanceof HttpError && error.code === 'INVALID_SESSION');
});
