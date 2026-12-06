import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { SignJWT } from 'jose';
import { gateDatabase } from '../tests/preview-gate-fixture.mjs';
import { onRequest } from '../../functions/_middleware.js';
import { applyRouteMetadata } from '../../src/seo/client.js';
import { classifyRoute, createSitemap, getRouteMetadata, HOME_DESCRIPTION, HOME_TITLE, INDEX_ROBOTS, NOINDEX_PAGES, NOINDEX_ROBOTS, PUBLIC_PAGES, SITE_ORIGIN } from '../../src/seo/metadata.js';
import { renderSeoHtml } from '../../src/seo/html.js';
import { PROJECT_ROOT, validateHtml, validateSource } from './validate.mjs';
import { seoPlugin } from './vite-plugin.mjs';

const template = await readFile(resolve(PROJECT_ROOT, 'index.html'), 'utf8');

for (const path of Object.keys(PUBLIC_PAGES)) {
  test(`only explicit public page is indexable: ${path}`, () => {
    const metadata = getRouteMetadata(`${SITE_ORIGIN}${path}?utm_source=test#section`);
    assert.equal(metadata.robots, INDEX_ROBOTS);
    assert.equal(metadata.canonical, `${SITE_ORIGIN}${path}`);
    validateHtml(renderSeoHtml(template, `${SITE_ORIGIN}${path}?utm_source=test#section`), `${SITE_ORIGIN}${path}`);
  });
}

test('required exact homepage copy, schema is truthful WebSite only', () => {
  const home = getRouteMetadata(SITE_ORIGIN);
  assert.equal(home.title, HOME_TITLE);
  assert.equal(home.description, HOME_DESCRIPTION);
  assert.equal(home.structuredData['@type'], 'WebSite');
  assert.equal(home.structuredData.url, `${SITE_ORIGIN}/`);
  assert.equal(home.structuredData.inLanguage, 'vi');
  for (const key of ['publisher', 'parentOrganization', 'sameAs', 'potentialAction', 'aggregateRating']) assert.equal(home.structuredData[key], undefined);
});

test('private/app routes and exact dynamic route shapes are noindex, never homepage canonicals', () => {
  for (const path of [...Object.keys(NOINDEX_PAGES), '/items/123', '/items/P001', '/staff/claims/CL001']) {
    const metadata = getRouteMetadata(`${SITE_ORIGIN}${path}?token=DO_NOT_LEAK#DO_NOT_LEAK`);
    assert.equal(metadata.known, true, path);
    assert.equal(metadata.indexable, false, path);
    assert.equal(metadata.robots, NOINDEX_ROBOTS, path);
    assert.equal(metadata.canonical, `${SITE_ORIGIN}${path}`, path);
    const html = renderSeoHtml(template, `${SITE_ORIGIN}${path}?token=DO_NOT_LEAK#DO_NOT_LEAK`);
    assert.ok(!html.includes('DO_NOT_LEAK'));
    validateHtml(html, `${SITE_ORIGIN}${path}`);
  }
});

test('unknown, nested, encoded-slash and portal typo paths are not known routes', () => {
  for (const path of ['/not-a-page', '/items', '/items/1/extra', '/staff/typo', '/admin/claims', '/admin/items', '/admin/handovers', '/admin/tickets', '/admin/claims/1', '/admin/claims/1/extra', '/guide/other', '/items/a%2Fb', '/apiary']) {
    const metadata = getRouteMetadata(`${SITE_ORIGIN}${path}`);
    assert.equal(metadata.known, false, path);
    assert.equal(metadata.robots, NOINDEX_ROBOTS);
    assert.equal(metadata.canonical, null);
  }
  assert.equal(classifyRoute('/guide/').path, '/guide');
});

test('all non-production origins fail closed to noindex', () => {
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'https://branch.unifind-dntu.pages.dev', 'https://unifind-dntu.pages.dev.example.org', 'https://preview.example.org', 'http://unifind-dntu.pages.dev']) {
    for (const path of Object.keys(PUBLIC_PAGES)) {
      const metadata = getRouteMetadata(`${origin}${path}`);
      assert.equal(metadata.robots, NOINDEX_ROBOTS, origin);
      assert.equal(metadata.structuredData, null);
      validateHtml(renderSeoHtml(template, `${origin}${path}`), `${origin}${path}`);
    }
  }
});

test('XML sitemap is exactly the HTTPS allowlist, no fictitious lastmod', () => {
  const xml = createSitemap();
  const locations = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(locations, [`${SITE_ORIGIN}/`, `${SITE_ORIGIN}/guide`, `${SITE_ORIGIN}/campus`]);
  assert.doesNotMatch(xml, /lastmod|search|items|login|admin|staff/);
});

test('actual source, robots, image dimensions and static policies validate', async () => { await validateSource(); });

function edge(path, { method = 'GET', origin = SITE_ORIGIN, fallback = true, shell = template, headers, bindings } = {}) {
  const calls = [];
  const nextResponse = new Response('gateway untouched', { status: 202, headers: { 'X-Gateway-Test': 'original' } });
  let nextCalls = 0;
  const context = {
    request: new Request(`${origin}${path}`, { method, headers }),
    env: { ...bindings, ASSETS: { async fetch(request) {
      const pathname = new URL(request.url).pathname;
      calls.push(pathname);
      if (pathname === '/') return new Response(shell, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'ETag': 'stale-home-etag', 'Content-Length': '123', 'Content-Encoding': 'gzip' } });
      if (pathname === '/assets/app.js') return new Response('export {}', { headers: { 'Content-Type': 'application/javascript' } });
      if (pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /', { headers: { 'Content-Type': 'text/plain' } });
      if (pathname === '/sitemap.xml') return new Response(createSitemap(), { headers: { 'Content-Type': 'application/xml' } });
      if (['/campus/map.html', '/campus/map'].includes(pathname)) return new Response('<!doctype html><title>Standalone campus map</title>', { headers: { 'Content-Type': 'text/html' } });
      return fallback ? new Response(template, { headers: { 'Content-Type': 'text/html' } }) : new Response('Not found', { status: 404 });
    } } },
    async next() { nextCalls++; return nextResponse; },
  };
  return { run: () => onRequest(context), calls, nextResponse, get nextCalls() { return nextCalls; } };
}

for (const path of Object.keys(PUBLIC_PAGES)) {
  test(`Cloudflare public route has correct initial HTML: ${path}`, async () => {
    const response = await edge(`${path}?utm_source=test`).run();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Robots-Tag'), null);
    assert.equal(response.headers.get('ETag'), null);
    assert.equal(response.headers.get('Content-Length'), null);
    assert.equal(response.headers.get('Content-Encoding'), null);
    validateHtml(await response.text(), `${SITE_ORIGIN}${path}`);
  });
}

test('Cloudflare known app routes have initial noindex, including reset and dynamic IDs', async () => {
  for (const path of [...Object.keys(NOINDEX_PAGES), '/items/123', '/staff/claims/12']) {
    const request = edge(`${path}?secret=PRIVATE_VALUE`);
    const response = await request.run();
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('X-Robots-Tag'), NOINDEX_ROBOTS, path);
    const html = await response.text();
    assert.ok(!html.includes('PRIVATE_VALUE'));
    validateHtml(html, `${SITE_ORIGIN}${path}`);
    assert.deepEqual(request.calls, ['/'], 'SEO must never fetch API/private data');
  }
});

test('Cloudflare unknown paths are real404 even against stale SPA-fallback assets', async () => {
  for (const path of ['/nonexistent', '/staff/typo', '/admin/claims/2', '/admin/items', '/admin/claims/2/extra', '/unknown.html', '/items/1/extra']) {
    const response = await edge(path).run();
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('X-Robots-Tag'), NOINDEX_ROBOTS);
    validateHtml(await response.text(), `${SITE_ORIGIN}${path}`);
  }
  assert.equal((await edge('/missing.js', { fallback: false }).run()).status, 404);
});

test('Cloudflare API bypass preserves original gateway response and never reads assets', async () => {
  for (const path of ['/api', '/api/health', '/api/auth/login', '/api/items/1', '/api/chat/stream']) {
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const request = edge(path, { method });
      const response = await request.run();
      assert.equal(response, request.nextResponse);
      assert.equal(response.headers.get('X-Robots-Tag'), null);
      assert.equal(request.nextCalls, 1);
      assert.deepEqual(request.calls, []);
    }
  }
});

test('Cloudflare applies the document policy without breaking Firebase popup or the embedded map', async () => {
  const shell = await edge('/login').run();
  const shellPolicy = shell.headers.get('Content-Security-Policy');
  assert.match(shellPolicy, /(?:^|; )object-src 'none'/);
  assert.match(shellPolicy, /script-src[^;]*https:\/\/apis\.google\.com/);
  assert.doesNotMatch(shellPolicy, /script-src[^;]*'unsafe-inline'/);
  assert.match(shellPolicy, /connect-src[^;]*https:\/\/identitytoolkit\.googleapis\.com/);
  assert.equal(shell.headers.get('Cross-Origin-Opener-Policy'), 'same-origin-allow-popups');
  const html = (await readFile(resolve(PROJECT_ROOT, 'public/campus/map.html'), 'utf8')).replace(/\r\n?/g, '\n');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(inline.length, 1);
  const sha = createHash('sha256').update(inline[0][1]).digest('base64');
  const map = await edge('/campus/map.html').run();
  assert.ok(map.headers.get('Content-Security-Policy').includes(`'sha256-${sha}'`));
  assert.equal(map.headers.get('X-Frame-Options'), 'SAMEORIGIN');
});

test('Cloudflare serves real assets and noindexes the standalone campus map', async () => {
  for (const path of ['/campus/map.html?embed=true', '/campus/map']) {
    const response = await edge(path).run();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Robots-Tag'), NOINDEX_ROBOTS);
    assert.match(await response.text(), /Standalone campus map/);
  }
  for (const path of ['/assets/app.js', '/robots.txt', '/sitemap.xml']) assert.equal((await edge(path).run()).status, 200);
});

test('Cloudflare does not serve demo pages absent from the release', async () => {
  for (const path of ['/DNTU_Web_Asset_Kit/examples/picture-srcset-example.html', '/DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit/index.html']) {
    const response = await edge(path, { fallback: false }).run();
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('X-Robots-Tag'), NOINDEX_ROBOTS);
  }
});

test('Cloudflare preview stays private and noindex before and after entry sign-in', async () => {
  const origin = 'https://branch.unifind-dntu.pages.dev';
  const bindings = {
    PREVIEW_GATE_FIREBASE_PROJECT: 'unifind-dev', PREVIEW_GATE_FIREBASE_API_KEY: 'firebase_test_key_XXXXXXXXXXXXXXXXXXXXXX',
    PREVIEW_GATE_SESSION_KEY: 'local_fixture_key_XXXXXXXXXXXXXXXXXXXXXXXXX', PREVIEW_GATE_EMAILS: 'member@example.test', PREVIEW_GATE_DB: gateDatabase(),
  };
  const id = crypto.randomUUID();
  await bindings.PREVIEW_GATE_DB.prepare('INSERT INTO preview_gate_sessions VALUES (?, ?)').bind(id, Math.floor(Date.now() / 1000) + 3600).run();
  const token = await new SignJWT({ email: bindings.PREVIEW_GATE_EMAILS }).setProtectedHeader({ alg: 'HS256' })
    .setIssuer('unifind-preview-gate').setAudience(origin).setSubject('fixture').setJti(id).setIssuedAt().setExpirationTime('1h')
    .sign(new TextEncoder().encode(bindings.PREVIEW_GATE_SESSION_KEY));
  for (const path of ['/', '/guide', '/campus']) {
    const anonymous = edge(path, { origin, bindings });
    const denied = await anonymous.run();
    assert.equal(denied.status, 303);
    assert.equal(denied.headers.get('location'), '/preview-access');
    assert.deepEqual(anonymous.calls, []);
    const response = await edge(path, { origin, bindings, headers: { Cookie: `__Host-unifind-preview=${token}` } }).run();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    validateHtml(await response.text(), `${origin}${path}`);
  }
});

test('Cloudflare HEAD, clean aliases and unavailable shell behave safely', async () => {
  const head = await edge('/guide', { method: 'HEAD' }).run();
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const [path, target] of [['/guide/?x=1', '/guide?x=1'], ['/index.html', '/'], ['/campus/index.html', '/campus']]) {
    const response = await edge(path).run();
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('Location'), target);
  }
  const broken = await edge('/login', { shell: '<title>stale build</title>' }).run();
  assert.equal(broken.status, 503);
  assert.equal(broken.headers.get('X-Robots-Tag'), NOINDEX_ROBOTS);
});

// Small DOM double tests the actual client updater without adding a dependency.
function fakeDocument() {
  const document = { title: '', documentElement: {}, createElement: tag => new Element(tag), getElementById: id => head.children.find(node => node.id === id) };
  class Element {
    constructor(tag) { this.tag = tag; this.attributes = {}; this.parentNode = null; }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); this.parentNode = null; }
  }
  const head = {
    children: [],
    appendChild(node) { node.parentNode = this; this.children.push(node); },
    querySelectorAll(selector) {
      const [, tag, key, value] = selector.match(/^(\w+)\[(\w+)="([^"]+)"\]$/);
      return this.children.filter(node => node.tag === tag && node.getAttribute(key) === value);
    },
  };
  document.head = head;
  return document;
}

test('client updates route, deduplicates tags, strips query/hash and removes stale schema/canonical', () => {
  const document = fakeDocument();
  applyRouteMetadata(document, `${SITE_ORIGIN}/`);
  assert.equal(document.title, HOME_TITLE);
  assert.ok(document.getElementById('seo-website-schema'));
  const duplicate = document.createElement('meta');
  duplicate.setAttribute('name', 'robots');
  document.head.appendChild(duplicate);
  for (const path of ['/guide?utm=test', '/campus?place=A#map', '/login?secret=PRIVATE', '/items/4', '/reset-password#token=PRIVATE', '/search?q=PRIVATE']) {
    const metadata = applyRouteMetadata(document, `${SITE_ORIGIN}${path}`);
    assert.equal(document.head.querySelectorAll('meta[name="robots"]').length, 1);
    assert.equal(document.head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), metadata.robots);
    assert.equal(document.head.querySelectorAll('link[rel="canonical"]')[0].getAttribute('href'), metadata.canonical);
    assert.equal(document.title, metadata.title);
    assert.equal(document.getElementById('seo-website-schema'), undefined);
    assert.ok(!JSON.stringify(document.head.children.map(node => node.attributes)).includes('PRIVATE'));
  }
  applyRouteMetadata(document, `${SITE_ORIGIN}/missing`);
  assert.equal(document.head.querySelectorAll('link[rel="canonical"]').length, 0);
  assert.equal(document.head.querySelectorAll('meta[property="og:url"]').length, 0);
  applyRouteMetadata(document, `${SITE_ORIGIN}/`);
  assert.ok(document.getElementById('seo-website-schema'));
  applyRouteMetadata(document, 'http://localhost:5173/');
  assert.equal(document.head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), NOINDEX_ROBOTS);
  assert.equal(document.getElementById('seo-website-schema'), undefined);
  assert.equal(document.documentElement.lang, 'vi');
});

test('Vite preserves an original build error instead of reading stale output', async () => {
  const plugin = seoPlugin();
  plugin.configResolved({ root: PROJECT_ROOT, command: 'build', build: { outDir: '__does_not_exist__', write: true } });
  plugin.buildEnd(new Error('Original module resolution failure'));
  await plugin.closeBundle();
});

test('Vite document middleware gives route-specific initial HTML/noindex and preserves API bypass', async () => {
  const plugin = seoPlugin();
  plugin.configResolved({ root: PROJECT_ROOT, publicDir: resolve(PROJECT_ROOT, 'public'), build: { outDir: 'dist' }, command: 'serve' });
  let handler;
  plugin.configureServer({ middlewares: { use(callback) { handler = callback; } }, transformIndexHtml: async (_url, html) => plugin.transformIndexHtml.handler(html) });
  for (const path of ['/', '/guide?utm=test', '/campus?place=A', '/search?q=PRIVATE', '/reset-password#PRIVATE', '/not-real', '/unknown.html']) {
    let body = '';
    const headers = new Map();
    const response = { setHeader(key, value) { headers.set(key, value); }, end(value) { body = value || ''; } };
    await handler({ method: 'GET', url: path, socket: {}, headers: { host: 'localhost:5173' } }, response, error => { throw error || new Error('Unexpected fallthrough'); });
    assert.equal(response.statusCode, classifyRoute(new URL(path, SITE_ORIGIN).pathname).known ? 200 : 404);
    assert.equal(headers.get('X-Robots-Tag'), NOINDEX_ROBOTS);
    validateHtml(body, `http://localhost:5173${path}`);
    assert.ok(!body.includes('PRIVATE'));
  }
  let nextCalls = 0;
  await handler({ method: 'GET', url: '/api/items' }, { setHeader() { throw new Error('API headers touched'); } }, () => { nextCalls++; });
  assert.equal(nextCalls, 1);
});
