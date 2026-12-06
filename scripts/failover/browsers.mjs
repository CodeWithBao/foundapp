import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function browserTests(actors, { compose, settle, check, privateDir }) {
 const browsers = [['Chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe', 9591], ['Edge', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 9592]];
 const evidence = [];
 for (const [name, executable, port] of browsers) {
  if (!existsSync(executable)) { evidence.push({ name, unavailable: true }); continue; }
  const child = spawn(executable, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(privateDir, 'browser-' + name)}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
   let pages;
   for (let i = 0; i < 60; i++) { try { pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json()); if (pages.some(p => p.type === 'page')) break; } catch {} await sleep(250); }
   ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
   await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
   let id = 0; const pending = new Map();
   ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
   async function cdp(method, params = {}) { const n = ++id; return new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(n); reject(new Error('CDP timeout')); }, 15000); pending.set(n, m => { clearTimeout(timer); resolve(m); }); ws.send(JSON.stringify({ id: n, method, params })); }); }
   async function evaluate(expression) { const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error('browser evaluation failed'); return r.result?.result?.value; }
   await cdp('Page.navigate', { url: 'http://127.0.0.1:5173' }); await sleep(2000);
   check(`${name} actual frontend rendered local5173`, await evaluate(`!!document.querySelector('#root')?.children.length`));
   async function identity(role) {
    const actor = actors[role];
    const result = await evaluate(`(async()=>{localStorage.setItem('token',${JSON.stringify(actor.token)});localStorage.setItem('unifind_current_user',JSON.stringify(${JSON.stringify(actor.user)})); const r=await fetch('/api/v1/auth/me',{headers:{Authorization:'Bearer '+localStorage.getItem('token')}}); const d=await r.json();return {status:r.status,role:d.data?.role,id:d.data?.id,backend:r.headers.get('X-Backend'),tokenUnchanged:localStorage.getItem('token')===${JSON.stringify(actor.token)}}})()`);
    check(`${name} ${role} session identity ${result?.backend}`, result?.status === 200 && result.role.toLowerCase() === role && result.id === actor.user.id && result.tokenUnchanged);
    evidence.push({ browser: name, engine: 'Chromium', role, ...result });
   }
   for (const role of ['user', 'staff', 'admin']) await identity(role);
   compose(['stop', 'primary']); await settle('secondary');
   for (const role of ['admin', 'staff', 'user']) await identity(role);
   compose(['start', 'primary']); await settle('primary'); await identity('user');
   await evaluate(`localStorage.removeItem('token');localStorage.removeItem('unifind_current_user')`);
   const status = await evaluate(`fetch('/api/v1/auth/me').then(r=>r.status)`); check(`${name} logout401`, status === 401);
   await cdp('Browser.close');
  } finally { ws?.close(); child.kill(); compose(['start', 'primary']); }
 }
 check('two installed browser products tested (both Chromium, no Safari claim)', evidence.some(e => e.browser === 'Chrome') && evidence.some(e => e.browser === 'Edge'));
 writeFileSync(path.join(privateDir, 'browser-evidence.json'), JSON.stringify(evidence, null, 2));
 // Evidence includes identity IDs but never tokens. Safe to publish.
 writeFileSync('test-results/backend-failover/browsers.json', JSON.stringify(evidence, null, 2));
}
