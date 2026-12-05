import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, openSync, closeSync, existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { root, privateDir, context, evidence, init, release, run, output } from './manage.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const databaseContainer = 'unifind-staging-localgate-db';
const password = randomBytes(32).toString('hex');
const accountPassword = randomBytes(24).toString('hex');
const proxySecret = readFileSync(path.join(privateDir, 'proxy_secret'), 'utf8');
const children = [];
const results = [];
const sockets = [];
let ownsDB = false;
mkdirSync(evidence, { recursive: true });
writeFileSync(path.join(privateDir, 'local-gate.json'), JSON.stringify({ passed: false, commit: release() }));
function check(name, ok) { results.push({ name, passed: !!ok }); if (!ok) throw new Error(name); }
async function vacant(port) {
  await new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(port, '127.0.0.1', () => s.close(resolve)); });
}
function start(cmd, args, env, name, cwd) {
  const fd = openSync(path.join(privateDir, `${name}.log`), 'w');
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', fd, fd], windowsHide: true });
  closeSync(fd); children.push(child); child.once('error', () => {}); return child;
}
async function wait(url, ready, seconds = 90) {
  for (let i = 0; i < seconds * 4; i++) {
    try { const r = await fetch(url); if (r.ok && await ready(r)) return; } catch {}
    await sleep(250);
  }
  throw new Error(`Not ready: ${url}`);
}
let base = 'http://127.0.0.1:5173/api/v1';
async function api(route, { token, method = 'GET', body, status = 200 } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + route, { method, headers, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
  let data; try { data = await r.json(); } catch { data = {}; }
  check(`${method} ${route} => ${status} (actual ${r.status})`, r.status === status);
  return data.data;
}
async function browserSmoke() {
  const chrome = process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : process.env.STAGING_CHROME_PATH;
  if (!chrome || !existsSync(chrome)) throw new Error('Chrome not available for required browser smoke');
  await vacant(9587);
  start(chrome, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--remote-debugging-port=9587', `--user-data-dir=${path.join(evidence, 'browser-profile')}`, 'about:blank'], process.env, 'chrome', root);
  await wait('http://127.0.0.1:9587/json/list', async r => (await r.json()).some(t => t.type === 'page'));
  const pages = await fetch('http://127.0.0.1:9587/json/list').then(r => r.json());
  const ws = new WebSocket(pages.find(t => t.type === 'page').webSocketDebuggerUrl); sockets.push(ws);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  let id = 0; const pending = new Map();
  ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  async function cdp(method, params = {}) { const n = ++id; const promise = new Promise(resolve => pending.set(n, resolve)); ws.send(JSON.stringify({ id: n, method, params })); return Promise.race([promise, sleep(15000).then(() => { throw new Error('CDP timeout'); })]); }
  await cdp('Page.navigate', { url: 'http://127.0.0.1:5173' });
  await sleep(4000);
  const r = await cdp('Runtime.evaluate', { expression: `(async()=>({title:document.title, rendered:document.querySelector('#root')?.children.length > 0, health:await fetch('/api/health').then(r=>r.json()),items:await fetch('/api/v1/items').then(r=>r.status)}))()`, awaitPromise: true, returnByValue: true });
  const v = r.result?.result?.value;
  check('Chrome local5173 rendered app + real API db ok', v?.rendered && v.health?.db === 'ok' && v.items === 200);
  writeFileSync(path.join(evidence, 'browser.json'), JSON.stringify(v, null, 2));
  await cdp('Browser.close');
}
async function main() {
  init();
  for (const p of [5173, 18081, 55439]) await vacant(p);
  const env = { ...process.env, POSTGRES_PASSWORD: password };
  run('docker', ['run', '-d', '--name', databaseContainer, '--label', 'com.unifind.scope=staging-localgate', '--log-driver', 'json-file', '--log-opt', 'max-size=5m', '--log-opt', 'max-file=2', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=unifind_staging_gate', '-e', 'POSTGRES_DB=unifind_staging_gate', '-p', '127.0.0.1:55439:5432', 'postgres:16-alpine'], { env }); ownsDB = true;
  for (let i = 0; i < 60; i++) { try { output('docker', ['exec', databaseContainer, 'pg_isready', '-U', 'unifind_staging_gate', '-d', 'unifind_staging_gate']); break; } catch { if (i === 59) throw new Error('PG not ready'); await sleep(1000); } }
  const goEnv = { ...process.env, GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local', DB_DRIVER: 'sqlite', DATABASE_URL: path.join(privateDir, 'unit-tests-isolated.db'), DB_HOST: '127.0.0.1', DB_PORT: '55439', DB_USER: 'unifind_staging_gate', DB_NAME: 'unifind_staging_gate', DB_PASSWORD: password, SEED_DEMO_DATA: 'false', GIN_MODE: 'release', ALLOW_SQLITE_FALLBACK: 'false', JWT_SECRET: randomBytes(48).toString('hex'), PROXY_SECURITY_ENABLED: 'false', ORIGIN_PROXY_SECRET: '', GOOGLE_CLIENT_ID: '', CHATBOT_API_KEY: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '' };
  const suite = run('go', ['test', '-count=1', './...'], { cwd: path.join(context, 'backend'), env: goEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000 });
  writeFileSync(path.join(evidence, 'go-tests.txt'), suite.stdout); check('Go suite offline uncached isolated', true);
  const executable = path.join(privateDir, process.platform === 'win32' ? 'gate-server.exe' : 'gate-server');
  run('go', ['build', '-o', executable, './cmd/server'], { cwd: path.join(context, 'backend'), env: goEnv, timeout: 180000 });
  start(executable, [], { ...goEnv, PORT: '18081', DB_DRIVER: 'postgres', DATABASE_URL: '', DB_HOST: '127.0.0.1', DB_PORT: '55439', DB_USER: 'unifind_staging_gate', DB_NAME: 'unifind_staging_gate', DB_PASSWORD: password, PROXY_SECURITY_ENABLED: 'true', ORIGIN_PROXY_SECRET: proxySecret }, 'local-backend', privateDir);
  await wait('http://127.0.0.1:18081/health', async r => (await r.json()).db === 'ok');
  writeFileSync(path.join(context, 'staging-local-vite.mjs'), `import react from '@vitejs/plugin-react';\nexport default {root:${JSON.stringify(context)},envDir:${JSON.stringify(privateDir)},plugins:[react()],server:{host:'127.0.0.1',port:5173,strictPort:true,proxy:{'/api':{target:'http://127.0.0.1:18081',headers:{'X-Origin-Secret':${JSON.stringify(proxySecret)}}}}}};`);
  start(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), '--config', path.join(context, 'staging-local-vite.mjs')], { ...process.env, VITE_API_BASE_URL: '/api/v1', VITE_GOOGLE_CLIENT_ID: '' }, 'local-vite', context);
  await wait('http://127.0.0.1:5173/api/health', async r => (await r.json()).db === 'ok');
  const actors = {};
  const suffix = randomBytes(6).toString('hex');
  for (const role of ['user', 'staff', 'admin']) {
    const email = `staging-${role}-${suffix}@example.test`;
    await api('/auth/register', { method: 'POST', body: { name: `Staging ${role}`, email, password: accountPassword }, status: 201 });
    if (role !== 'user') run('docker', ['exec', databaseContainer, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'unifind_staging_gate', '-d', 'unifind_staging_gate', '-c', `UPDATE users SET role='${role.toUpperCase()}' WHERE email='${email}';`], { stdio: 'ignore' });
    actors[role] = await api('/auth/login', { method: 'POST', body: { email, password: accountPassword } });
    check(`${role} login role`, actors[role].user.role.toLowerCase() === role);
    await api('/auth/me', { token: actors[role].token });
  }
  await api('/admin/stats', { status: 401 });
  await api('/admin/stats', { token: actors.user.token, status: 403 });
  await api('/admin/stats', { token: actors.staff.token, status: 403 });
  await api('/admin/stats', { token: actors.admin.token });
  await api('/admin/users', { token: actors.admin.token });
  await api('/admin/audit-logs', { token: actors.admin.token });
  const categories = await api('/categories'); const locations = await api('/locations');
  const cat = await api('/categories', { method: 'POST', token: actors.staff.token, body: { name: `Staging ${suffix}`, slug: `staging-${suffix}`, icon: 'box' }, status: 201 });
  await api(`/categories/${cat.id}`, { method: 'PUT', token: actors.staff.token, body: { name: `Staging edited ${suffix}`, slug: `staging-${suffix}`, icon: 'box' } });
  await api(`/categories/${cat.id}`, { method: 'DELETE', token: actors.admin.token });
  const form = new FormData(); form.append('image', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')], { type: 'image/png' }), 'staging.png');
  const upload = await api('/uploads', { method: 'POST', token: actors.user.token, body: form, status: 201 });
  const item = await api('/items', { method: 'POST', token: actors.user.token, status: 201, body: { title: `Staging ${suffix}`, type: 'LOST', category_id: categories[0].id, location_id: locations[0].id, description: 'Isolated staging fixture', images: [upload.url] } });
  await api(`/items/${item.id}`, { token: actors.user.token });
  await api(`/items?search=${suffix}`, { token: actors.user.token });
  await api(`/items/${item.id}`, { method: 'PUT', token: actors.user.token, body: { title: `Staging updated ${suffix}` } });
  await api(`/saved-items/${item.id}`, { method: 'PUT', token: actors.staff.token });
  await api('/saved-items', { token: actors.staff.token });
  await api(`/saved-items/${item.id}`, { method: 'DELETE', token: actors.staff.token });
  const chat = await api('/chats', { method: 'POST', token: actors.staff.token, body: { item_id: item.id, recipient_id: actors.user.user.id } });
  await api(`/chats/${chat.id}/messages`, { method: 'POST', token: actors.staff.token, body: { text: 'Staging isolated chat' }, status: 201 });
  await api(`/chats/${chat.id}`, { token: actors.user.token });
  await api(`/chats/${chat.id}/read`, { method: 'PUT', token: actors.user.token });
  await api('/notifications', { token: actors.user.token });
  await api('/notifications/read-all', { method: 'PUT', token: actors.user.token });
  const ticket = await api('/tickets', { method: 'POST', token: actors.user.token, body: { topic: 'Staging test', initialMessage: 'Isolated ticket' }, status: 201 });
  await api(`/tickets/${ticket.id}/messages`, { method: 'POST', token: actors.staff.token, body: { text: 'Staging staff reply' } });
  await api(`/tickets/${ticket.id}`, { token: actors.user.token });
  await api(`/tickets/${ticket.id}/status`, { method: 'PUT', token: actors.admin.token, body: { status: 'RESOLVED' } });
  await api(`/items/${item.id}`, { method: 'DELETE', token: actors.user.token });
  await api(`/uploads/${upload.id}`, { method: 'DELETE', token: actors.user.token });
  await browserSmoke();
  writeFileSync(path.join(privateDir, 'local-gate.json'), JSON.stringify({ passed: true, commit: release(), timestamp: Date.now() }));
  console.log('Local5173 gate PASS');
}
try { await main(); }
catch (e) { console.error(e.message); results.push({ name: e.message, passed: false }); process.exitCode = 1; }
finally {
  const viteConfig = path.join(context, 'staging-local-vite.mjs');
  if (existsSync(viteConfig)) unlinkSync(viteConfig);
  for (const ws of sockets) ws.close();
  for (const child of children.reverse()) { if (child.exitCode === null) child.kill(); }
  if (ownsDB) {
    const label = output('docker', ['inspect', '--format', '{{index .Config.Labels "com.unifind.scope"}}', databaseContainer]);
    if (label === 'staging-localgate') run('docker', ['rm', '-f', '-v', databaseContainer], { stdio: 'ignore' });
  }
  writeFileSync(path.join(evidence, 'local-gate.json'), JSON.stringify({ commit: release(), time: new Date().toISOString(), results }, null, 2));
}
