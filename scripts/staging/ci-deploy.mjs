import { spawnSync } from 'node:child_process';
import { compose, run, root, privateDir } from './manage.mjs';
import { mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
try {
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REF !== 'refs/heads/staging') throw new Error('CI staging branch only');
  const db = compose(['ps', '-q', 'db'], { stdio: ['ignore', 'pipe', 'pipe'] }).stdout.toString().trim();
  if (db) run(process.execPath, ['scripts/staging/backup.mjs', 'backup']);
  run(process.execPath, ['scripts/staging/manage.mjs', 'build']);
  run(process.execPath, ['scripts/staging/manage.mjs', 'up']);
  // Archive only our sanitized context, never clean/prune shared runner resources.
  const archive = path.join(privateDir, 'contexts'); mkdirSync(archive, { recursive: true });
  renameSync(path.join(root, '.staging-context'), path.join(archive, `context-${Date.now()}`));
} catch (e) { console.error(e.message); process.exitCode = 1; }
