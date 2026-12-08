import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const hook = fileURLToPath(new URL('../../.githooks/check-protected-files.sh', import.meta.url));

function run(paths) {
  return () => execFileSync('sh', [hook], {
    cwd: root,
    input: `${paths.join('\n')}\n`,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

test('allows only numbered source migrations in approved directories', () => {
  assert.doesNotThrow(run([
    'worker/migrations/0001_accounts.sql',
    'worker/postgres-migrations/0001_runtime_contract.sql',
    'backend/migrations/20261114_admin_account_lifecycle.sql',
  ]));
});

test('blocks SQL outside approved migration paths and invalid migration names', () => {
  assert.throws(run([
    'schema.sql',
    'backups/0001_dump.sql',
    'worker/migrations/readme.sql',
    'worker/migrations/nested/0001_nested.sql',
    'worker/postgres-migrations/1_runtime_contract.sql',
    'backend/migrations/2026_runtime_contract.sql',
  ]));
});

test('continues protecting sensitive non-SQL files', () => {
  assert.throws(run(['private/data.json', 'credentials.json', 'private-key.pem', 'notes.md']));
  assert.doesNotThrow(run(['.env.example', 'README.md', 'AGENTS.md']));
});
