import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createBuildContext, verifyBuildContext, isBuildSource, reviewedNewSources, packagingSources } from './build-context.mjs';
const exec = promisify(execFile);

test('closed context includes reviewed new/modified source, excludes env, databases and untracked junk; detects tampering', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'uf-context-test-'));
  try {
    const root = path.join(tmp, 'repo');
    await mkdir(root);
    const required = ['package.json', 'package-lock.json', 'index.html', 'vite.config.js', 'postcss.config.js', 'tailwind.config.js', 'backend/go.mod', 'backend/go.sum', 'scripts/seo/vite-plugin.mjs', 'scripts/seo/validate.mjs', 'public/_headers', 'public/_redirects'];
    const tracked = [...required, 'src/App.jsx', 'backend/cmd/server/main.go', 'public/campus/map.html', '.env.production', 'backend/account.db', 'backend/internal/example_test.go'];
    const put = async (name, data = `reviewed ${name}\n`) => { const file = path.join(root, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, data); };
    for (const name of new Set([...tracked, ...reviewedNewSources, ...packagingSources])) await put(name);
    await exec('git', ['init', root]);
    await exec('git', ['-C', root, 'add', '--', ...tracked]);
    await put('src/App.jsx', 'modified reviewed working tree\n');
    await put('src/unreviewed.jsx', 'untrusted junk');
    await put('backend/internal/unreviewed.go', 'untrusted junk');
    await put('public/untrusted.js', 'untrusted junk');
    const destination = path.join(tmp, 'context');
    const manifest = await createBuildContext({ root, destination });
    assert.equal(await verifyBuildContext(manifest), true);
    assert.match(manifest.buildId, /^[a-f0-9]{64}$/);
    assert.equal(manifest.sourceSha, manifest.buildId);
    const included = new Set(manifest.files.map(f => f.path));
    for (const name of reviewedNewSources) assert.ok(included.has(name), name);
    for (const name of ['.env.production', 'backend/account.db', 'src/unreviewed.jsx', 'backend/internal/unreviewed.go', 'public/untrusted.js', 'backend/internal/example_test.go']) assert.ok(!included.has(name), name);
    assert.equal(await readFile(path.join(destination, 'src/App.jsx'), 'utf8'), 'modified reviewed working tree\n');
    const second = await createBuildContext({ root, destination: path.join(tmp, 'context2') });
    assert.equal(second.sourceSha, manifest.sourceSha);
    await writeFile(path.join(destination, 'secret.env'), 'injected');
    await assert.rejects(verifyBuildContext(manifest), /Unexpected file/);
    await rm(path.join(destination, 'secret.env'));
    await writeFile(path.join(destination, 'src/App.jsx'), 'tampered');
    await assert.rejects(verifyBuildContext(manifest), /snapshot changed/);
    await assert.rejects(createBuildContext({ root, destination }), /EEXIST/);
    await assert.rejects(createBuildContext({ root, destination: path.join(root, 'context') }), /outside/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('path allowlist is conservative', () => {
  for (const value of ['../src/a.jsx', '/src/a.jsx', 'src/../a.jsx', 'src\\a.jsx', 'backend/.env', 'backend/internal/secret.key', 'backend/internal/a_test.go', 'public/secrets/key.json', 'node_modules/a.js', 'src/.env.js', 'public/account.sqlite', 'public/bundle.zip']) assert.equal(isBuildSource(value), false, value);
  for (const value of ['src/main.jsx', 'backend/internal/auth/service.go', 'backend/cmd/ha-schema/main.go', 'public/campus/map.html']) assert.equal(isBuildSource(value), true, value);
});
