import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleMedia } from '../src/controllers/media.ts';
import { HttpError } from '../src/http.ts';
import { createWorker } from '../src/index.ts';

const uploads = '/api/v1/uploads';
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00);
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0x00);
const webp = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'binary');
const avatarImages = {
  'image/jpeg': Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCPgDqr/9k=', 'base64'),
  'image/png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFUlEQVR42mN0EhJkwAaYGHCAwSkBAFVXAHWvoTfpAAAAAElFTkSuQmCC', 'base64'),
  'image/webp': Buffer.from('UklGRjIAAABXRUJQVlA4ICYAAABwAQCdASoIAAgAAUAmJYgCdAF1AAD++u/t7lopFfq787fqe2AAAA==', 'base64'),
};
const MiB = 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO users (id, name, email, role) VALUES
    (1, 'Owner', 'owner@example.test', 'USER'), (2, 'Recipient', 'recipient@example.test', 'USER'),
    (3, 'Finder', 'finder@example.test', 'USER'), (4, 'Reviewer', 'reviewer@example.test', 'STAFF'),
    (5, 'Admin', 'admin@example.test', 'ADMIN');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Keys', 'keys');
    INSERT INTO locations (id, name, code) VALUES (1, 'Library', 'library');
    INSERT INTO items (id, user_id, title, type, category_id, location_id, is_hidden, deleted_at) VALUES
    (1, 3, 'Visible', 'FOUND', 1, 1, 0, NULL), (2, 3, 'Hidden', 'FOUND', 1, 1, 1, NULL),
    (3, 3, 'Archived', 'FOUND', 1, 1, 0, '2025-01-01T00:00:00Z');`);
  function prepare(query, params = []) {
    const stmt = sql.prepare(query);
    const bound = params.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    return {
      bind: (...values) => prepare(query, values),
      first: async column => {
        const row = stmt.get(...bound);
        const value = column === undefined ? row : row?.[column];
        return value instanceof Uint8Array ? Array.from(value) : value ?? null;
      },
      execute: () => ({ success: true, results: stmt.all(...bound) }),
    };
  }
  const db = {
    prepare,
    batch: async statements => {
      sql.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.execute());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const actors = [null, ...['USER', 'USER', 'USER', 'STAFF', 'ADMIN'].map((role, index) => ({ id: index + 1, role }))];
  const request = (method, path, actor, init = {}) => {
    const authenticate = async () => {
      if (!actors[actor]) throw new HttpError(401, 'UNAUTHORIZED', 'Invalid token');
      return actors[actor];
    };
    return handleMedia(new Request(`https://unifind.test${path}`, { method, ...init }), path, db, authenticate,
      () => actor === 0 ? Promise.resolve(null) : authenticate());
  };
  const worker = createWorker(async req => {
    const id = Number(req.headers.get('Authorization')?.split(' ')[1]);
    if (!actors[id]) throw new HttpError(401, 'UNAUTHORIZED', 'Invalid token');
    const { firebase_uid: uid, email } = sql.prepare('SELECT firebase_uid, email FROM users WHERE id = ?').get(id);
    return { uid, email, emailVerified: true, provider: 'password', authenticatedAt: 1000 };
  });
  sql.exec("UPDATE users SET firebase_uid = 'uid-' || id");
  const workerRequest = (method, path, actor, body) => worker.fetch(new Request(`https://unifind.test${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
      ...(actor ? { Authorization: `Bearer ${actor}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
  }), { DB: db, FIREBASE_PROJECT_ID: 'unifind-test' });
  function upload(actor, { bytes = png, name = 'one.png', type = 'image/png', key, headerKey, purpose } = {}) {
    const body = new FormData();
    body.set('image', new File([bytes], name, { type }));
    if (key !== undefined) body.set('client_request_id', key);
    if (purpose !== undefined) body.set('purpose', purpose);
    return request('POST', uploads, actor, { body, ...(headerKey === undefined ? {} : { headers: { 'Idempotency-Key': headerKey } }) });
  }
  function importMedia(id, bytes = png, { owner = 1, key = null, requestDigest = null, sha256 = null } = {}) {
    sql.prepare(`INSERT INTO uploaded_images (id, user_id, content_type, file_name, size, sha256, client_request_id, request_digest)
      VALUES (?, ?, 'image/png', 'legacy.png', ?, ?, ?, ?)`).run(id, owner, bytes.byteLength, sha256, key, requestDigest);
    const chunk = sql.prepare('INSERT INTO media_chunks (media_id, chunk_index, data) VALUES (?, ?, ?)');
    for (let offset = 0; offset < bytes.byteLength; offset += MiB) chunk.run(id, offset / MiB, bytes.subarray(offset, offset + MiB));
    return `${uploads}/${id}`;
  }
  return { sql, request, workerRequest, upload, importMedia };
}

async function expect(response, status) {
  const result = await response;
  assert.equal(result.status, status);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  assert.match(result.headers.get('Vary'), /Authorization/i);
  return result;
}

async function uploaded(response) {
  return (await (await expect(response, 201)).json()).data;
}

test('validates image bytes, writes BLOB chunks and persists Go-compatible digests', async t => {
  const { sql, upload, request } = fixture(t);
  for (const [bytes, type] of [[png, 'image/png'], [jpeg, 'image/jpeg'], [webp, 'image/webp']]) {
    const result = await uploaded(upload(1, { bytes, name: '../fixture.txt', type: 'text/html', key: `multipart:${type.split('/')[1]}` }));
    assert.match(result.id, /^[a-f0-9]{32}$/);
    assert.deepEqual(result, { id: result.id, url: `${uploads}/${result.id}`, content_type: type, size: bytes.byteLength });
    const row = sql.prepare('SELECT * FROM uploaded_images WHERE id = ?').get(result.id);
    assert.equal(row.file_name, 'fixture.txt');
    assert.equal(row.user_id, 1);
    assert.equal(row.sha256, digest(bytes));
    assert.equal(row.request_digest, digest(JSON.stringify({ MIME: type, Bytes: Buffer.from(bytes).toString('base64') })));
    const chunk = sql.prepare('SELECT data, chunk_index FROM media_chunks WHERE media_id = ?').get(result.id);
    assert.deepEqual(Buffer.from(chunk.data), Buffer.from(bytes));
    assert.equal(chunk.chunk_index, 0);
    const read = await expect(request('GET', result.url, 1), 200);
    assert.equal(read.headers.get('Content-Type'), type);
    assert.equal(read.headers.get('Content-Disposition'), 'inline');
    assert.equal(read.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), Buffer.from(bytes));
  }
});

test('bounds multipart bodies and rejects missing, oversized, malformed and spoofed input', async t => {
  const { sql, upload, request } = fixture(t);
  await expect(upload(0), 401);
  await expect(upload(1, { bytes: Buffer.from('<svg onload=alert(1)>') }), 415);
  await expect(upload(1, { bytes: new Uint8Array(0) }), 413);
  await expect(upload(1, { bytes: new Uint8Array(MiB + 1) }), 413);
  await expect(upload(1, { headerKey: 'first', key: 'different' }), 400);
  await expect(upload(1, { key: 'unsafe key' }), 400);
  await expect(upload(1, { key: 'a'.repeat(65) }), 400);
  await expect(request('POST', uploads, 1, { body: '{"image":"file.png"}' }), 400);
  await expect(request('POST', uploads, 1, { body: 'broken multipart', headers: { 'Content-Type': 'multipart/form-data; boundary=wrong' } }), 400);
  const duplicate = new FormData();
  duplicate.append('image', new File([png], 'a.png'));
  duplicate.append('image', new File([png], 'b.png'));
  await expect(request('POST', uploads, 1, { body: duplicate }), 400);
  let canceled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MiB));
      controller.enqueue(new Uint8Array(32 * 1024));
    },
    cancel() { canceled = true; },
  });
  await expect(request('POST', uploads, 1, {
    body, duplex: 'half', headers: { 'Content-Type': 'multipart/form-data; boundary=test', 'Content-Length': '12' },
  }), 413);
  assert.equal(canceled, true);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM uploaded_images').get().n, 0);
  const max = new Uint8Array(MiB);
  max.set(png);
  assert.equal((await uploaded(upload(1, { bytes: max }))).size, MiB);
});

test('throttles authenticated uploads without blocking other accounts', async t => {
  const { sql, upload } = fixture(t);
  const window = Math.floor(Date.now() / 60000) * 60;
  sql.prepare("INSERT INTO rate_limits (key, window_start, hits) VALUES ('media:upload:1', ?, 40)").run(window + 60);
  await expect(upload(1), 429);
  await expect(upload(2), 201);
  assert.deepEqual(sql.prepare('SELECT user_id FROM uploaded_images').all().map(row => row.user_id), [2]);
});

test('replays across boundaries and legacy digests, isolates keys by actor and ends the key lifetime on deletion', async t => {
  const { sql, upload, request, importMedia } = fixture(t);
  const responses = await Promise.all(Array.from({ length: 8 }, (_, index) => uploaded(upload(1, {
    key: 'same-key', headerKey: 'same-key', name: `${index}.png`,
  }))));
  const first = responses[0];
  assert.ok(responses.every(row => row.id === first.id));
  assert.equal(sql.prepare('SELECT count(*) AS n FROM media_chunks').get().n, 1);
  await expect(upload(1, { bytes: jpeg, headerKey: 'same-key' }), 409);
  const other = await uploaded(upload(2, { headerKey: 'same-key' }));
  assert.notEqual(other.id, first.id);
  const legacy = importMedia('legacy-proof', png, {
    key: 'from-go', requestDigest: digest(JSON.stringify({ MIME: 'image/png', Bytes: Buffer.from(png).toString('base64') })),
  });
  assert.equal((await uploaded(upload(1, { key: 'from-go' }))).url, legacy);
  await expect(request('DELETE', first.url, 2), 404);
  await expect(request('DELETE', first.url, 0), 401);
  await expect(request('DELETE', first.url, 1), 200);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM media_chunks WHERE media_id = ?').get(first.id).n, 0);
  await expect(request('GET', first.url, 1), 404);
  assert.notEqual((await uploaded(upload(1, { key: 'same-key' }))).id, first.id);
});

test('only visible posts grant anonymous access, and that access is never cacheable', async t => {
  const { sql, request, importMedia } = fixture(t);
  const url = importMedia('item-photo');
  for (const actor of [0, 2, 3, 5]) await expect(request('GET', url, actor), 403);
  for (const actor of [1, 4]) await expect(request('GET', url, actor), 200);
  const attach = sql.prepare('INSERT INTO item_images (item_id, image_url) VALUES (?, ?)');
  attach.run(2, url);
  attach.run(3, url);
  await expect(request('GET', url, 0), 403);
  attach.run(1, url);
  await expect(request('GET', url, 0), 200);
  await expect(request('GET', url, -1), 401);
  sql.exec('UPDATE items SET is_hidden = 1 WHERE id = 1');
  await expect(request('GET', url, 0), 403);
  await expect(request('DELETE', url, 4), 404);
  await expect(request('DELETE', url, 1), 200);
});

test('retains rejected or archived claim and legacy/array handover evidence even when publicly attached', async t => {
  const { sql, request, importMedia } = fixture(t);
  const claim = importMedia('claim-proof');
  const handoverLegacy = importMedia('handover-legacy');
  const handoverArray = importMedia('handover-array');
  const unrelated = importMedia('handover');
  const attach = sql.prepare('INSERT INTO item_images (item_id, image_url) VALUES (1, ?)');
  for (const url of [claim, handoverLegacy, handoverArray, unrelated]) attach.run(url);
  sql.exec(`INSERT INTO claims (id, item_id, claimant_id, reason, status, deleted_at) VALUES
    (1, 1, 2, 'Proof', 'REJECTED', '2025-01-01T00:00:00Z'),
    (2, 2, 3, 'Another claim', 'COMPLETED', NULL);`);
  sql.prepare('INSERT INTO claim_evidences (claim_id, image_url) VALUES (1, ?)').run(claim);
  sql.prepare(`INSERT INTO handover_records (claim_id, item_id, recipient_id, recipient_name, staff_id, evidence_image, evidence_images)
    VALUES (2, 2, 2, 'Recipient', 4, ?, ?)`).run(handoverLegacy, JSON.stringify([handoverArray]).replaceAll('/', '\\/'));
  for (const url of [claim, handoverLegacy, handoverArray]) {
    for (const [actor, status] of [[0, 403], [1, 200], [2, 200], [3, 403], [4, 200], [5, 403]]) {
      await expect(request('GET', url, actor), status);
    }
    await expect(request('DELETE', url, 1), 409);
    await expect(request('DELETE', url, 5), 404);
    const id = url.split('/').at(-1);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM media_chunks WHERE media_id = ?').get(id).n, 1);
  }
  // Exact matching rejects suffix/prefix confusion, even in a JSON array.
  await expect(request('GET', unrelated, 0), 200);
  await expect(request('DELETE', unrelated, 1), 200);
});

const profilePath = '/api/v1/users/profile';
const mePath = '/api/v1/auth/me';
const pngAvatar = { bytes: avatarImages['image/png'], purpose: 'avatar' };

async function bodyFor(response, status, code) {
  const result = await response;
  const body = await result.json();
  assert.equal(result.status, status, JSON.stringify(body));
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  if (code) assert.equal(body.error, code);
  return body.data;
}

test('avatar uploads use authorized multipart, bound the encoded image, and cannot replay a general upload as an avatar', async t => {
  const { sql, request, upload } = fixture(t);
  await expect(upload(0, pngAvatar), 401);
  await bodyFor(upload(1, { purpose: 'avatar' }), 422, 'INVALID_AVATAR_IMAGE');
  const wide = Buffer.from(avatarImages['image/png']);
  wide.writeUInt32BE(513, 16);
  await bodyFor(upload(1, { bytes: wide, purpose: 'avatar' }), 422, 'INVALID_AVATAR_IMAGE');
  await expect(upload(1, { ...pngAvatar, bytes: new Uint8Array(MiB + 1) }), 413);
  for (const [type, bytes] of Object.entries(avatarImages)) {
    const first = await uploaded(upload(1, { type, bytes, purpose: 'avatar', key: `avatar:${type.split('/')[1]}` }));
    assert.equal(first.content_type, type);
    await expect(request('GET', first.url, 0), 403);
    const replay = await uploaded(upload(1, { type, bytes, purpose: 'avatar', key: `avatar:${type.split('/')[1]}` }));
    assert.equal(replay.id, first.id);
  }
  const general = await uploaded(upload(1, { bytes: pngAvatar.bytes, key: 'purpose-conflict' }));
  await bodyFor(upload(1, { ...pngAvatar, key: 'purpose-conflict' }), 409, 'IDEMPOTENCY_CONFLICT');
  assert.equal(sql.prepare('SELECT purpose FROM uploaded_images WHERE id = ?').get(general.id).purpose, 'general');
  assert.throws(() => sql.prepare("UPDATE uploaded_images SET purpose = 'avatar' WHERE id = ?").run(general.id), /purpose cannot change/);
});

test('only the owner can select a prepared avatar; profile and anonymous image projections follow replacement and account status', async t => {
  const { sql, request, workerRequest, upload } = fixture(t);
  const normal = await uploaded(upload(1, { bytes: pngAvatar.bytes }));
  const one = await uploaded(upload(1, pngAvatar));
  const two = await uploaded(upload(1, pngAvatar));
  const set = (id, actor = 1, fields = {}) => workerRequest('PUT', profilePath, actor, { avatar_media_id: id, ...fields });
  await bodyFor(set(one.id, 0), 401);
  for (const input of [null, {}, one.url, 'https://attacker.test/avatar.png', 'data:image/jpeg;base64,AAAA', normal.id, 'f'.repeat(32)]) {
    await bodyFor(set(input, 1, { name: 'should not be saved' }), 422, 'INVALID_AVATAR_MEDIA');
  }
  await bodyFor(set(one.id, 2), 422, 'INVALID_AVATAR_MEDIA');
  for (const field of ['avatar', 'avatar_url']) {
    await bodyFor(workerRequest('PUT', profilePath, 1, { [field]: one.url }), 422, 'AVATAR_UPLOAD_REQUIRED');
  }
  assert.equal((await bodyFor(workerRequest('GET', mePath, 1), 200)).name, 'Owner');
  const updated = await bodyFor(set(one.id), 200);
  assert.equal(updated.avatar, one.url);
  assert.equal(updated.avatar_url, one.url);
  assert.equal((await bodyFor(workerRequest('GET', mePath, 1), 200)).avatar, one.url);
  const image = await expect(workerRequest('GET', one.url, 0), 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), pngAvatar.bytes);
  await bodyFor(request('DELETE', one.url, 1), 409, 'AVATAR_IN_USE');
  await bodyFor(workerRequest('PUT', profilePath, 1, { name: 'Plain edit' }), 200);
  assert.equal((await bodyFor(workerRequest('GET', mePath, 1), 200)).avatar, one.url);
  await bodyFor(set(two.id), 200);
  await expect(request('GET', one.url, 0), 403);
  await expect(request('GET', two.url, 0), 200);
  await expect(request('DELETE', one.url, 1), 200);
  await bodyFor(set(one.id), 422, 'INVALID_AVATAR_MEDIA');
  sql.exec("UPDATE users SET status = 'INACTIVE' WHERE id = 1");
  await expect(request('GET', two.url, 0), 403);
  await bodyFor(set(two.id), 401);
});

test('retention overrides legacy avatar strings and avatar-purpose uploads cannot be repurposed as claim, handover or post images', async t => {
  const { sql, request, workerRequest, upload } = fixture(t);
  const one = await uploaded(upload(1, pngAvatar));
  const two = await uploaded(upload(1, pngAvatar));
  const oldProof = await uploaded(upload(1, { bytes: pngAvatar.bytes }));
  const staffAvatar = await uploaded(upload(4, pngAvatar));
  const set = id => workerRequest('PUT', profilePath, 1, { avatar_media_id: id });
  await bodyFor(set(one.id), 200);
  await bodyFor(set(two.id), 200);
  for (const url of [one.url, two.url, `https://unifind.test/api/v1/./uploads/${two.id}?full=1#avatar`]) {
    await bodyFor(workerRequest('POST', '/api/v1/claims', 1, { item_id: 1, reason: 'Proof', evidences: [url] }), 400, 'INVALID_EVIDENCE');
  }
  const claim = await bodyFor(workerRequest('POST', '/api/v1/claims', 1, { item_id: 1, reason: 'Proof', evidences: [oldProof.url] }), 201);
  await bodyFor(set(oldProof.id), 422, 'INVALID_AVATAR_MEDIA');
  assert.throws(() => sql.prepare('UPDATE claim_evidences SET image_url = ? WHERE claim_id = ?').run(one.url, claim.id), /cannot be evidence/);
  assert.throws(() => sql.prepare('INSERT INTO claim_evidences (claim_id, image_url) VALUES (?, ?)').run(claim.id, two.url), /cannot be evidence/);
  // Even an imported/legacy user field referencing retained media is not a grant.
  sql.prepare('UPDATE users SET avatar = ?, avatar_url = ? WHERE id = 1').run(oldProof.url, oldProof.url);
  await expect(request('GET', oldProof.url, 0), 403);
  await expect(request('GET', oldProof.url, 1), 200);
  await expect(request('DELETE', oldProof.url, 1), 409);
  sql.prepare("UPDATE claims SET status = 'APPROVED' WHERE id = ?").run(claim.id);
  await bodyFor(workerRequest('POST', `/api/v1/claims/${claim.id}/handover`, 4, { evidence_images: [staffAvatar.url] }), 400, 'INVALID_EVIDENCE');
  const handover = sql.prepare(`INSERT INTO handover_records (claim_id, item_id, recipient_id, recipient_name, staff_id, evidence_image, evidence_images)
    VALUES (?, 1, 1, 'Owner', 4, ?, ?)`);
  assert.throws(() => handover.run(claim.id, two.url, '[]'), /cannot be evidence/);
  assert.throws(() => handover.run(claim.id, '', JSON.stringify([one.url])), /cannot be evidence/);
  handover.run(claim.id, oldProof.url, '[]');
  assert.throws(() => sql.prepare('UPDATE handover_records SET evidence_images = ?').run(JSON.stringify([two.url])), /cannot be evidence/);
  sql.prepare('DELETE FROM claim_evidences WHERE claim_id = ?').run(claim.id);
  sql.prepare('DELETE FROM handover_records WHERE claim_id = ?').run(claim.id);
  await bodyFor(set(oldProof.id), 422, 'INVALID_AVATAR_MEDIA'); // Former evidence can never be promoted.
  sql.prepare('INSERT INTO item_images (item_id, image_url) VALUES (1, ?)').run(one.url);
  await expect(request('GET', one.url, 0), 403);
});

test('reads a 10 MiB legacy upload in order and fails closed on missing chunks or a bad digest', async t => {
  const { sql, request, importMedia } = fixture(t);
  const bytes = new Uint8Array(10 * MiB);
  for (let index = 0; index < 10; index++) bytes.fill(index, index * MiB, (index + 1) * MiB);
  bytes.set(png);
  const url = importMedia('legacy-large', bytes);
  const response = await expect(request('GET', url, 1), 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  sql.exec("DELETE FROM media_chunks WHERE media_id = 'legacy-large' AND chunk_index = 5");
  await expect(request('GET', url, 0), 403);
  await assert.rejects(request('GET', url, 1), /Invalid stored media metadata/);
  const wrongHash = importMedia('bad-digest', png, { sha256: '0'.repeat(64) });
  await assert.rejects(request('GET', wrongHash, 1), /digest validation/);
});
