import { SignJWT, jwtVerify } from 'jose';
import { firebaseVerifier } from '../../worker/src/security/firebase.ts';

const project = 'unifind-dev';
const signInURL = '/preview-access';
const signOutURL = `${signInURL}/logout`;
const cookieName = '__Host-unifind-preview';
const issuer = 'unifind-preview-gate';
const ttl = 3600;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const demoEmails = new Set(['user@dntu.edu.vn', 'staff@dntu.edu.vn', 'admin@dntu.edu.vn']);
const encoder = new TextEncoder();

// Pages branch aliases and immutable deployments are subdomains, never the production hostname.
export const isPreviewHost = hostname => hostname.endsWith('.unifind-dntu.pages.dev');

function config(env) {
  if (env.PREVIEW_GATE_FIREBASE_PROJECT !== project ||
      !/^[A-Za-z0-9_-]{30,120}$/.test(env.PREVIEW_GATE_FIREBASE_API_KEY ?? '') ||
      !/^[A-Za-z0-9_-]{43,120}$/.test(env.PREVIEW_GATE_SESSION_KEY ?? '')) return null;
  const emails = String(env.PREVIEW_GATE_EMAILS ?? '').toLowerCase().split(',').map(email => email.trim());
  if (emails.length > 100 || emails.some(email => email.length > 100 || !emailPattern.test(email) || demoEmails.has(email))) return null;
  return { emails: new Set(emails), apiKey: env.PREVIEW_GATE_FIREBASE_API_KEY, key: encoder.encode(env.PREVIEW_GATE_SESSION_KEY) };
}

function headers(extra) {
  return {
    'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra,
  };
}

export function privatePreviewResponse(response) {
  const scoped = new Headers(response.headers);
  for (const [name, value] of Object.entries(headers())) scoped.set(name, value);
  scoped.delete('CDN-Cache-Control');
  scoped.delete('Cloudflare-CDN-Cache-Control');
  scoped.delete('Surrogate-Control');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: scoped });
}

function screen({ member = false, error = '', status = 200, head = false } = {}) {
  const body = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Truy cập Preview · UniFind DNTU</title><style>
*{box-sizing:border-box}body{margin:0;background:#faf8f2;color:#1c2530;font:1rem system-ui,sans-serif;min-height:100vh;display:grid;place-items:center;padding:1.25rem}main{width:min(100%,26rem);background:#fff;border:1px solid #eee8db;border-radius:1rem;padding:clamp(1.25rem,5vw,2rem)}h1{margin:.4rem 0;font:700 1.7rem Georgia,serif}p{line-height:1.5}label,input,button{display:block;width:100%;font:inherit}label{margin:.9rem 0 .25rem;font-weight:600}input{padding:.7rem;border:1px solid #89919d;border-radius:.5rem}button{margin-top:1rem;padding:.75rem;border:0;border-radius:.5rem;background:#a21c2b;color:#fff;font-weight:600;cursor:pointer}a,.brand,[role=alert]{color:#991c2b}.brand{font-weight:700}a:focus-visible,input:focus-visible,button:focus-visible{outline:3px solid #1c2530;outline-offset:3px}
</style></head><body><main><span class="brand">UNIFIND DNTU</span><h1>Truy cập Preview</h1>${member ? `<p>Bạn đang có quyền truy cập.</p><a href="/login">Mở UniFind</a><form method="post" action="${signOutURL}"><button>Đăng xuất khỏi Preview</button></form>` : `<p>Dùng email và mật khẩu riêng được cấp cho bạn. Tài khoản demo đăng nhập bên trong UniFind.</p>${error ? `<p role="alert">${error}</p>` : ''}<form method="post" action="${signInURL}"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" maxlength="100" required><label for="password">Mật khẩu</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required><button>Vào Preview</button></form>`}</main></body></html>`;
  return new Response(head ? null : body, { status, headers: headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
  }) });
}

function redirect(path, cookie) {
  return new Response(null, { status: 303, headers: headers({ Location: path, ...(cookie ? { 'Set-Cookie': cookie } : {}) }) });
}

function cookie(value, maxAge) {
  return `${cookieName}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;
}

function unavailable() {
  return Response.json({ success: false, error: 'PREVIEW_GATE_UNAVAILABLE' }, { status: 503, headers: headers() });
}

function denied() {
  return Response.json({ success: false, error: 'PREVIEW_SIGN_IN_REQUIRED' }, { status: 401, headers: headers() });
}

async function memberSession(request, origin, cfg) {
  const tokens = (request.headers.get('cookie') ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${cookieName}=`));
  if (tokens.length !== 1 || tokens[0].length > 2048) return false;
  try {
    const { payload } = await jwtVerify(tokens[0].slice(cookieName.length + 1), cfg.key, {
      algorithms: ['HS256'], issuer, audience: origin,
      requiredClaims: ['sub', 'email', 'iat', 'exp'], maxTokenAge: ttl,
    });
    return cfg.emails.has(payload.email);
  } catch {
    return false;
  }
}

async function form(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/x-www-form-urlencoded' || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0, text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 4096) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const fields = new URLSearchParams(text + decoder.decode());
    if (fields.getAll('email').length !== 1 || fields.getAll('password').length !== 1) return null;
    const email = fields.get('email').trim().toLowerCase(), password = fields.get('password');
    return email.length <= 100 && emailPattern.test(email) && password.length > 0 && password.length <= 256 ? { email, password } : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function createPreviewPasswordGate({ fetcher = fetch, verifyIdentity = firebaseVerifier() } = {}) {
  return async (request, env) => {
    const url = new URL(request.url);
    if (!isPreviewHost(url.hostname)) return undefined;
    const cfg = config(env);
    if (!cfg || url.protocol !== 'https:') return unavailable();
    const { pathname, origin } = url;
    const { method } = request;
    const read = method === 'GET' || method === 'HEAD';
    if (pathname === signInURL && read) return screen({ member: await memberSession(request, origin, cfg), head: method === 'HEAD' });
    if (pathname === signInURL || pathname === signOutURL) {
      if (method !== 'POST') return new Response(null, { status: 405, headers: headers({ Allow: pathname === signInURL ? 'GET, HEAD, POST' : 'POST' }) });
      if (request.headers.get('origin') !== origin) return new Response(null, { status: 403, headers: headers() });
      if (pathname === signOutURL) return redirect(signInURL, cookie('', 0));
      const rejected = () => screen({ status: 401, error: 'Thông tin đăng nhập chưa đúng hoặc tài khoản chưa được cấp quyền Preview.' });
      const credentials = await form(request);
      if (!credentials || !cfg.emails.has(credentials.email)) return rejected();
      try {
        const endpoint = new URL('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword');
        endpoint.searchParams.set('key', cfg.apiKey);
        const reply = await fetcher(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ ...credentials, returnSecureToken: true }),
        });
        if (reply.status === 400 || reply.status === 401) return rejected();
        if (!reply.ok) return unavailable();
        const { idToken } = await reply.json();
        if (typeof idToken !== 'string' || idToken.length > 8192) return rejected();
        const identity = await verifyIdentity(new Request(origin, { headers: { Authorization: `Bearer ${idToken}` } }), project);
        const now = Math.floor(Date.now() / 1000);
        if (!identity.emailVerified || identity.email !== credentials.email || identity.provider !== 'password' ||
            identity.authenticatedAt < now - 120 || identity.authenticatedAt > now) return rejected();
        const token = await new SignJWT({ email: identity.email }).setProtectedHeader({ alg: 'HS256' })
          .setIssuer(issuer).setAudience(origin).setSubject(identity.uid).setIssuedAt(now).setExpirationTime(now + ttl).sign(cfg.key);
        return redirect('/login', cookie(token, ttl));
      } catch (error) {
        return error?.status === 401 ? rejected() : unavailable();
      }
    }
    if (await memberSession(request, origin, cfg)) return undefined;
    return (pathname === '/api' || pathname.startsWith('/api/') || !read) ? denied() : redirect(signInURL);
  };
}

export const previewPasswordGate = createPreviewPasswordGate();
