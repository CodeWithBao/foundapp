import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bootstrapCatalog, cloudCredentials, seedCatalog } from './bootstrap-catalog.mjs';

const database = 'projects/demo-unifind/databases/(default)/documents';
const seed = JSON.parse(readFileSync(new URL('./catalog-seed.json', import.meta.url), 'utf8'));
const cli = fileURLToPath(new URL('./bootstrap-catalog.mjs', import.meta.url));
const run = promisify(execFile);
const doc = (path, fields) => ({
  name: `${database}/${path}`,
  fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [
    key, typeof value === 'boolean' ? { booleanValue: value } : { stringValue: value },
  ])),
});

async function fixture(t, hooks = {}) {
  const requests = [];
  const docs = new Map();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname;
    const method = request.method;
    const reply = (status, json, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(json));
    };
    requests.push({ method, path, query: url.searchParams, authorization: request.headers.authorization });
    if (await hooks.beforeRequest?.({ path, reply })) return;
    if (method === 'GET' && [`/v1/${database}/categories`, `/v1/${database}/locations`].includes(path)) {
      const prefix = path.slice(4) + '/';
      const matches = [...docs.values()].filter(document => document.name.startsWith(prefix));
      const offset = Number(url.searchParams.get('pageToken'));
      const selected = matches.slice(offset, offset + 2);
      const next = offset + selected.length;
      return reply(200, {
        ...(selected.length ? { documents: selected } : {}),
        ...(next < matches.length ? { nextPageToken: String(next) } : {}),
      });
    }
    if (method === 'POST' && path === `/v1/${database}:commit`) {
      let body = '';
      request.setEncoding('utf8');
      for await (const chunk of request) body += chunk;
      const { writes } = JSON.parse(body);
      requests.at(-1).writes = writes;
      hooks.beforeCommit?.(docs);
      if (writes.some(({ currentDocument }) => currentDocument?.exists !== false)) return reply(400, {});
      if (writes.some(({ update }) => docs.has(update.name))) return reply(409, {});
      for (const { update } of writes) docs.set(update.name, update);
      return reply(200, { writeResults: writes.map(() => ({})) });
    }
    return reply(404, {});
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { host: `127.0.0.1:${server.address().port}`, requests, docs };
}

// Compare the snapshot to the actual catalog function literals, not to frontend mock data.
// Deliberately recognize only the source's literal form; seed shape changes require review.
test('fixture preserves the Go seed values and fresh-database ID order', async () => {
  const blocks = { categories: [], locations: [] };
  let kind;
  const lines = createInterface({ input: createReadStream(new URL('../../backend/internal/database/seed.go', import.meta.url)) });
  for await (const line of lines) {
    if (line.includes('categories := []models.Category{')) kind = 'categories';
    else if (line.includes('locations := []models.Location{')) kind = 'locations';
    else if (line === '\t}' && kind === 'locations') break;
    else if (line === '\t}') kind = undefined;
    else if (kind) blocks[kind].push(line);
  }
  const keys = { Name: 'name', Slug: 'slug', Description: 'description', Icon: 'icon', Code: 'code', Building: 'building', MapKey: 'map_key', ImageURL: 'image_url', Photos: 'photos', IsActive: 'is_active' };
  for (const [kind, lines] of Object.entries(blocks)) {
    const records = Array.from(lines.join('\n').matchAll(/\{((?:"(?:[^"\\]|\\.)*"|`[^`]*`|[^{}"`])*)\},/g), ([, fields], index) => {
      const row = kind === 'categories' ? { id: index + 1, description: '', is_active: true } : { id: index + 1 };
      for (const [, key, literal] of fields.matchAll(/(\w+):\s*("(?:[^"\\]|\\.)*"|`[^`]*`|true|false)\s*,?/g)) {
        assert.ok(keys[key], `Unexpected Go field: ${key}`);
        row[keys[key]] = literal.startsWith('`') ? literal.slice(1, -1) : JSON.parse(literal);
      }
      return row;
    });
    assert.deepEqual(seed[kind], records);
  }
  for (const location of seed.locations) {
    const gallery = JSON.parse(location.photos);
    assert.ok(gallery.some(photo => photo.is_cover === true && photo.url === location.image_url));
    for (const { url } of gallery) assert.ok(existsSync(new URL(`../../public${url}`, import.meta.url)), url);
  }
});

test('creates only the catalog, preserves existing edits, and makes no writes on rerun', async t => {
  const { host, docs, requests } = await fixture(t);
  const edited = doc('categories/1', { name: 'Edited', slug: 'dien-thoai', is_active: false });
  const custom = doc('categories/50', { name: 'Custom', slug: 'custom' });
  docs.set(edited.name, edited);
  docs.set(custom.name, custom);
  assert.deepEqual(await bootstrapCatalog(host), {
    categories: { created: 13, kept: 1 }, locations: { created: 15, kept: 0 },
  });
  assert.deepEqual(docs.get(edited.name), edited);
  assert.deepEqual(docs.get(custom.name), custom);
  for (const [kind, rows] of Object.entries({ categories: seed.categories.slice(1), locations: seed.locations })) {
    for (const { id, ...fields } of rows) {
      const expected = doc(`${kind}/${id}`, fields);
      assert.deepEqual(docs.get(expected.name), expected);
    }
  }
  assert.equal(docs.size, 30);
  assert.deepEqual(await bootstrapCatalog(host), {
    categories: { created: 0, kept: 14 }, locations: { created: 0, kept: 15 },
  });
  const commits = requests.filter(request => request.method === 'POST');
  assert.equal(commits.length, 1);
  assert.equal(commits[0].writes.length, 28);
  assert.ok(requests.some(request => request.query.has('pageToken')));
  assert.ok(requests.every(request => request.authorization === 'Bearer owner'));
});

test('numeric ID collisions and alternate IDs for a seeded natural key abort before any write', async t => {
  for (const [path, fields] of [
    ['locations/2', { code: 'CUSTOM' }],
    ['locations/50', { code: 'TOA_B' }],
  ]) {
    const { host, docs, requests } = await fixture(t);
    const conflict = doc(path, fields);
    // Put conflicts on the second page; the entire catalog must be checked before commit.
    for (const id of [48, 49]) {
      const unrelated = doc(`locations/${id}`, { code: `CUSTOM_${id}` });
      docs.set(unrelated.name, unrelated);
    }
    docs.set(conflict.name, conflict);
    await assert.rejects(bootstrapCatalog(host), /Catalog identity conflict/);
    assert.ok(requests.every(request => request.method === 'GET'));
    assert.equal(docs.size, 3);
  }
});

test('a creation race makes the whole commit fail without updating the winning document', async t => {
  const winner = doc('locations/15', { code: 'HO_BOI', name: 'Winner' });
  const { host, docs } = await fixture(t, { beforeCommit: docs => docs.set(winner.name, winner) });
  await assert.rejects(bootstrapCatalog(host), /commit failed \(HTTP 409\)/);
  assert.deepEqual([...docs.values()], [winner]);
  assert.deepEqual(await bootstrapCatalog(host), {
    categories: { created: 14, kept: 0 }, locations: { created: 14, kept: 1 },
  });
});

test('rejects non-loopback targets and does not follow redirects or write after preflight failure', async t => {
  for (const host of [undefined, '', 'firestore.googleapis.com:443', 'localhost:8085', '127.0.0.2:8085',
    '127.0.0.1:8085\n', 'http://127.0.0.1:8085', '127.0.0.1:8085@other.example', '127.0.0.1:65536', '127.0.0.1:0']) {
    await assert.rejects(bootstrapCatalog(host), /No cloud target is supported/);
  }
  const { host, requests } = await fixture(t, {
    beforeRequest: ({ path, reply }) => {
      if (!path.endsWith('/locations')) return false;
      reply(307, {}, { Location: '/should-not-follow' });
      return true;
    },
  });
  await assert.rejects(bootstrapCatalog(host), /list failed \(HTTP 307\)/);
  assert.deepEqual(requests.map(({ path, method }) => [path, method]), [
    [`/v1/${database}/categories`, 'GET'], [`/v1/${database}/locations`, 'GET'],
  ]);
});

test('CLI requires explicit apply and an emulator address', async () => {
  const command = (...args) => run(process.execPath, [cli, ...args], { env: {} });
  assert.match((await command()).stdout, /14 categories and 15 locations.*No network requests made/);
  await assert.rejects(command('--apply'), { stderr: /No cloud target is supported/ });
  await assert.rejects(command('--project', 'production'), { stderr: /Usage:/ });
  for (const args of [['--cloud-preview'], ['--cloud-preview', '--project', 'unifind-dev'], ['--cloud-preview', '--project', 'unifind-bf9cb', '--apply'], ['--cloud-preview', '--project', 'unifind-dev', '--apply', '--apply']]) {
    await assert.rejects(command(...args), { stderr: /Usage:/ });
  }
  await assert.rejects(command('--cloud-preview', '--project', 'unifind-dev', '--apply'), { stderr: /Bootstrap failed/ });
});

test('cloud credentials require a separate explicit unifind-dev service account', t => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'credentials.json');
  const account = { type: 'service_account', project_id: 'unifind-dev', client_email: 'seed@unifind-dev.iam.gserviceaccount.com', private_key: 'test' };
  writeFileSync(path, JSON.stringify(account));
  assert.deepEqual(cloudCredentials({ GOOGLE_APPLICATION_CREDENTIALS: path }), account);
  assert.throws(() => cloudCredentials({ GOOGLE_APPLICATION_CREDENTIALS: path, FIRESTORE_EMULATOR_HOST: '' }), /Unset/);
  assert.throws(() => cloudCredentials({ GOOGLE_APPLICATION_CREDENTIALS: 'relative.json' }), /absolute/);
  assert.throws(() => cloudCredentials({ GOOGLE_APPLICATION_CREDENTIALS: cli }), /outside the workspace/);
  writeFileSync(path, JSON.stringify({ ...account, project_id: 'unifind-bf9cb' }));
  assert.throws(() => cloudCredentials({ GOOGLE_APPLICATION_CREDENTIALS: path }), /Invalid unifind-dev/);
});

test('cloud seed logic builds a single create-only commit and never overwrites existing IDs', async () => {
  const database = 'projects/unifind-dev/databases/(default)';
  const base = `https://firestore.googleapis.com/v1/${database}/documents`;
  const calls = [];
  const send = async (url, body) => {
    calls.push({ url, body });
    if (url.includes('/categories?')) return { documents: [{ name: `${database}/documents/categories/1`, fields: { slug: { stringValue: seed.categories[0].slug } } }] };
    if (url.includes('/locations?')) return {};
    return {};
  };
  assert.deepEqual(await seedCatalog(database, base, send), { categories: { created: 13, kept: 1 }, locations: { created: 15, kept: 0 } });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, `${base}:commit`);
  assert.equal(calls[2].body.writes.length, 28);
  assert.ok(calls[2].body.writes.every(write => write.currentDocument.exists === false && write.update.name.startsWith(`${database}/documents/`)));
});
