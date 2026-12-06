// Local evidence only. Never reads production credentials or controls staging.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compose, context, root } from './lab.mjs';
import { startServers } from './server.mjs';
const exec = promisify(execFile);
const evidence = { timestamp: new Date().toISOString(), checks: [] };
function check(name, ok) { evidence.checks.push({ name, passed: !!ok }); assert.ok(ok, name); }
async function command(script, env = process.env) {
  try { const r = await exec(process.execPath, [script], { cwd: root, env }); return { exit: 0, output: r.stdout + r.stderr }; }
  catch (e) { return { exit: e.code, output: (e.stdout || '') + (e.stderr || '') }; }
}
const close = await startServers();
try {
  // Prove the already-built lab context still contains the current backend changes.
  for (const file of ['backend/cmd/server/main.go', 'backend/internal/database/database.go', 'backend/pkg/jwt/jwt.go']) {
    const hash = p => createHash('sha256').update(readFileSync(p)).digest('hex');
    check('existing sanitized context matches working source ' + file, hash(path.join(root, file)) === hash(path.join(context, file)));
  }
  const monitorEnv = { ...process.env, FAILOVER_MONITOR_URL: 'http://127.0.0.1:5173/api/ready' };
  const healthy = await command('scripts/failover/monitor.mjs', monitorEnv);
  evidence.monitorHealthy = healthy;
  check('monitor healthy exits0 primary', healthy.exit === 0 && JSON.parse(healthy.output).backend === 'primary');
  compose(['stop', 'db']);
  await new Promise(r => setTimeout(r, 1700));
  const down = await command('scripts/failover/monitor.mjs', monitorEnv);
  evidence.monitorDbDown = down;
  check('monitor shared DB loss exits1 readiness503', down.exit === 1 && JSON.parse(down.output).status === 503);
  // Strip approval so this guard test cannot accidentally proceed to secret reads.
  const guard = await command('scripts/failover/live-guard.mjs', { ...process.env, FAILOVER_RELEASE_APPROVED: 'false' });
  writeFileSync(path.join(root, 'test-results/backend-failover/live-guard-negative.txt'), guard.output);
  check('offline live guard blocks without approval', guard.exit === 1 && guard.output.includes('BLOCKED:'));
} finally {
  compose(['start', 'db', 'primary']);
  close();
  writeFileSync(path.join(root, 'test-results/backend-failover/verification.json'), JSON.stringify(evidence, null, 2));
}
