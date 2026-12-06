import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compose, privateDir, root } from './lab.mjs';
import { startServers, faults } from './server.mjs';
import { browserTests } from './browsers.mjs';
const results = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function check(name, ok) { results.push({ name, passed: !!ok }); assert.ok(ok, name); }
const base = 'http://127.0.0.1:5173/api/v1';
const secret = readFileSync(path.join(privateDir, 'proxy_secret'), 'utf8');
async function api(route, { token, method = 'GET', body, status = 200, origin = base } = {}) {
 const r = await fetch(origin + route, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin !== base ? { 'X-Origin-Secret': secret } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}) });
 const data = await r.json(); check(`${method} ${route.split('?')[0]} status ${status} actual ${r.status}`, r.status === status); return { data: data.data, payload: data, backend: r.headers.get('X-Backend') };
}
async function settle(label) {
 for (let i = 0; i < 20; i++) { const r = await fetch(base + '/categories'); if (r.status === 200 && r.headers.get('X-Backend') === label) return; await sleep(500); }
 throw new Error('Routing did not settle ' + label);
}
const close = await startServers();
try {
 await settle('primary');
 const actors = {}; const suffix = randomBytes(5).toString('hex'); const password = randomBytes(20).toString('hex');
 for (const role of ['user', 'staff', 'admin']) {
  const email = `failover-${role}-${suffix}@example.test`;
  await api('/auth/register', { method: 'POST', body: { name: `Lab ${role}`, email, password }, status: 201 });
  if (role !== 'user') compose(['exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'failover_lab', '-d', 'failover_lab', '-c', `UPDATE users SET role='${role.toUpperCase()}' WHERE email='${email}';`], true);
  actors[role] = (await api('/auth/login', { method: 'POST', body: { email, password } })).data;
  check(`actual ${role} login role`, actors[role].user.role.toLowerCase() === role);
  for (const origin of ['http://127.0.0.1:5191/api/v1', 'http://127.0.0.1:5192/api/v1']) await api('/auth/me', { token: actors[role].token, origin });
 }
 await api('/admin/stats', { status: 401 });
 for (const role of ['user', 'staff']) await api('/admin/stats', { token: actors[role].token, status: 403 });
 await api('/admin/stats', { token: actors.admin.token });
 const missing = await fetch(base + '/does-not-exist');
 check('404 stays origin response without failover', missing.status === 404 && missing.headers.get('X-Backend') === 'primary');
 for (const port of [5191, 5192]) {
   const denied = await fetch(`http://127.0.0.1:${port}/api/v1/categories`, { headers: { 'X-Origin-Secret': 'invalid-lab-only' } });
   check(`direct origin rejects invalid secret ${port}`, denied.status === 403);
 }
 const categories = (await api('/categories')).data; const locations = (await api('/locations')).data;
 const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
 const form = new FormData(); form.append('image', new Blob([png], { type: 'image/png' }), 'lab.png');
 const upload = (await api('/uploads', { method: 'POST', token: actors.user.token, body: form, status: 201 })).data;
 const itemBody = { title: `Lab ${suffix}`, type: 'LOST', category_id: categories[0].id, location_id: locations[0].id, description: 'Failover isolated fixture', images: [upload.url] };
 const item = (await api('/items', { method: 'POST', token: actors.user.token, body: itemBody, status: 201 })).data;
 await api(`/items/${item.id}`, { token: actors.user.token });
 const chat = (await api('/chats', { method: 'POST', token: actors.staff.token, body: { item_id: item.id, recipient_id: actors.user.user.id } })).data;
 await api(`/chats/${chat.id}/messages`, { method: 'POST', token: actors.staff.token, body: { text: `chat-${suffix}` }, status: 201 });
 compose(['stop', 'primary']); await settle('secondary');
 check('LAB primary stopped, secondary serves JWT continuity', (await api('/auth/me', { token: actors.user.token })).backend === 'secondary');
 const secondaryItem = await api('/items', { method: 'POST', token: actors.user.token, body: { ...itemBody, title: `Preflight ${suffix}` }, status: 201 });
 check('mutation preflight selected secondary once', secondaryItem.backend === 'secondary');
 const uploaded = await fetch('http://127.0.0.1:5173' + upload.url, { headers: { Authorization: `Bearer ${actors.user.token}` } });
 check('uploaded bytes across origin checksum', uploaded.ok && createHash('sha256').update(Buffer.from(await uploaded.arrayBuffer())).digest('hex') === createHash('sha256').update(png).digest('hex'));
 const sharedChat = (await api(`/chats/${chat.id}`, { token: actors.user.token })).data;
 check('chat message shared with no duplicate', sharedChat.messages.filter(m => m.text === `chat-${suffix}`).length === 1);
 compose(['start', 'primary']); await settle('primary'); check('primary LAB recovery hysteresis', true);
 for (const [route, body, table, predicate] of [
  ['/items', { ...itemBody, title: `Uncertain ${suffix}` }, 'items', `title='Uncertain ${suffix}'`],
  [`/chats/${chat.id}/messages`, { text: `uncertain-chat-${suffix}` }, 'chat_messages', `text='uncertain-chat-${suffix}'`],
 ]) {
  await settle('primary');
  faults.delayPath = '/api/v1' + route; faults.sends = 0; faults.committed = 0;
  const started = Date.now();
  const r = await api(route, { method: 'POST', token: route === '/items' ? actors.user.token : actors.staff.token, body, status: 504 });
  check('mutation timeout below frontend5s ' + table, Date.now() - started < 5000);
  check('ambiguous committed mutation uncertain no replay ' + table, r.payload.error === 'MUTATION_RESULT_UNCERTAIN' && faults.sends === 1 && faults.committed === 1);
  const count = compose(['exec', '-T', 'db', 'psql', '-U', 'failover_lab', '-d', 'failover_lab', '-tAc', `SELECT count(*) FROM ${table} WHERE ${predicate};`], true);
  check('durable DB count exactly one ' + table, count === '1'); faults.delayPath = null;
 }
 compose(['stop', 'db']); await sleep(1700);
 for (const port of [5191, 5192]) {
  const start = Date.now(); const r = await fetch(`http://127.0.0.1:${port}/api/ready`); check(`DB loss readiness503 bounded ${port}`, r.status === 503 && Date.now() - start < 1200);
 }
 const down = await fetch(base + '/categories'); check('shared DB loss gateway503 no fake fallback', down.status === 503);
 compose(['start', 'db']); await sleep(2500); await settle('primary');
 await browserTests(actors, { compose, settle, check, privateDir });
 check('local integration complete', true);
} catch (e) { results.push({ name: e.message, passed: false }); console.error(e.stack); process.exitCode = 1; }
finally {
 faults.delayPath = null; compose(['start', 'db', 'primary']); close();
 writeFileSync(path.join(root, 'test-results/backend-failover/integration.json'), JSON.stringify({ timestamp: new Date().toISOString(), actualBackends: 'two Docker same-source backends; private NEW PostgreSQL lab; Node Pages gateway emulator', results }, null, 2));
}
