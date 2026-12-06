import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';

const root = new URL('../../', import.meta.url);
const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const source = file => readFile(new URL(file, root), 'utf8');
const memory = new Map();
globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, String(value)), removeItem: key => memory.delete(key) };
globalThis.window = new EventTarget();
globalThis.document = { visibilityState: 'visible' };
const goMode = new URL('src/services/firebaseConfig.js', root).href;
const firebaseSession = new URL('src/services/firebaseSession.js', root).href;
const apiCode = async env => (await source('src/services/apiClient.js'))
  .replaceAll('import.meta.env', `(${JSON.stringify(env)})`)
  .replace("'./firebaseConfig.js'", JSON.stringify(goMode))
  .replace("'./firebaseSession.js'", JSON.stringify(firebaseSession));
const api = await import(moduleUrl(await apiCode({ PROD: true })));

test('actual transport keeps timeout through response body and marks unknown writes uncertain', async () => {
  globalThis.fetch = async (_url, options) => ({ ok: true, json: () => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))) });
  await assert.rejects(api.apiFetch('/test', { method: 'POST', timeout: 10 }), error => error.isTimeout && error.isUncertain);
  globalThis.fetch = async () => { throw new TypeError('Load failed'); };
  await assert.rejects(api.apiFetch('/test', { method: 'PATCH' }), error => error.isNetworkError && error.isUncertain);
});

test('2xx truncated JSON is an uncertain mutation, never success or validation rejection', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('{"data":', {status:200}); };
    await assert.rejects(api.apiFetch('/test', {method}), error => error instanceof SyntaxError && error.isUncertain === true && error.isNetworkError === true && !error.status && error.method === method);
    assert.equal(calls, 1);
  }
});

test('2xx upload truncated or empty JSON rejects as uncertain rather than fabricated success', async () => {
  const previous = globalThis.XMLHttpRequest;
  try {
    for (const body of ['{"data":', '', 'null']) {
      globalThis.XMLHttpRequest = class {
        upload = {};
        status = 200;
        responseText = body;
        open() {}
        setRequestHeader() {}
        send() { queueMicrotask(() => this.onload()); }
      };
      await assert.rejects(api.apiUpload('/upload', {}), error => error.isUncertain === true && error.code === 'MUTATION_RESULT_UNCERTAIN' && error.method === 'POST');
    }
  } finally { globalThis.XMLHttpRequest = previous; }
});

test('503/403 retain token, genuine 401 emits invalid session; no automatic write replay', async () => {
  memory.set('token', 'session');
  let invalid = 0;
  let calls = 0;
  const listener = () => invalid++;
  window.addEventListener('unifind:authentication-invalid', listener);
  for (const status of [503, 403, 401]) {
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: 'unavailable' }), { status }); };
    await assert.rejects(api.apiFetch('/admin/server-status'));
    assert.equal(memory.get('token'), 'session');
    assert.equal(invalid, status === 401 ? 1 : 0);
  }
  assert.equal(calls, 3);
  window.removeEventListener('unifind:authentication-invalid', listener);
});

test('mock fallback requires explicit development opt-in, never production', async () => {
  for (const env of [{ PROD: true, VITE_ENABLE_MOCKS: 'true' }, { PROD: false }, { PROD: false, VITE_ENABLE_MOCKS: 'true' }]) {
    const { withFallback } = await import(moduleUrl(await apiCode(env)));
    let fallback = false;
    const run = () => withFallback(async () => { throw Object.assign(new Error('offline'), { isNetworkError: true }); }, () => { fallback = true; return 'mock'; });
    if (!env.PROD && env.VITE_ENABLE_MOCKS === 'true') assert.equal(await run(), 'mock');
    else await assert.rejects(run());
    assert.equal(fallback, !env.PROD && env.VITE_ENABLE_MOCKS === 'true');
  }
});

test('monitor consumes same-origin GET and typed DTO, does not invent sleeping/health or leak extras', async () => {
  const dependency = moduleUrl(`export default { get: async (path) => { if(path !== '/admin/server-status') throw Error(path); return globalThis.monitorDTO; } };`);
  const code = (await source('src/services/serverStatusService.js')).replace("'./apiClient'", JSON.stringify(dependency));
  const { default: service, parseServerStatus } = await import(moduleUrl(code));
  globalThis.monitorDTO = { environment: 'staging', observed_at: new Date().toISOString(), selected: 'secondary', primary: { state: 'Sleeping' }, secondary: { state: 'Starting', tunnel: 'Connected', registered: true, latency_ms: 12 }, database: { state: 'Connected', same_source: true }, control: { state: 'Online' }, origin: 'https://private.example', token: 'secret' };
  const result = await service.getStatus();
  assert.equal(result.primary.state, 'Unknown');
  assert.equal(result.primary.db, 'Unknown');
  assert.equal(result.secondary.state, 'Starting');
  assert.equal(result.secondary.latency_ms, 12);
  assert.equal(result.database.same_source, true);
  assert.equal(result.origin, undefined);
  assert.equal(result.token, undefined);
  assert.throws(() => parseServerStatus({}), /không hợp lệ/);
  const observed_at = new Date().toISOString();
  assert.deepEqual(parseServerStatus({ topology: 'worker-d1', observed_at, database: 'Connected', latency_ms: 0,
    binding: 'internal-binding' }), { topology: 'worker-d1', observed_at, database: { state: 'Connected' }, latency_ms: 0 });
  assert.throws(() => parseServerStatus({ topology: 'worker-d1', observed_at, database: 'Error' }), /không hợp lệ/);
});

// Execute the real provider function/effect with a minimal hook host; only React
// scheduling and the service boundary are substituted, not provider behavior.
async function authHost() {
  const hooksUrl = moduleUrl(`
    export const state = []; export const effects = []; let index = 0;
    export function begin() { index = 0; }
    export const createContext = () => ({ Provider: 'provider' });
    export const useContext = () => null;
    export function useState(initial) { const i=index++; if(!(i in state)) state[i]=initial; return [state[i], v => { state[i]=typeof v==='function'?v(state[i]):v; }]; }
    export function useRef(value) { const i=index++; return state[i] ||= { current: value }; }
    export const useCallback = fn => fn;
    export const useEffect = fn => effects.push(fn);
    export const useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();
  `);
  const hooks = await import(hooksUrl + '#'+Math.random());
  // Keep the imported host and provider on the exact same module identity.
  const id = moduleUrl(`export const host = globalThis.__authHost; export const {createContext,useContext,useState,useRef,useCallback,useEffect,useSyncExternalStore} = host;`)+ '#'+Math.random();
  globalThis.__authHost = hooks;
  const serviceUrl = moduleUrl(`export default { restoreSession: () => globalThis.authRestore(), logout: () => { globalThis.authLogouts++; }, login: async () => ({id:2,role:'USER'}), googleLogin: async () => ({}), register: async () => ({}), updateProfile: async () => ({}) };`);
  let code = (await transformWithOxc(await source('src/context/AuthContext.jsx'), 'AuthContext.jsx', { jsx: { runtime: 'automatic' } })).code;
  code = code.replace(/from (["'])([^"']+)\1/g, (_match, _quote, name) => `from ${JSON.stringify(name === 'react' ? id : name === 'react/jsx-runtime' ? import.meta.resolve(name) : name.includes('authService') ? serviceUrl : name.includes('firebaseConfig') ? goMode : moduleUrl("export const ROLES = { ADMIN:'ADMIN', STAFF:'STAFF', USER:'USER' };"))}`);
  const { AuthProvider } = await import(moduleUrl(code));
  const provider = AuthProvider({ children: null });
  const render = () => { hooks.begin(); return provider.type(provider.props).props.value; };
  render();
  const cleanup = hooks.effects[0]();
  return { render, cleanup };
}
test('real session restore never falls back to cached admin and rejects revoked account; logout supersedes pending restore', async () => {
  const storageUrl = moduleUrl(`export default { get: key => JSON.parse(localStorage.getItem(key) || 'null'), set: (key,value) => localStorage.setItem(key,JSON.stringify(value)), remove: key => localStorage.removeItem(key) };`);
  const apiUrl = moduleUrl(`export const getAuthToken = () => localStorage.getItem('token'); export const withFallback = fn => fn(); export default { get: () => globalThis.restoreRequest() };`);
  let code = await source('src/services/authService.js');
  code = code.replace("'../constants'", JSON.stringify(moduleUrl("export const STORAGE_KEYS = { CURRENT_USER: 'unifind_current_user' };")))
    .replace("'./storageService'", JSON.stringify(storageUrl)).replace("'./apiClient'", JSON.stringify(apiUrl))
    .replace("'./firebaseConfig'", JSON.stringify(goMode))
    .replace("'./firebaseSession'", JSON.stringify(firebaseSession))
    .replace("'./firebaseAuthService'", JSON.stringify(new URL('src/services/firebaseAuthService.js', root).href));
  const { default: service } = await import(moduleUrl(code));
  memory.set('token', 'session');
  memory.set('unifind_current_user', JSON.stringify({id:1,role:'ADMIN'}));
  globalThis.restoreRequest = async () => { throw Object.assign(new Error('unavailable'), {status:503}); };
  await assert.rejects(service.restoreSession(), {status:503});
  assert.equal(memory.get('token'), 'session');
  globalThis.restoreRequest = async () => ({id:1,role:'INVALID'});
  await assert.rejects(service.restoreSession(), {status:401});
  let finish;
  globalThis.restoreRequest = () => new Promise(resolve => { finish=resolve; });
  const pending = service.restoreSession();
  service.logout();
  finish({id:1,role:'ADMIN'});
  assert.equal(await pending, null);
  assert.equal(memory.has('token'), false);
  assert.equal(memory.has('unifind_current_user'), false);
});

test('real guards render retry verification unavailable before considering cached privileges or redirecting', async () => {
  const stub = moduleUrl(`export const useAuth = () => ({user:{id:1,role:'ADMIN'},loading:false,verificationError:'Unavailable',retryVerification:()=>{}}); export const useLocation=()=>({pathname:'/admin/server-status'}); export function Navigate(){}`);
  let code = (await transformWithOxc(await source('src/routes/guards.jsx'), 'guards.jsx', { jsx:{runtime:'automatic'} })).code;
  code = code.replace(/from (["'])([^"']+)\1/g, (_m,_q,name) => `from ${JSON.stringify(name === 'react/jsx-runtime' ? import.meta.resolve(name) : name === './permissions' ? new URL('src/routes/permissions.js',root).href : name === './portalPaths' ? new URL('src/routes/portalPaths.js',root).href : stub)}`);
  const {ProtectedRoute,RoleRoute} = await import(moduleUrl(code));
  for (const guard of [ProtectedRoute,RoleRoute]) {
    const result=guard({children:'private',roles:['ADMIN']});
    assert.equal(result.type.name,'VerificationUnavailable');
    assert.equal(result.props.message,'Unavailable');
    assert.equal(typeof result.props.retry,'function');
  }
});

test('actual realtime hook keeps counts on outage, backs off, and hides previous account before sync', async () => {
  const hooksUrl = moduleUrl(`
    export const state=[]; export const effects=[]; let index=0;
    export function begin(){index=0;}
    export const createContext=()=>({Provider:'provider'});
    export const useContext=()=>null;
    export function useState(initial){const i=index++;if(!(i in state))state[i]=initial;return[state[i],v=>{state[i]=typeof v==='function'?v(state[i]):v;}];}
    export function useRef(value){const i=index++;return state[i] ||= {current:value};}
    export const useCallback=fn=>fn;
    export const useEffect=()=>{};
    export const useLayoutEffect=fn=>effects.push(fn);
    export const useSyncExternalStore=(_subscribe,read)=>read();
    export function useMemo(make,dependencies){const i=index++;const cached=state[i];if(cached && dependencies.every((value,j)=>Object.is(value,cached.dependencies[j]))) return cached.value; const value=make();state[i]={value,dependencies};return value;}
  `) + '#realtime';
  const hooks = await import(hooksUrl);
  const sessionUrl = new URL('src/context/realtimeSession.js', root).href;
  const modules = {
    react: hooksUrl,
    'react/jsx-runtime': import.meta.resolve('react/jsx-runtime'),
    './AuthContext': moduleUrl('export const useAuth = () => ({user:globalThis.realtimeUser});'),
    '../services/authService': moduleUrl('export default {getCurrentUser: () => globalThis.realtimeUser};'),
    '../services/apiClient': moduleUrl('export const getAuthSessionKey = () => globalThis.realtimeUser?.id;'),
    '../services/chatService': moduleUrl('export default {getConversationsForUser: () => globalThis.realtimeChat()};'),
    '../services/notificationService': moduleUrl('export default {getByUser: () => globalThis.realtimeNotifications()};'),
    './realtimeSession': moduleUrl(`export { EMPTY_SNAPSHOT } from '${sessionUrl}';
      import {createRealtimeSession as create} from '${sessionUrl}';
      export const createRealtimeSession = options => create({...options, clock:globalThis.realtimeClock});`),
  };
  let code=(await transformWithOxc(await source('src/context/RealtimeContext.jsx'),'RealtimeContext.jsx',{jsx:{runtime:'automatic'}})).code;
  code=code.replace(/from (["'])([^"']+)\1/g,(_m,_q,name)=>{
    assert.ok(modules[name], name);
    return `from ${JSON.stringify(modules[name])}`;
  });
  const {RealtimeProvider}=await import(moduleUrl(code));
  const render=()=>{hooks.begin();return RealtimeProvider({children:null}).props.value;};
  const savedWindow=globalThis.window, savedDocument=globalThis.document, savedChannel=globalThis.BroadcastChannel;
  const timers=[];
  globalThis.window=new EventTarget();
  window.setTimeout=(fn,delay)=>{timers.push({fn,delay});return timers.length;};
  window.clearTimeout=()=>{};
  globalThis.realtimeClock={
    now: Date.now,
    setTimer: (fn, delay) => window.setTimeout(fn, delay),
    clearTimer: timer => window.clearTimeout(timer),
  };
  globalThis.document=new EventTarget(); document.visibilityState='visible';
  globalThis.BroadcastChannel=undefined;
  globalThis.realtimeUser={id:1};
  globalThis.realtimeChat=async()=>[{id:4,unreadCount:7}];
  globalThis.realtimeNotifications=async()=>[{read:false},{read:true}];
  let cleanup;
  try {
    render(); cleanup=hooks.effects[0]();
    // The scheduler deliberately coalesces the first read; execute that timer
    // before asserting the initial badge snapshot.
    const initialTimers = timers.splice(0);
    await Promise.all(initialTimers.map(timer => timer.fn())); await settle();
    let value=render(); assert.equal(value.unreadMessagesCount,7); assert.equal(value.unreadNotificationsCount,1);
    globalThis.realtimeChat=async()=>{throw Error('offline');};
    globalThis.realtimeNotifications=async()=>{throw Error('offline');};
    const retryTimers = timers.splice(0);
    await Promise.all(retryTimers.map(timer => timer.fn())); await settle();
    value=render(); assert.equal(value.unreadMessagesCount,7); assert.equal(value.unreadNotificationsCount,1);
    assert.ok(timers.some(({ delay }) => delay >= 16000), 'retry timers must back off beyond the base inbox interval');
    globalThis.realtimeUser={id:2};
    value=render(); assert.equal(value.unreadMessagesCount,0); assert.deepEqual(value.conversations,[]);
  } finally {cleanup?.(); globalThis.window=savedWindow;globalThis.document=savedDocument;globalThis.BroadcastChannel=savedChannel;}
});

const settle = () => new Promise(resolve => setImmediate(resolve));
test('actual AuthProvider preserves unavailable session, blocks cached role, retries and guards logout races', async () => {
  globalThis.authLogouts = 0;
  globalThis.authRestore = async () => { throw Object.assign(new Error('outage'), { status:503 }); };
  const host = await authHost();
  await settle();
  let state = host.render();
  assert.equal(state.user, null);
  assert.equal(state.loading, false);
  assert.ok(state.verificationError);
  assert.equal(globalThis.authLogouts, 0);
  globalThis.authRestore = async () => ({id:1,role:'ADMIN'});
  await state.retryVerification();
  state = host.render();
  assert.equal(state.user.role, 'ADMIN');
  assert.equal(state.verificationError, null);
  let finish;
  globalThis.authRestore = () => new Promise(resolve => { finish=resolve; });
  const pending = state.retryVerification();
  state.logout();
  finish({id:1,role:'ADMIN'});
  await pending;
  assert.equal(host.render().user, null);
  host.cleanup();
});
