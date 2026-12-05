import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { generateKeyPair, SignJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { createWorker } from '../src/index.ts';
import { HttpError } from '../src/http.ts';
import { createFirestore } from '../src/repositories/firestore.ts';
import { promoteFirstAdmin } from '../src/repositories/firestore-admin-bootstrap.ts';
import { firestoreAccounts } from '../src/repositories/firestore-accounts.ts';
import { firebaseVerifier } from '../src/security/firebase.ts';

const project = 'demo-unifind';
const host = '127.0.0.1:8085';
const enabled = process.env.FIRESTORE_EMULATOR_HOST === host;
const env = {
  FIREBASE_PROJECT_ID: project, FIRESTORE_EMULATOR_HOST: host, UNIFIND_STORAGE_MODE: 'firestore',
  get DB() { throw new Error('Firestore routes must not read or write D1'); },
};

const request = (route, token, method = 'GET', data) => new Request(`https://preview.example${route}`, {
  method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
  body: data === undefined ? undefined : JSON.stringify(data),
});

const catalogFixtureId = 800123;
async function ensureCatalogFixture(db) {
  await db.transact(async tx => {
    const writes = [];
    for (const [kind, key] of [['categories', 'slug'], ['locations', 'code']]) {
      if (!await db.get(kind, String(catalogFixtureId), tx)) writes.push({
        update: { name: db.name(kind, String(catalogFixtureId)), fields: {
          name: { stringValue: 'Route fixture' }, [key]: { stringValue: 'route-fixture' }, is_active: { booleanValue: true },
        } }, currentDocument: { exists: false },
      });
    }
    return { result: null, writes };
  });
}

test('locked Preview handles neither credentials nor storage', async () => {
  const worker = createWorker(() => assert.fail('Preview must not authenticate while locked'));
  const response = await worker.fetch(request('/api/v1/auth/me'), {
    get DB() { throw new Error('Preview must not hit D1'); },
    get FIREBASE_CLIENT_EMAIL() { throw new Error('Preview must not read Firestore secrets'); },
    UNIFIND_PREVIEW_DISABLED: 'true', UNIFIND_STORAGE_MODE: 'firestore', FIREBASE_PROJECT_ID: project,
  });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /PREVIEW_NOT_READY/);
});

test('Firestore router validates Firebase-signature claims, persists profiles, and honors live account revocation', { skip: !enabled }, async () => {
  const pair = await generateKeyPair('RS256');
  const worker = createWorker(firebaseVerifier(async () => pair.publicKey));
  const uid = crypto.randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  const mint = (key, { audience = project, expires = timestamp + 300 } = {}) => new SignJWT({
    email: `${uid}@example.test`, email_verified: true, auth_time: timestamp, firebase: { sign_in_provider: 'google.com' },
  }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(`https://securetoken.google.com/${project}`)
    .setAudience(audience).setSubject(uid).setIssuedAt(timestamp).setExpirationTime(expires).sign(key);
  const token = await mint(pair.privateKey);
  const get = credentials => worker.fetch(request('/api/v1/auth/me', credentials), env);
  assert.equal((await get()).status, 401);
  for (const invalid of [await mint(pair.privateKey, { audience: 'other-project' }), await mint(pair.privateKey, { expires: timestamp - 1 }),
    await mint((await generateKeyPair('RS256')).privateKey)]) assert.equal((await get(invalid)).status, 401);
  assert.equal((await get(token)).status, 404);
  const registered = await worker.fetch(request('/api/v1/auth/register', token, 'POST', { name: 'Verified student', role: 'ADMIN', user_id: 999 }), env);
  assert.equal(registered.status, 201);
  const { data: { user } } = await registered.json();
  assert.equal(user.role, 'USER');
  assert.notEqual(user.id, 999);
  const current = await get(token);
  assert.equal(current.status, 200);
  assert.equal((await current.json()).data.id, user.id);
  const profile = await worker.fetch(request('/api/v1/users/profile', token, 'PUT', { name: 'Updated', role: 'ADMIN' }), env);
  assert.equal(profile.status, 200);
  assert.equal((await profile.json()).data.role, 'USER');
  assert.equal((await worker.fetch(request('/api/v1/admin/users', token), env)).status, 403);

  const db = createFirestore({ projectId: project, emulator: `http://${host}` });
  await db.transact(async transaction => {
    const row = await db.get('users', String(user.id), transaction);
    return { result: null, writes: [{ update: { name: row.name, fields: { ...row.fields,
      auth_revoked_at: { integerValue: String(timestamp) } } }, currentDocument: { updateTime: row.updateTime } }] };
  });
  assert.equal((await get(token)).status, 401);
});

test('first-admin bootstrap checks a live binding and writes role, revocation and audit only once', { skip: !enabled }, async () => {
  const db = createFirestore({ projectId: project, emulator: `http://${host}` });
  const accounts = firestoreAccounts(db);
  const uid = crypto.randomUUID();
  const identity = { uid, email: `${uid}@example.test`, emailVerified: true, provider: 'password', authenticatedAt: Math.floor(Date.now() / 1000) };
  await accounts.enroll(uid, identity.email, () => ({ name: 'First administrator', phone: '', studentId: '', provider: 'LOCAL' }));
  await assert.rejects(promoteFirstAdmin(db, { ...identity, emailVerified: false }, true), /verified email/);
  await assert.rejects(promoteFirstAdmin(db, { ...identity, email: 'different@example.test' }, true), /matching UniFind account/);
  assert.equal(await promoteFirstAdmin(db, identity, false), 'eligible');
  assert.equal((await accounts.byFirebaseUid(uid)).role, 'USER');
  assert.equal(await promoteFirstAdmin(db, identity, true), 'granted');
  const admin = await accounts.byFirebaseUid(uid);
  assert.equal(admin.role, 'ADMIN');
  assert.ok(admin.auth_revoked_at >= identity.authenticatedAt);
  assert.deepEqual((await db.get('audit_logs', 'bootstrap_admin')).fields.target_id, { integerValue: String(admin.id) });
  await assert.rejects(promoteFirstAdmin(db, identity, true), /already been used/);
});

test('Firestore catalog requests reach the emulator and unsupported mutations never fall back', { skip: !enabled }, async () => {
  const worker = createWorker();
  for (const collection of ['categories', 'locations']) {
    assert.equal((await worker.fetch(request(`/api/v1/${collection}`), env)).status, 200);
    assert.equal((await worker.fetch(request(`/api/v1/${collection}`, null, 'POST', { name: 'Unauthenticated' }), env)).status, 401);
  }
  assert.equal((await worker.fetch(request('/ready'), env)).status, 503);
});

test('Firestore routes chat sends, inbox and read receipts without touching legacy D1', { skip: !enabled }, async () => {
  const db = createFirestore({ projectId: project, emulator: `http://${host}` });
  const accounts = firestoreAccounts(db);
  const people = new Map();
  for (const name of ['owner', 'sender', 'outsider']) {
    const uid = crypto.randomUUID(), email = `${uid}@example.test`;
    const identity = { uid, email, emailVerified: true, provider: 'password', authenticatedAt: Math.floor(Date.now() / 1000) };
    await accounts.enroll(uid, email, () => ({ name, phone: '', studentId: '', provider: 'LOCAL' }));
    people.set(name, identity);
  }
  const owner = await accounts.byFirebaseUid(people.get('owner').uid);
  await ensureCatalogFixture(db);
  const worker = createWorker(async req => {
    const identity = people.get(req.headers.get('Authorization')?.slice(7));
    if (!identity) throw new HttpError(401, 'INVALID_SESSION', 'Missing token');
    return identity;
  });
  const item = await worker.fetch(request('/api/v1/items', 'owner', 'POST', {
    title: 'Chat fixture', type: 'FOUND', category_id: catalogFixtureId, location_id: catalogFixtureId,
  }), env);
  assert.equal(item.status, 201, await item.clone().text());
  const { data: { id: itemId } } = await item.json();
  const chat = (method, suffix, who, body) => worker.fetch(request(`/api/v1/chats${suffix}`, who, method, body), env);
  assert.equal((await chat('GET', '')).status, 401);
  const created = await chat('POST', '', 'sender', { item_id: itemId, recipient_id: owner.id });
  assert.equal(created.status, 200, await created.clone().text());
  const { data: { id } } = await created.json();
  assert.equal((await chat('GET', `/${id}`, 'outsider')).status, 403);
  const sent = await chat('POST', `/${id}/messages`, 'sender', { text: 'Found your card', client_message_id: 'message-1' });
  assert.equal(sent.status, 201, await sent.clone().text());
  const inbox = await chat('GET', '', 'owner');
  assert.equal(inbox.status, 200, await inbox.clone().text());
  assert.equal(inbox.headers.get('cache-control'), 'private, no-store');
  assert.equal((await inbox.json()).data.find(item => item.id === id).unread_count, 1);
  assert.equal((await chat('PUT', `/${id}/read`, 'owner', {})).status, 200);
  const detail = await chat('GET', `/${id}`, 'owner');
  assert.equal(detail.status, 200, await detail.clone().text());
  const { data } = await detail.json();
  assert.equal(data.unread_count, 0);
  assert.equal(data.messages[0].text, 'Found your card');
  assert.equal(data.messages[0].read, true);
  const input = { source_conversation_id: id, message_id: data.messages[0].id, client_message_id: 'forward-1' };
  const forward = await chat('POST', `/${id}/forward`, 'owner', input);
  assert.equal(forward.status, 201, await forward.clone().text());
  const { data: forwarded } = await forward.json();
  assert.equal(forwarded.forwarded, true);
  assert.equal(forwarded.text, data.messages[0].text);
  assert.equal((await (await chat('POST', `/${id}/forward`, 'owner', input)).json()).data.id, forwarded.id);
  assert.equal((await chat('POST', `/${id}/messages/${input.message_id}/recall`, 'sender', {})).status, 200);
  assert.equal((await (await chat('GET', `/${id}`, 'owner')).json()).data.messages.find(message => message.id === forwarded.id).text, '');
});

test('Firestore chatbot limits guest requests without touching legacy D1 or Gemini', { skip: !enabled }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:01Z') });
  const worker = createWorker();
  const status = await worker.fetch(request('/api/v1/chatbot/status'), env);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).data.configured, false);
  assert.equal((await worker.fetch(request('/api/v1/chatbot/status', 'invalid'), env)).status, 401);
  const message = () => worker.fetch(request('/api/v1/chatbot/message', null, 'POST', { message: 'Tôi làm mất thẻ sinh viên' }), env);
  for (let i = 0; i < 10; i++) {
    const response = await message();
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(typeof (await response.json()).data.reply, 'string');
  }
  assert.equal((await message()).status, 429);
});

test('media route combines real local D1 with Firestore metadata and isolates private evidence', { skip: !enabled }, async t => {
  const runtime = new Miniflare(convertV4MiniflareOptions({ modules: true,
    script: 'export default { fetch() { return new Response() } }', d1Databases: { MEDIA_DB: 'media-routing-test' } }));
  t.after(() => runtime.dispose());
  const d1 = await runtime.getD1Database('MEDIA_DB');
  const sql = readFileSync(new URL('../media-migrations/0001_media_blobs.sql', import.meta.url), 'utf8');
  await d1.batch(unstable_splitSqlQuery(sql).map(statement => d1.prepare(statement)));
  const actor = () => {
    const uid = crypto.randomUUID();
    return { uid, email: `${uid}@example.test`, emailVerified: true, provider: 'password', authenticatedAt: Math.floor(Date.now() / 1000) };
  };
  const owner = actor(), other = actor(), staff = actor();
  const db = createFirestore({ projectId: project, emulator: `http://${host}` });
  const accounts = firestoreAccounts(db);
  for (const person of [owner, other, staff]) await accounts.enroll(person.uid, person.email, () => ({ name: 'Media test', phone: '', studentId: '', provider: 'LOCAL' }));
  const staffAccount = await accounts.byFirebaseUid(staff.uid);
  await db.transact(async tx => {
    const row = await db.get('users', String(staffAccount.id), tx);
    return { result: null, writes: [{ update: { name: row.name, fields: { ...row.fields, role: { stringValue: 'STAFF' } } },
      currentDocument: { updateTime: row.updateTime } }] };
  });
  const target = Object.create(env, { MEDIA_DB: { value: d1 } });
  const worker = createWorker(async req => {
    const credential = req.headers.get('Authorization');
    if (!credential) throw new HttpError(401, 'INVALID_SESSION', 'Missing token');
    return credential === 'Bearer owner' ? owner : credential === 'Bearer staff' ? staff : other;
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFUlEQVR42mN0EhJkwAaYGHCAwSkBAFVXAHWvoTfpAAAAAElFTkSuQmCC', 'base64');
  const upload = (purpose, credential = 'owner') => {
    const data = new FormData();
    data.set('image', new File([png], 'test.png', { type: 'image/png' }));
    data.set('purpose', purpose);
    return worker.fetch(new Request('https://preview.example/api/v1/uploads', { method: 'POST', body: data,
      headers: { Authorization: `Bearer ${credential}`, 'Idempotency-Key': `upload-${purpose}` } }), target);
  };
  const uploaded = await upload('evidence');
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const { data: evidence } = await uploaded.json();
  assert.equal((await worker.fetch(request(evidence.url, 'other'), target)).status, 404);
  assert.equal((await worker.fetch(request(evidence.url), target)).status, 401);
  const read = await worker.fetch(request(evidence.url, 'owner'), target);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), png);
  await ensureCatalogFixture(db);
  const general = await upload('general');
  assert.equal(general.status, 201);
  const photo = (await general.json()).data;
  const input = { title: 'Thẻ sinh viên', type: 'LOST', category_id: catalogFixtureId, location_id: catalogFixtureId, client_request_id: 'article-1' };
  const api = (method, path, token, data) => worker.fetch(request(`/api/v1${path}`, token, method, data), target);
  const privateImage = await api('POST', '/items', 'owner', { ...input, images: [evidence.url] });
  assert.equal(privateImage.status, 400, await privateImage.text());
  const otherImage = await api('POST', '/items', 'other', { ...input, images: [photo.url] });
  assert.equal(otherImage.status, 400, await otherImage.text());
  assert.equal((await worker.fetch(request(photo.url), target)).status, 401);
  const posted = await api('POST', '/items', 'owner', { ...input, images: [photo.url] });
  assert.equal(posted.status, 201, await posted.clone().text());
  const article = (await posted.json()).data;
  assert.equal(article.images[0].image_url, photo.url);
  const own = await api('GET', '/items/user/me', 'owner');
  assert.equal(own.status, 200);
  assert.equal((await own.json()).data[0].id, article.id);
  assert.deepEqual((await (await api('GET', '/items/user/me', 'other')).json()).data, []);
  const replay = await api('POST', '/items', 'owner', { ...input, images: [photo.url] });
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).data.id, article.id);
  assert.equal((await api('GET', '/items/request/article-1', 'other')).status, 404);
  assert.equal((await api('GET', `/items/${article.id}/contact`)).status, 401);
  const contact = await api('GET', `/items/${article.id}/contact`, 'other');
  assert.equal(contact.status, 200);
  assert.equal(contact.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await contact.json()).data.email, owner.email);
  assert.equal((await api('PUT', `/items/${article.id}`, 'other', { title: 'Not allowed' })).status, 403);
  assert.equal((await api('PUT', `/items/${article.id}`, 'owner', { title: 'Thẻ sinh viên màu xanh' })).status, 200);
  assert.equal((await worker.fetch(request(photo.url), target)).status, 200);
  assert.equal((await worker.fetch(request(photo.url, 'owner', 'DELETE'), target)).status, 409);
  assert.equal((await api('DELETE', `/items/${article.id}`, 'owner')).status, 200);
  assert.equal((await api('GET', `/items/${article.id}`)).status, 404);
  assert.equal((await worker.fetch(request(photo.url), target)).status, 401);
  assert.equal((await worker.fetch(request(photo.url, 'owner', 'DELETE'), target)).status, 200);
  assert.equal((await worker.fetch(request(evidence.url, 'owner', 'DELETE'), target)).status, 200);
  assert.equal((await worker.fetch(request(evidence.url, 'owner'), target)).status, 404);
  assert.equal(await d1.prepare('SELECT used_bytes FROM preview_media_usage').first('used_bytes'), 0);
  const avatarResponse = await upload('avatar');
  assert.equal(avatarResponse.status, 201);
  const { data: avatar } = await avatarResponse.json();
  assert.equal((await worker.fetch(request('/api/v1/users/profile', 'owner', 'PUT', { avatar_media_id: avatar.id }), target)).status, 200);
  assert.equal((await worker.fetch(request(avatar.url), target)).status, 200);
  assert.equal((await worker.fetch(request(avatar.url, 'owner', 'DELETE'), target)).status, 409);

  const found = await api('POST', '/items', 'owner', { ...input, type: 'FOUND', client_request_id: 'article-2' });
  assert.equal(found.status, 201, await found.clone().text());
  const foundId = (await found.json()).data.id;
  const proof = (await (await upload('evidence', 'other')).json()).data;
  const claim = await api('POST', '/claims', 'other', { item_id: foundId, reason: 'Thẻ của tôi', evidences: [proof.url], client_request_id: 'claim-1' });
  assert.equal(claim.status, 201, await claim.clone().text());
  const claimId = (await claim.json()).data.id;
  assert.equal((await worker.fetch(request(proof.url), target)).status, 401);
  assert.equal((await worker.fetch(request(proof.url, 'owner'), target)).status, 404);
  assert.equal((await worker.fetch(request(proof.url, 'staff'), target)).status, 200);
  assert.equal((await worker.fetch(request(proof.url, 'other', 'DELETE'), target)).status, 409);
  assert.equal((await api('PUT', `/claims/${claimId}/approve`, 'other', {})).status, 403);
  const approval = await api('PUT', `/claims/${claimId}/approve`, 'staff', {});
  assert.equal(approval.status, 200, await approval.clone().text());
  const receiptPhoto = (await (await upload('evidence', 'staff')).json()).data;
  const handoverData = { evidence_images: [receiptPhoto.url], client_request_id: 'handover-1' };
  const handed = await api('POST', `/claims/${claimId}/handover`, 'staff', handoverData);
  assert.equal(handed.status, 200, await handed.clone().text());
  const record = (await handed.json()).data;
  assert.equal(record.item.status, 'RETURNED');
  assert.equal(record.claim.status, 'COMPLETED');
  assert.equal((await (await api('POST', `/claims/${claimId}/handover`, 'staff', handoverData)).json()).data.id, record.id);
  assert.equal((await worker.fetch(request(receiptPhoto.url, 'other'), target)).status, 200);
  assert.equal((await worker.fetch(request(receiptPhoto.url, 'owner'), target)).status, 404);
});
