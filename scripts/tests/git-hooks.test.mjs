import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hooks = resolve(dirname(fileURLToPath(import.meta.url)), '../../.githooks');
const shell = process.platform === 'win32' ? 'bash.exe' : 'sh';
const runHook = (name, cwd, input = '') => spawnSync(shell, [join(hooks, name)], { cwd, input, encoding: 'utf8' });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, path, text = 'safe\n') => {
  const dest = join(dir, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text);
};

function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'unifind-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Hook Test');
  git(dir, 'config', 'user.email', 'hooks@example.invalid');
  git(dir, 'config', 'core.hooksPath', join(dir, 'no-hooks'));
  return dir;
}

test('path allowlist is exact and sensitive paths remain blocked', () => {
  const allowed = ['README.md', 'android/README.md', 'public/DNTU_Web_Asset_Kit/README.md', 'worker/migrations/0001_accounts.sql', 'worker/media-migrations/0001_media_blobs.sql', '.env.example', 'src/app.js'];
  const denied = ['docs/ARCHITECTURE.md', '.github/ISSUE_TEMPLATE/bug.md', 'other/README.md', 'readme.md', 'worker/migrations/schema.sql', 'worker/migrations/0001.sql', 'worker/migrations/nested/0001_data.sql', 'worker/migrations/0001_data.SQL', 'worker/other/0001_data.sql', 'private/README.md', 'backups/data.txt', '.env', 'credentials.json', 'data.sqlite', 'test-results/.header-chrome/Default/Cookies', 'test-results/.header-chrome-123/Default/Preferences', '.config/chromium/Default/Cookies'];
  for (const file of allowed) assert.equal(runHook('check-protected-files.sh', process.cwd(), `${file}\n`).status, 0, file);
  for (const file of denied) assert.equal(runHook('check-protected-files.sh', process.cwd(), `${file}\n`).status, 1, file);
});

test('pre-commit checks staged paths and staged secret content', (t) => {
  const dir = repository(t);
  put(dir, 'worker/migrations/0001_test.sql');
  git(dir, 'add', '.');
  assert.equal(runHook('pre-commit', dir).status, 0);
  put(dir, 'notes.md');
  git(dir, 'add', 'notes.md');
  assert.equal(runHook('pre-commit', dir).status, 1);
  git(dir, 'reset', '-q');
  put(dir, 'file with spaces.js', ['-----BEGIN', ' PRIVATE KEY-----\n'].join(''));
  git(dir, 'add', 'file with spaces.js');
  put(dir, 'file with spaces.js', 'clean working copy\n');
  assert.equal(runHook('pre-commit', dir).status, 1);
});

test('pre-push checks new and existing branches and protects main', (t) => {
  const dir = repository(t);
  put(dir, 'README.md');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial');
  const base = git(dir, 'rev-parse', 'HEAD');
  const zero = '0'.repeat(40);
  const push = (local, remote, branch = 'feature') => runHook('pre-push', dir, `refs/heads/feature ${local} refs/heads/${branch} ${remote}\n`);
  assert.equal(push(base, zero).status, 0);
  assert.equal(push(base, zero, 'main').status, 1);
  put(dir, 'private/data.txt');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'protected');
  const next = git(dir, 'rev-parse', 'HEAD');
  assert.equal(push(next, base).status, 1);
  assert.equal(push(next, zero).status, 1);
});
