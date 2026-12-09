import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePostgresNotifications } from '../src/controllers/postgres-notifications.ts';
import { PostgresDatabase } from '../src/repositories/postgres.ts';
import { issuePostgresToken } from '../src/services/postgres-auth.ts';

const account = {
  id: 7, name: 'Recipient', email: 'recipient@example.test', password_hash: null, role: 'USER',
  phone: '', student_id: '', avatar: '', avatar_url: '', google_sub: null, auth_provider: 'LOCAL',
  status: 'ACTIVE', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  deleted_at: null, auth_revoked_at: 0,
};

test('notification listing resolves current and legacy chat links only through recipient conversations', async () => {
  const queries = [];
  const client = {
    async query(sql, values = []) {
      queries.push([sql, values]);
      if (sql.includes('FROM users WHERE id = $1')) return { rows: [account], rowCount: 1 };
      return { rows: [{ id: 1, user_id: 7, type: 'CHAT_MESSAGE', related_id: 81 }], rowCount: 1 };
    },
  };
  const db = new PostgresDatabase(client, { connectionTimeoutMillis: 3000, statementTimeoutMillis: 5000, lockTimeoutMillis: 2000 });
  const env = { JWT_SECRET: 'synthetic-notification-secret' };
  const token = await issuePostgresToken(account, env);
  const request = new Request('https://example.test/api/v1/notifications', { headers: { authorization: `Bearer ${token}` } });
  const response = await handlePostgresNotifications(request, '/api/v1/notifications', db, env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].related_id, 81);
  const [query, values] = queries.at(-1);
  assert.match(query, /c\.id = n\.related_id/);
  assert.match(query, /c\.item_id = n\.related_id/);
  assert.match(query, /c\.participant_a = \$1 OR c\.participant_b = \$1/);
  assert.match(query, /c\.deleted_by_a_at IS NULL/);
  assert.match(query, /target_type/);
  assert.deepEqual(values, [account.id, account.role]);
});
