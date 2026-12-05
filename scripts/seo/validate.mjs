import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSitemap, getRouteMetadata, HOME_DESCRIPTION, HOME_TITLE, PUBLIC_PAGES, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_PATH, SHARE_IMAGE_WIDTH, SITE_ORIGIN } from '../../src/seo/metadata.js';
import { escapeHtml } from '../../src/seo/html.js';

export const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const legacyCampus = '/DNTU-UniFind-campus-integration/public/campus';
const legacyCampusPaths = [legacyCampus, `${legacyCampus}/`, `${legacyCampus}/index.html`];

async function validateCloudflareFiles(read) {
  const redirects = (await read('_redirects')).split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  assert.deepEqual(redirects.map(line => line.split(/\s+/)), legacyCampusPaths.map(path => [path, '/campus/map.html', '308']),
    'Only exact legacy campus redirects; no catch-all SPA fallback');
  assert.deepEqual(JSON.parse(await read('_routes.json')), { version: 1, include: ['/*'], exclude: legacyCampusPaths },
    'Legacy campus redirects bypass Functions; current SEO and API routes do not');
  const headers = (await read('_headers')).split(/\r?\n/);
  for (const path of ['/campus/*', '/404.html']) {
    const index = headers.indexOf(path);
    assert.ok(index !== -1, `Static header rule for ${path}`);
    assert.match(headers[index + 1], /^\s+X-Robots-Tag:\s*noindex, follow\s*$/, `Static noindex headers for ${path}`);
  }
}

function count(html, pattern) { return [...html.matchAll(pattern)].length; }

export function validateHtml(html, input, { built = false } = {}) {
  const metadata = getRouteMetadata(input);
  assert.match(html, /<html\s+lang="vi"/);
  assert.equal(count(html, /<title>/g), 1, `One title for ${input}`);
  assert.ok(html.includes(`<title>${escapeHtml(metadata.title)}</title>`), `Correct title for ${input}`);
  for (const key of ['description', 'robots', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image']) {
    assert.equal(count(html, new RegExp(`<meta name="${key}"`, 'g')), 1, `One ${key} for ${input}`);
  }
  assert.ok(html.includes(`name="description" content="${escapeHtml(metadata.description)}"`));
  assert.ok(html.includes(`name="robots" content="${metadata.robots}"`));
  assert.equal(count(html, /<link rel="canonical"/g), metadata.canonical ? 1 : 0);
  if (metadata.canonical) {
    assert.ok(html.includes(`rel="canonical" href="${metadata.canonical}"`));
    assert.ok(html.includes(`property="og:url" content="${metadata.canonical}"`));
  }
  for (const key of ['og:type', 'og:site_name', 'og:locale', 'og:title', 'og:description', 'og:image', 'og:image:alt', 'og:image:width', 'og:image:height']) {
    assert.equal(count(html, new RegExp(`<meta property="${key}"`, 'g')), 1, `One ${key} for ${input}`);
  }
  assert.ok(html.includes(`property="og:image" content="${SITE_ORIGIN}${SHARE_IMAGE_PATH}"`));
  const schemas = [...html.matchAll(/<script id="seo-website-schema"[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(schemas.length, metadata.structuredData ? 1 : 0);
  if (schemas.length) assert.deepEqual(JSON.parse(schemas[0][1]), metadata.structuredData);
  assert.match(html, /<noscript><main>/, 'Useful honest content without JavaScript');
  assert.match(html, /href="\/guide"/);
  assert.match(html, /href="\/campus"/);
  assert.ok(html.includes('href="/DNTU_Favicon_Pack/favicon.ico"'), 'Existing favicon unchanged');
  if (built) {
    assert.doesNotMatch(html, /src="\/src\/main\.jsx"/, 'Production entry was bundled');
    assert.match(html, /<script[^>]+src="\/assets\//);
  }
}

export function jpegDimensions(buffer) {
  assert.equal(buffer.readUInt16BE(0), 0xffd8, 'Share image is a JPEG');
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset++] !== 0xff) continue;
    const marker = buffer[offset++];
    const size = buffer.readUInt16BE(offset);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) return { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
    assert.ok(size >= 2, 'Valid JPEG marker length');
    offset += size;
  }
  throw new Error('No JPEG dimensions found');
}

export async function validateSource(root = PROJECT_ROOT) {
  const read = path => readFile(resolve(root, path), 'utf8');
  const index = await read('index.html');
  validateHtml(index, `${SITE_ORIGIN}/`);
  assert.ok(index.includes(HOME_TITLE));
  assert.ok(index.includes(HOME_DESCRIPTION));
  assert.equal(await read('public/sitemap.xml'), createSitemap(), 'Sitemap must exactly match the three public HTTPS routes');
  const robots = await read('public/robots.txt');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.doesNotMatch(robots, /^Disallow:\s*\//m, 'Crawlers must see noindex on private routes');
  assert.match(robots, new RegExp(`^Sitemap: ${SITE_ORIGIN.replaceAll('.', '\\.')}\\/sitemap\\.xml$`, 'm'));
  await validateCloudflareFiles(path => read(`public/${path}`));
  const imagePath = resolve(root, 'public', `.${SHARE_IMAGE_PATH}`);
  assert.ok((await stat(imagePath)).size > 0);
  assert.deepEqual(jpegDimensions(await readFile(imagePath)), { width: SHARE_IMAGE_WIDTH, height: SHARE_IMAGE_HEIGHT });
  return true;
}

export async function validateBuild(outDir, root = PROJECT_ROOT) {
  await validateSource(root);
  for (const path of Object.keys(PUBLIC_PAGES)) {
    const file = path === '/' ? 'index.html' : `${path.slice(1)}/index.html`;
    validateHtml(await readFile(resolve(outDir, file), 'utf8'), `${SITE_ORIGIN}${path}`, { built: true });
  }
  validateHtml(await readFile(resolve(outDir, '404.html'), 'utf8'), `${SITE_ORIGIN}/__not_found__`, { built: true });
  for (const path of ['_headers', '_redirects', '_routes.json', 'robots.txt', 'sitemap.xml', `.${SHARE_IMAGE_PATH}`]) {
    assert.deepEqual(await readFile(resolve(outDir, path)), await readFile(resolve(root, 'public', path)), `SEO release asset parity: ${path}`);
  }
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  if (output) await validateBuild(resolve(output));
  else await validateSource();
  console.log(output ? 'SEO build validation passed.' : 'SEO source validation passed.');
}
