import assert from 'node:assert/strict';
import test from 'node:test';
import { withPostgres } from '../src/repositories/postgres.ts';

function fakeClient(log, failure) {
  return {
    async connect() { log.push(['connect']); },
    async end() { log.push(['end']); },
    async query(text, values = []) {
      log.push(['query', text, values]);
      if (failure && text === 'SELECT fail') throw failure;
      return { rows: [{ ok: true }], rowCount: 1 };
    },
  };
}

test('Hyperdrive PostgreSQL adapter uses parameterized queries and bounded transactions', async () => {
  const log = [];
  const result = await withPostgres({ connectionString: 'postgresql://runtime.invalid/db' }, async db => {
    const response = await db.query('SELECT id FROM users WHERE email = $1', ['user@example.test']);
    return db.transaction(async tx => ({ response, nested: await tx.query('SELECT 1') }));
  }, { statementTimeoutMillis: 7000, lockTimeoutMillis: 1500 }, config => {
    assert.equal(config.connectionString, 'postgresql://runtime.invalid/db');
    assert.equal(config.connectionTimeoutMillis, 3000);
    assert.equal(config.statement_timeout, 7000);
    return fakeClient(log);
  });
  assert.equal(result.response.rows[0].ok, true);
  assert.deepEqual(log.map(entry => entry[0]), ['connect', 'query', 'query', 'query', 'query', 'query', 'query', 'end']);
  assert.deepEqual(log[1], ['query', 'SELECT id FROM users WHERE email = $1', ['user@example.test']]);
  assert.equal(log[6][1], 'COMMIT');
});

test('Hyperdrive PostgreSQL adapter rolls back and closes the client after a query failure', async () => {
  const log = [];
  await assert.rejects(withPostgres({ connectionString: 'postgresql://runtime.invalid/db' }, db => db.transaction(() => db.query('SELECT fail')), {}, () => fakeClient(log, new Error('query failed'))), /query failed/);
  assert.equal(log.at(-2)[1], 'ROLLBACK');
  assert.deepEqual(log.at(-1), ['end']);
});

test('Hyperdrive PostgreSQL adapter fails closed without a binding', async () => {
  await assert.rejects(withPostgres(undefined, async () => null), /HYPERDRIVE binding is required/);
});
