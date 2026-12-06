import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { compose, health, evidence, root } from './manage.mjs';
const results = [];
function check(name, passed) { results.push({ name, passed }); if (!passed) throw new Error(name); }
try {
  const closed = compose(['--profile', 'tunnel', 'run', '--rm', '--no-deps', 'access-check'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, STAGING_PRIVATE_DIR: (await import('./manage.mjs')).privateDir.replaceAll('\\', '/'), STAGING_RELEASE: (await import('./manage.mjs')).release(), STAGING_ACCESS_VERIFIED: 'false' } });
  check('Direct Compose Access guard fails closed', false);
} catch (e) {
  check('Direct Compose Access guard fails closed', e.message === 'docker failed (exit 1)');
}
try {
  await health();
  compose(['stop', 'db']);
  const data = await fetch('http://127.0.0.1:5180/api/health').then(r => r.json());
  check('Existing backend HTTP200 exposes db unavailable', data.db === 'unavailable');
  let blocked = false;
  try { await health(); } catch { blocked = true; }
  check('Readiness rejects HTTP200 when DB unavailable', blocked);
} catch (e) { console.error(e.message); process.exitCode = 1; }
finally {
  compose(['start', 'db']);
  for (let i = 0; i < 60; i++) { try { await health(); check('Staging DB recovered', true); break; } catch { if (i === 59) process.exitCode = 1; await new Promise(r => setTimeout(r, 1000)); } }
  writeFileSync(path.join(evidence, 'readiness-negative.json'), JSON.stringify({ time: new Date().toISOString(), results }, null, 2));
}
