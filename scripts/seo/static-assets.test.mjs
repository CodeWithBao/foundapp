import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'vite';
import { PROJECT_ROOT, validateBuild } from './validate.mjs';
import { readReleaseAssets } from './vite-plugin.mjs';
import { isBuildInput } from '../staging/manage.mjs';

const source = resolve(PROJECT_ROOT, 'public');
const chatbot = 'DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit';
const localOnly = [
  'DNTU-UniFind-campus-integration/backend/go.mod',
  'DNTU-UniFind-campus-integration/frontend/src/App.jsx',
  'DNTU-UniFind-campus-integration/public/campus/index.html',
  'DNTU_Web_Asset_Kit/examples/picture-srcset-example.html',
  `${chatbot}/index.html`, `${chatbot}/js/demo.js`, `${chatbot}/sw.js`,
  '.env', 'credentials.json', 'campus/places/.env.production',
  'campus/places/private-fixture.webp', 'DNTU_Favicon_Pack/server.key',
];

async function writeFiles(root, files) {
  for (const [name, bytes] of files) {
    const file = resolve(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}

async function temporary(t) {
  const path = await mkdtemp(resolve(tmpdir(), 'unifind-public-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function useLink(t, target, path, type) {
  try {
    await symlink(target, path, type);
    return true;
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`Symlink creation unavailable: ${error.code}`);
    return false;
  }
}

async function releaseOutput(t) {
  // Unique, ignored by *.local; these tests never use the project's dist.
  const outDir = resolve(PROJECT_ROOT, `asset-release-test-${randomUUID()}.local`);
  await mkdir(outDir);
  t.after(() => rm(outDir, { recursive: true, force: true }));
  return outDir;
}

async function runBuild(outDir, options = {}) {
  return build({ root: PROJECT_ROOT, configFile: resolve(PROJECT_ROOT, 'vite.config.js'), logLevel: 'error',
    publicDir: options.publicDir,
    build: { outDir, emptyOutDir: options.emptyOutDir ?? true },
  });
}

const approved = await readReleaseAssets(source);

test('staging frontend includes the SEO plugin required by its Vite config', async () => {
  for (const file of ['scripts/seo/vite-plugin.mjs', 'scripts/seo/validate.mjs']) {
    assert.ok(isBuildInput(file), `Staging context includes ${file}`);
  }
  const dockerfile = await readFile(resolve(PROJECT_ROOT, 'infra/staging/frontend.Dockerfile'), 'utf8');
  assert.match(dockerfile, /^COPY scripts\/seo\/ \.\/scripts\/seo\/$/m);
});

test('Vite emits only reviewed public paths, retaining live assets and SEO output', async t => {
  const fixture = await temporary(t);
  const publicDir = resolve(fixture, 'public');
  const outDir = await releaseOutput(t);
  await writeFiles(publicDir, approved);
  await writeFiles(publicDir, localOnly.map(name => [name, 'Local fixture, never deploy.']));
  const offsite = resolve(fixture, 'offsite');
  await mkdir(offsite);
  await writeFile(resolve(offsite, 'outside-secret.txt'), 'Not public');
  const unreviewedLink = resolve(publicDir, 'campus/places/linked');
  const linked = await useLink({ skip: brief => t.diagnostic(brief) }, offsite, unreviewedLink, 'junction');
  const result = await runBuild(outDir, { publicDir });
  await validateBuild(outDir);

  for (const [path, expected] of approved) {
    assert.deepEqual(await readFile(resolve(outDir, path)), expected, `Retains original bytes: /${path}`);
  }
  for (const path of [...localOnly, ...(linked ? ['campus/places/linked/outside-secret.txt'] : [])]) {
    await assert.rejects(readFile(resolve(outDir, path)), { code: 'ENOENT' }, `Not deployed: /${path}`);
  }

  const html = await readFile(resolve(outDir, 'index.html'), 'utf8');
  for (const [, url] of html.matchAll(/(?:src|href)="\/(assets\/[^" ]+|DNTU_Favicon_Pack\/[^" ]+)"/g)) {
    assert.ok((await readFile(resolve(outDir, url))).length > 0, `Built HTML references an emitted asset: /${url}`);
  }
  const css = result.output.find(file => file.fileName.endsWith('.css'));
  assert.ok(css);
  for (const url of [`${chatbot}/fonts/DNTUChat-Regular.woff2`, 'DNTU_Web_Asset_Kit/backgrounds/dntu-campus-clean-1280.webp']) {
    assert.ok(css.source.includes(`/${url}`), `CSS retains /${url}`);
    assert.ok(approved.has(url), `CSS URLs are in the release allowlist: /${url}`);
  }
  for (const url of ['campus/map.html', 'campus/places/gate-two-lanes.svg', 'campus/tour/dorm.webp',
    'DNTU_Web_Asset_Kit/branding/unifind-dntu-logo-white.svg', `${chatbot}/mascot/animated/welcome.webp`,
    `${chatbot}/items/sample/wallet.webp`, `${chatbot}/sounds/message-in.ogg`, 'mascot/found.png']) {
    assert.ok(approved.has(url), `Live app asset is in the release allowlist: /${url}`);
  }
});

test('release rejects a symlink at a vetted filename', async t => {
  const fixture = await temporary(t);
  const outside = resolve(fixture, 'outside-secret.txt');
  const publicDir = resolve(fixture, 'public');
  await mkdir(publicDir);
  await writeFile(outside, 'Not public');
  if (!await useLink(t, outside, resolve(publicDir, '_headers'), 'file')) return;
  await assert.rejects(readReleaseAssets(publicDir), /regular, non-linked file: _headers/);
});

test('release rejects a symlink or junction at a vetted directory', async t => {
  const fixture = await temporary(t);
  const publicDir = resolve(fixture, 'public');
  await writeFiles(publicDir, [...approved.keys()].map(name => [name, 'Fixture asset']));
  const real = resolve(fixture, 'outside-places');
  const vettedPath = resolve(publicDir, 'campus/places');
  await rename(vettedPath, real);
  if (!await useLink(t, real, vettedPath, 'junction')) return;
  await assert.rejects(readReleaseAssets(publicDir), /regular, non-linked file: campus\/places\//);
});

test('release rejects a hardlink at a vetted filename', async t => {
  const fixture = await temporary(t);
  const outside = resolve(fixture, 'outside-secret.txt');
  const publicDir = resolve(fixture, 'public');
  await mkdir(publicDir);
  await writeFile(outside, 'Not public');
  await link(outside, resolve(publicDir, '_headers'));
  await assert.rejects(readReleaseAssets(publicDir), /regular, non-linked file: _headers/);
});

test('Vite refuses a stale deployment tree when cleanup is disabled', async t => {
  const outDir = await releaseOutput(t);
  await writeFiles(outDir, [[localOnly[0], 'Stale bundled source']]);
  await assert.rejects(runBuild(outDir, { emptyOutDir: false }), /Unexpected release output: DNTU-UniFind-campus-integration\/backend\/go\.mod/);
});
