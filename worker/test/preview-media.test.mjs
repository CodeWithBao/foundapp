import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { handlePreviewMedia } from '../src/controllers/preview-media.ts';
import { failure, HttpError } from '../src/http.ts';
import { FirestoreFailure } from '../src/repositories/firestore.ts';
import { firestoreAccounts } from '../src/repositories/firestore-accounts.ts';
import { MAX_PREVIEW_IMAGE_BYTES } from '../src/repositories/preview-media-bytes.ts';
import { changeFirestoreProfile } from '../src/services/firestore-accounts.ts';
import { PREVIEW_MEDIA_COLLECTION, previewMediaMetadata } from '../src/repositories/preview-media-metadata.ts';

const route = '/api/v1/uploads';
const images = {
  'image/jpeg': Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUAQEAAAAAAAAAAAAAAAAAAAAE/9oADAMBAAIQAxAAAAGaDC//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAn//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AX//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AX//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/An//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEAP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==', 'base64'),
  'image/png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFUlEQVR42mN0EhJkwAaYGHCAwSkBAFVXAHWvoTfpAAAAAElFTkSuQmCC', 'base64'),
  'image/webp': Buffer.from('UklGRjIAAABXRUJQVlA4ICYAAABwAQCdASoIAAgAAUAmJYgCdAF1AAD++u/t7lopFfq787fqe2AAAA==', 'base64'),
};
const png = images['image/png'];
const hash = data => createHash('sha256').update(data).digest('hex');
const uploadId = (ownerId, key) => hash(JSON.stringify(['preview-media:v1', ownerId, key])).slice(0, 32);
const identity = name => ({ uid: name, email: `${name}@example.test`, provider: 'password', emailVerified: true, authenticatedAt: 100 });

async function fixture() {
  const docs = new Map();
  const blobs = new Map();
  const db = {
    name: (collection, id) => `${collection}/${id}`,
    async get(collection, id, transaction) {
      if (collection === PREVIEW_MEDIA_COLLECTION && this.failReads) throw new FirestoreFailure(503);
      return (transaction ?? docs).get(this.name(collection, id)) ?? null;
    },
    async transact(callback) {
      for (;;) {
        const revision = this.revision ?? 0;
        const tx = new Map(docs);
        const { result, writes } = await callback(tx);
        const nextState = writes[0]?.update.fields.state?.stringValue;
        if (nextState === 'pending') this.beforeReservationCommit?.(tx);
        if (revision !== (this.revision ?? 0)) continue;
        for (const { update, currentDocument } of writes) {
          if (currentDocument?.exists === false) assert.equal(docs.has(update.name), false);
          if (currentDocument?.updateTime) assert.equal(docs.get(update.name).updateTime, currentDocument.updateTime);
          this.revision = (this.revision ?? 0) + 1;
          docs.set(update.name, { ...update, updateTime: String(this.revision) });
        }
        if (nextState && this.loseCommit === nextState) {
          this.loseCommit = null;
          throw new FirestoreFailure(503);
        }
        return result;
      }
    },
  };
  const bytes = {
    reads: 0, writes: 0, removals: 0,
    async write(id, data, checksum) {
      this.writes++;
      await this.beforeWrite?.();
      const prior = blobs.get(id);
      if (prior && (!prior.data || prior.checksum !== checksum)) throw new HttpError(409, 'MEDIA_STORAGE_CONFLICT', 'collision');
      if (!prior) blobs.set(id, { data: data.slice(0), checksum });
      if (this.loseWrite) {
        this.loseWrite = false;
        throw new Error('lost write response');
      }
    },
    async read(id) {
      this.reads++;
      await this.beforeRead?.();
      const value = blobs.get(id);
      return value?.data ? value : null;
    },
    async remove(id, checksum) {
      this.removals++;
      const prior = blobs.get(id);
      if (prior && prior.checksum !== checksum) throw new HttpError(409, 'MEDIA_STORAGE_CONFLICT', 'collision');
      blobs.set(id, { data: null, checksum });
      if (this.loseRemove) {
        this.loseRemove = false;
        throw new Error('lost remove response');
      }
    },
  };
  const accounts = firestoreAccounts(db);
  const metadata = previewMediaMetadata(db);
  const owner = identity('owner');
  const other = identity('other');
  for (const actor of [owner, other]) {
    await accounts.enroll(actor.uid, actor.email, () => ({ name: actor.uid, phone: '', studentId: '', provider: 'LOCAL' }));
  }
  docs.get('users/2').fields.role = { stringValue: 'ADMIN' };
  const request = async (method, path, actor, options) => {
    try {
      return await handlePreviewMedia(new Request(`https://preview.example.test${path}`, { method, ...options }), path,
        accounts, metadata, bytes, async () => {
          if (!actor) throw new HttpError(401, 'UNAUTHORIZED', 'no token');
          return actor;
        });
    } catch (error) {
      return failure(error instanceof HttpError ? error : new HttpError(503, 'SERVICE_UNAVAILABLE', 'unavailable'));
    }
  };
  function upload({ actor = owner, image = png, key = 'upload-key', purpose, headerKey } = {}) {
    const form = new FormData();
    form.set('image', new File([image], 'file.html', { type: 'text/html' }));
    if (key !== null) form.set('client_request_id', key);
    if (purpose !== undefined) form.set('purpose', purpose);
    return request('POST', route, actor, { body: form, headers: headerKey === undefined ? {} : { 'Idempotency-Key': headerKey } });
  }
  return { blobs, bytes, db, docs, metadata, other, owner, request, upload };
}

async function expect(response, status, code) {
  const res = await response;
  assert.equal(res.status, status, res.status === status ? undefined : await res.clone().text());
  if (code) assert.equal((await res.clone().json()).error, code);
  return res;
}

async function uploaded(response) {
  const res = await expect(response, 201);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.match(res.headers.get('vary'), /Authorization/i);
  return (await res.json()).data;
}

test('upload reservation rechecks the same owner session in its transaction after archive or revocation', async () => {
  for (const patch of [{ deleted_at: { stringValue: '2026-01-01T00:00:00Z' } }, { auth_revoked_at: { integerValue: '100' } }]) {
    const { bytes, db, docs, upload } = await fixture();
    const readsByTx = new Map();
    const get = db.get;
    db.get = async function (collection, id, tx) {
      if (tx) {
        const reads = readsByTx.get(tx) ?? [];
        reads.push([collection, id]);
        readsByTx.set(tx, reads);
      }
      return get.call(this, collection, id, tx);
    };
    db.beforeReservationCommit = tx => {
      db.beforeReservationCommit = null;
      const reads = readsByTx.get(tx);
      assert.ok(reads.some(([collection]) => collection === 'account_uids'));
      assert.ok(reads.some(([collection, id]) => collection === 'users' && id === '1'));
      const account = docs.get('users/1');
      docs.set('users/1', { ...account, fields: { ...account.fields, ...patch } });
      db.revision++;
    };
    await expect(upload(), 401, 'INVALID_SESSION');
    assert.equal(docs.has(`${PREVIEW_MEDIA_COLLECTION}/${uploadId(1, 'upload-key')}`), false);
    assert.equal(bytes.writes, 0);
  }
});

test('preview media uses owner-only authority and raw JPEG/PNG/WebP evidence bytes', async () => {
  const { bytes, db, docs, metadata, other, owner, request, upload } = await fixture();
  await expect(upload({ actor: null }), 401, 'UNAUTHORIZED');
  await expect(upload({ actor: identity('unregistered') }), 404, 'PROFILE_NOT_REGISTERED');
  for (const [type, image] of Object.entries(images)) {
    const key = `evidence:${type.split('/')[1]}`;
    const result = await uploaded(upload({ image, purpose: 'evidence', key }));
    assert.deepEqual(result, { id: uploadId(1, key), url: `${route}/${uploadId(1, key)}`, content_type: type, size: image.length });
    const stored = await metadata.get(result.id);
    assert.equal(stored.ownerId, 1);
    assert.equal(stored.purpose, 'evidence');
    assert.equal(stored.state, 'ready');
    assert.equal(stored.sha256, hash(image));
    assert.equal((await db.get(PREVIEW_MEDIA_COLLECTION, result.id)).fields.owner_id.integerValue, '1');
    const reads = bytes.reads;
    await expect(request('GET', result.url, null), 401);
    await expect(request('GET', result.url, other), 404);
    await expect(request('DELETE', result.url, other), 404);
    await expect(request('GET', result.url, { ...owner, email: other.email }), 401, 'INVALID_SESSION');
    assert.equal(bytes.reads, reads);
    assert.equal(bytes.removals, 0);
    const resultBytes = await expect(request('GET', result.url, owner), 200);
    assert.equal(resultBytes.headers.get('content-type'), type);
    assert.equal(resultBytes.headers.get('content-length'), String(image.length));
    assert.equal(resultBytes.headers.get('cache-control'), 'private, no-store');
    assert.equal(resultBytes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await resultBytes.arrayBuffer()), image);
  }
  docs.get('users/1').fields.auth_revoked_at = { integerValue: String(owner.authenticatedAt) };
  await expect(upload(), 401, 'INVALID_SESSION');
  await expect(request('DELETE', `${route}/${uploadId(1, 'evidence:png')}`, owner), 401, 'INVALID_SESSION');
});

test('preview upload framing, size, purpose and idempotency validation', async () => {
  const { bytes, owner, other, request, upload } = await fixture();
  for (const image of [png.subarray(0, 32), Buffer.concat([png, Buffer.from('<svg/>')]),
    Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'binary'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    Buffer.from('<svg/>')]) await expect(upload({ image }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  await expect(upload({ image: Buffer.alloc(0) }), 413);
  await expect(upload({ image: Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES + 1) }), 413);
  await expect(upload({ purpose: 'public' }), 400);
  await expect(upload({ key: 'invalid key' }), 400, 'INVALID_IDEMPOTENCY_KEY');
  await expect(upload({ key: 'body', headerKey: 'header' }), 400, 'INVALID_IDEMPOTENCY_KEY');
  let canceled = false;
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MAX_PREVIEW_IMAGE_BYTES + 16_385)); },
    cancel() { canceled = true; } });
  await expect(request('POST', route, owner, { body, duplex: 'half', headers: {
    'Content-Type': 'multipart/form-data; boundary=test', 'Content-Length': '6',
  } }), 413);
  assert.equal(canceled, true);
  assert.equal(bytes.writes, 0);

  // Add a valid CRC-protected ancillary chunk without altering image pixels.
  const payloadSize = MAX_PREVIEW_IMAGE_BYTES - png.length - 12;
  const chunk = Buffer.alloc(payloadSize + 12);
  chunk.writeUInt32BE(payloadSize, 0);
  chunk.write('prIv', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const max = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
  assert.equal((await uploaded(upload({ image: max, key: 'max', purpose: 'evidence' }))).size, MAX_PREVIEW_IMAGE_BYTES);
  await expect(upload({ image: max, key: 'max-avatar', purpose: 'avatar' }), 422, 'INVALID_AVATAR_IMAGE');

  const result = await uploaded(upload());
  assert.deepEqual(await uploaded(upload()), result);
  assert.notEqual((await uploaded(upload({ actor: other }))).id, result.id);
  await expect(upload({ purpose: 'avatar' }), 409, 'IDEMPOTENCY_CONFLICT');
  await expect(upload({ image: images['image/webp'] }), 409, 'IDEMPOTENCY_CONFLICT');
  const avatar = await uploaded(upload({ purpose: 'avatar', key: 'avatar' }));
  await expect(request('GET', avatar.url, other), 404);
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('only the current avatar can be linked or displayed publicly; evidence and other owners are excluded', async () => {
  const { db, docs, owner, other, request, upload } = await fixture();
  const accounts = firestoreAccounts(db);
  const avatar = await uploaded(upload({ purpose: 'avatar', key: 'avatar-link-a' }));
  const replacement = await uploaded(upload({ purpose: 'avatar', key: 'avatar-link-b' }));
  const evidence = await uploaded(upload({ purpose: 'evidence', key: 'not-avatar' }));
  await assert.rejects(changeFirestoreProfile(accounts, other, { avatar_media_id: avatar.id }), { code: 'INVALID_AVATAR_MEDIA' });
  await assert.rejects(changeFirestoreProfile(accounts, owner, { avatar_media_id: evidence.id }), { code: 'INVALID_AVATAR_MEDIA' });
  await expect(request('GET', avatar.url, null), 401);
  const profile = await changeFirestoreProfile(accounts, owner, { avatar_media_id: avatar.id });
  assert.equal(profile.avatar_url, avatar.url);
  await expect(request('GET', avatar.url, null), 200);
  await expect(request('DELETE', avatar.url, owner), 409, 'MEDIA_IN_USE');
  await changeFirestoreProfile(accounts, owner, { avatar_media_id: replacement.id });
  await expect(request('GET', avatar.url, null), 401);
  await expect(request('GET', replacement.url, null), 200);
  docs.get('users/1').fields.status = { stringValue: 'BANNED' };
  await expect(request('GET', replacement.url, null), 401);
  await expect(request('GET', evidence.url, null), 401);
});

test('an account revoked during a byte read cannot receive private evidence', async () => {
  const { bytes, docs, owner, request, upload } = await fixture();
  const evidence = await uploaded(upload({ purpose: 'evidence' }));
  bytes.beforeRead = async () => { docs.get('users/1').fields.auth_revoked_at = { integerValue: String(owner.authenticatedAt) }; };
  await expect(request('GET', evidence.url, owner), 401, 'INVALID_SESSION');
});

test('preview avatar deletion consults the owner profile before changing state', async () => {
  const { bytes, docs, metadata, owner, request, upload } = await fixture();
  const { id, url } = await uploaded(upload({ purpose: 'avatar' }));
  docs.get('users/1').fields.avatar_media_id = { stringValue: id };
  await expect(request('DELETE', url, owner), 409, 'MEDIA_IN_USE');
  assert.equal((await metadata.get(id)).state, 'ready');
  assert.equal(bytes.removals, 0);
  docs.get('users/1').fields.avatar_media_id = { nullValue: null };
  await expect(request('DELETE', url, owner), 200);
  assert.equal((await metadata.get(id)).state, 'deleted');
});

test('cleanup compares live age and owner and never takes a linked image or current avatar', async () => {
  const { db, docs, metadata, owner, upload } = await fixture();
  const general = await uploaded(upload({ key: 'cleanup-general' }));
  const orphan = await uploaded(upload({ key: 'cleanup-orphan', purpose: 'evidence' }));
  const avatar = await uploaded(upload({ key: 'cleanup-avatar', purpose: 'avatar' }));
  const old = { stringValue: '2024-01-01T00:00:00.000Z' };
  const cutoffs = { ready: '2025-01-01T00:00:00.000Z' };
  assert.equal(await metadata.beginAbandonedCleanup(orphan.id, 1, cutoffs), null);
  for (const img of [general, orphan, avatar]) Object.assign(docs.get(db.name(PREVIEW_MEDIA_COLLECTION, img.id)).fields,
    { created_at: old, updated_at: old });
  await db.transact(async tx => ({ result: null, writes: [await metadata.prepareLink(general.id, 1, 'general', 'item', 42, tx)] }));
  await changeFirestoreProfile(firestoreAccounts(db), owner, { avatar_media_id: avatar.id });
  assert.equal(await metadata.beginAbandonedCleanup(general.id, 1, cutoffs), null);
  assert.equal(await metadata.beginAbandonedCleanup(avatar.id, 1, cutoffs), null);
  assert.equal(await metadata.beginAbandonedCleanup(orphan.id, 2, cutoffs), null);
  assert.equal((await metadata.beginAbandonedCleanup(orphan.id, 1, cutoffs)).state, 'deleting');
});

test('preview media reconciles uncertain writes and deletes, keeping non-ready data private', async () => {
  const { blobs, bytes, db, metadata, owner, request, upload } = await fixture();
  const id = uploadId(1, 'upload-key');
  const url = `${route}/${id}`;
  db.loseCommit = 'pending';
  await expect(upload(), 503);
  assert.equal((await metadata.get(id)).state, 'pending');
  assert.equal(bytes.writes, 0);
  bytes.loseWrite = true;
  await expect(upload(), 503);
  assert.ok(blobs.get(id).data);
  assert.equal((await metadata.get(id)).state, 'pending');
  await expect(request('GET', url, owner), 404);
  db.loseCommit = 'ready';
  await expect(upload(), 503);
  assert.equal((await metadata.get(id)).state, 'ready');
  assert.equal((await uploaded(upload())).id, id);

  db.loseCommit = 'deleting';
  await expect(request('DELETE', url, owner), 503);
  assert.equal((await metadata.get(id)).state, 'deleting');
  assert.equal(bytes.removals, 0);
  await expect(request('GET', url, owner), 404);
  await expect(upload(), 409, 'UPLOAD_DELETED');
  bytes.loseRemove = true;
  await expect(request('DELETE', url, owner), 503);
  assert.equal(blobs.get(id).data, null);
  assert.equal((await metadata.get(id)).state, 'deleting');
  db.loseCommit = 'deleted';
  await expect(request('DELETE', url, owner), 503);
  assert.equal((await metadata.get(id)).state, 'deleted');
  await expect(request('DELETE', url, owner), 200);
  await expect(upload(), 409, 'UPLOAD_DELETED');
});

test('a delete races a pending writer or in-flight download without resurrecting or exposing bytes', async () => {
  const { blobs, bytes, metadata, owner, request, upload } = await fixture();
  const id = uploadId(1, 'upload-key');
  const url = `${route}/${id}`;
  const writer = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  bytes.beforeWrite = () => { writer.resolve(); return unblock.promise; };
  const inFlightUpload = upload();
  await writer.promise;
  assert.equal((await metadata.get(id)).state, 'pending');
  await expect(request('DELETE', url, owner), 200);
  unblock.resolve();
  await expect(inFlightUpload, 409, 'MEDIA_STORAGE_CONFLICT');
  assert.equal((await metadata.get(id)).state, 'deleted');
  assert.equal(blobs.get(id).data, null);

  const ready = await uploaded(upload({ key: 'download' }));
  const read = bytes.read.bind(bytes);
  bytes.read = async readId => {
    const result = await read(readId);
    await expect(request('DELETE', ready.url, owner), 200);
    return result;
  };
  await expect(request('GET', ready.url, owner), 404);
});

test('preview media fails closed on corrupt blobs, metadata and Firestore outages', async () => {
  const { blobs, bytes, db, docs, owner, request, upload } = await fixture();
  const result = await uploaded(upload());
  const matchingMetadata = blobs.get(result.id);
  blobs.set(result.id, { ...matchingMetadata, data: new Uint8Array(png.length).buffer });
  await expect(request('GET', result.url, owner), 503, 'MEDIA_UNAVAILABLE');
  await expect(upload(), 503, 'MEDIA_UNAVAILABLE');
  blobs.delete(result.id);
  await expect(request('GET', result.url, owner), 503, 'MEDIA_UNAVAILABLE');
  blobs.set(result.id, matchingMetadata);
  const reads = bytes.reads;
  db.failReads = true;
  await expect(request('GET', result.url, owner), 503);
  await expect(request('DELETE', result.url, owner), 503);
  await expect(upload({ key: 'new' }), 503);
  db.failReads = false;
  docs.get(`${PREVIEW_MEDIA_COLLECTION}/${result.id}`).fields.purpose = { stringValue: 'public' };
  await expect(request('GET', result.url, owner), 503);
  await expect(request('DELETE', result.url, owner), 503);
  assert.equal(bytes.reads, reads);
  assert.equal(bytes.removals, 0);
  assert.equal(bytes.writes, 1);
});
