import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { firebaseDemoAuth, provisionDemo } from './provision-demo.mjs';
import { accountIdentityKey, firestoreAccounts } from '../../worker/src/repositories/firestore-accounts.ts';
import { createFirestore } from '../../worker/src/repositories/firestore.ts';

const project = 'unifind-dev';
const password = randomUUID();
const apiKey = `preview_${randomUUID()}`;
const dbBase = `projects/${project}/databases/(default)/documents`;
const authBase = `/v1/projects/${project}`;
const emails = { USER: 'user@dntu.edu.vn', STAFF: 'staff@dntu.edu.vn', ADMIN: 'admin@dntu.edu.vn' };
const token = 'operator-access-token';
const verificationToken = 'test-id-token';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const text = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const reply = (body, status = 200) => Response.json(body, { status });
const authRow = (email, localId) => ({ email, localId, emailVerified: true, createdAt: '1700000000000',
  passwordUpdatedAt: 1700000000000, providerUserInfo: [{ providerId: 'password', email }] });

function harness() {
  const documents = new Map(), identities = new Map(), events = [], dbMutations = [];
  const controls = { wrongProject: false, duplicateEmails: false, loseCreateReply: false, loseEnrollmentReply: false, allowPassword: true };
  let version = 0, proof;
  const docName = (collection, id) => `${dbBase}/${collection}/${id}`;
  const addDocument = (collection, id, fields) => {
    const name = docName(collection, id);
    documents.set(name, { name, fields, updateTime: new Date(1700000000000 + ++version).toISOString() });
  };
  const db = createFirestore({ projectId: project, privateKey, serviceAccountEmail: `test@${project}.iam.gserviceaccount.com` }, async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(init.redirect, 'manual');
      return reply({ access_token: token, expires_in: 3600, token_type: 'Bearer' });
    }
    const prefix = `https://firestore.googleapis.com/v1/${dbBase}`;
    assert.ok(url.startsWith(prefix));
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    const path = url.slice(prefix.length), body = init.body && JSON.parse(init.body);
    if (!body) {
      const doc = documents.get(`${dbBase}${path}`);
      return doc ? reply(doc) : reply({}, 404);
    }
    if (path === ':beginTransaction') return reply({ transaction: 'tx' });
    assert.equal(body.transaction, 'tx');
    if (path === ':rollback') return reply({});
    if (path === ':batchGet') return reply(body.documents.map(name => documents.has(name) ? { found: documents.get(name) } : { missing: name }));
    if (path === ':runQuery') {
      const { from: [{ collectionId }], where: { fieldFilter }, limit } = body.structuredQuery;
      assert.equal(collectionId, 'users');
      assert.equal(fieldFilter.op, 'EQUAL');
      const rows = [...documents.values()].filter(doc => doc.name.startsWith(`${dbBase}/${collectionId}/`) &&
        doc.fields[fieldFilter.field.fieldPath]?.stringValue === fieldFilter.value.stringValue).slice(0, limit);
      return reply(rows.length ? rows.map(document => ({ document })) : [{ readTime: new Date().toISOString() }]);
    }
    assert.equal(path, ':commit');
    for (const { update, currentDocument } of body.writes) {
      const prev = documents.get(update.name);
      if (prev) assert.equal(prev.updateTime, currentDocument.updateTime);
      else assert.deepEqual(currentDocument, { exists: false });
    }
    for (const { update } of body.writes) addDocument(...update.name.slice(dbBase.length + 1).split('/'), update.fields);
    if (body.writes.length) dbMutations.push(body.writes.map(write => write.update.name.slice(dbBase.length + 1)));
    if (controls.loseEnrollmentReply && body.writes.some(write => write.update.name.startsWith(`${dbBase}/users/`))) {
      controls.loseEnrollmentReply = false;
      return reply({}, 503);
    }
    return reply({});
  });
  const auth = firebaseDemoAuth(token, apiKey, async (url, init) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://identitytoolkit.googleapis.com');
    assert.equal(init.redirect, 'error');
    const body = init.body && JSON.parse(init.body);
    if (target.pathname === '/v1/accounts:signInWithPassword') {
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(target.searchParams.get('key'), apiKey);
      assert.equal(body.password, password);
      events.push({ proof: body.email });
      if (!controls.allowPassword) return reply({ error: { message: password } }, 400);
      proof = [...identities.values()].find(user => user.email === body.email);
      return reply({ idToken: verificationToken });
    }
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    assert.equal(target.search, '');
    if (target.pathname === `/admin/v2/projects/${project}/config`) {
      return reply({ name: `projects/${controls.wrongProject ? 'other-project' : project}/config`,
        signIn: { email: { enabled: true, passwordRequired: true }, allowDuplicateEmails: controls.duplicateEmails },
        client: { apiKey: controls.configApiKey ?? apiKey } });
    }
    if (target.pathname === `${authBase}/accounts:lookup`) {
      const [[field, [value]]] = Object.entries(body);
      assert.deepEqual(body, { [field]: [value] });
      assert.ok(['email', 'localId'].includes(field));
      events.push({ lookup: field, value });
      return reply({ users: [...identities.values()].filter(user => user[field] === value) });
    }
    assert.equal(target.pathname, `${authBase}/accounts`);
    assert.equal(body.password, password);
    assert.equal(body.emailVerified, true);
    assert.equal(body.disabled, false);
    assert.ok(!identities.has(body.localId));
    assert.ok(![...identities.values()].some(user => user.email === body.email));
    identities.set(body.localId, authRow(body.email, body.localId));
    events.push({ created: body.email });
    if (controls.loseCreateReply) {
      controls.loseCreateReply = false;
      return reply({ error: { message: password } }, 503);
    }
    return reply({ localId: body.localId });
  }, async (request, actualProject) => {
    assert.equal(actualProject, project);
    assert.equal(request.headers.get('authorization'), `Bearer ${verificationToken}`);
    return { uid: controls.proofUid ?? proof.localId, email: proof.email, provider: 'password', emailVerified: true,
      authenticatedAt: Math.floor(Date.now() / 1000) };
  });
  const run = adopt => provisionDemo({ db, auth, password, adopt });
  return { db, run, documents, identities, dbMutations, events, controls, addDocument };
}

const creates = h => h.events.filter(event => event.created).map(event => event.created);
const proofs = h => h.events.filter(event => event.proof).map(event => event.proof);

test('fresh provisioning enrolls all three real account shapes and audits configured roles; rerun is a no-op', async () => {
  const h = harness();
  h.addDocument('counters', 'users', { last_id: int(14) });
  assert.deepEqual(await h.run(), { enrolled: 3, kept: 0 });
  assert.deepEqual(creates(h), Object.values(emails));
  assert.deepEqual(proofs(h), []);
  assert.equal(h.dbMutations.length, 2, 'reservations and enrollment are separate atomic commits');
  assert.deepEqual(h.dbMutations[0], ['system/preview_demo_user', 'system/preview_demo_staff', 'system/preview_demo_admin']);
  assert.equal(h.dbMutations[1].length, 13);
  for (const [i, [role, email]] of Object.entries(emails).entries()) {
    const id = i + 15;
    const identity = [...h.identities.values()].find(user => user.email === email);
    const account = await firestoreAccounts(h.db).byFirebaseUid(identity.localId);
    assert.equal(account.id, id);
    assert.equal(account.role, role);
    assert.equal(account.email, email);
    assert.equal(account.status, 'ACTIVE');
    assert.equal(account.auth_provider, 'LOCAL');
    assert.equal(account.last_login_at, null);
    const log = await h.db.get('audit_logs', `preview_demo_${role.toLowerCase()}`);
    assert.deepEqual(log.fields.target_id, int(id));
    assert.deepEqual(log.fields.role, text(role));
    assert.deepEqual(log.fields.action, text('PREVIEW_DEMO_ENROLL'));
    assert.deepEqual(log.fields.source, text('created'));
  }
  assert.deepEqual((await h.db.get('counters', 'users')).fields.last_id, int(17));
  assert.deepEqual(await h.run(), { enrolled: 0, kept: 3 });
  assert.deepEqual(creates(h), Object.values(emails));
  assert.deepEqual(proofs(h), []);
  assert.equal(h.dbMutations.length, 2);
});

test('ambiguous Auth create and Firestore commit replies recover without resetting or duplicate enrollments', async () => {
  const h = harness();
  h.controls.loseCreateReply = true;
  await assert.rejects(h.run(), error => /Auth creation failed/.test(error.message) && !error.message.includes(password));
  assert.deepEqual(creates(h), [emails.USER]);
  assert.equal(h.dbMutations.length, 1);
  assert.equal(h.identities.size, 1);
  const uid = [...h.identities.keys()][0];
  h.controls.loseEnrollmentReply = true;
  await assert.rejects(h.run(), /Firestore request failed/);
  assert.deepEqual(proofs(h), [emails.USER]);
  assert.deepEqual(await h.run(), { enrolled: 0, kept: 3 });
  assert.deepEqual(creates(h), Object.values(emails));
  assert.ok(h.identities.has(uid));
  assert.equal(h.dbMutations.length, 2);
});

test('unknown UID, wrong UID, incorrect password and wrong proof UID never adopt or create', async () => {
  const h = harness();
  const uid = 'independently-known-existing-staff-uid';
  const adopt = new Map([[emails.STAFF, uid]]);
  h.identities.set(uid, authRow(emails.STAFF, uid));
  await assert.rejects(h.run(), /requires explicit adoption/);
  await assert.rejects(h.run(new Map([[emails.STAFF, 'wrong-existing-uid']])), /not an exact/);
  h.controls.allowPassword = false;
  await assert.rejects(h.run(adopt), error => /password proof failed/.test(error.message) && !error.message.includes(password));
  h.controls.allowPassword = true;
  h.controls.proofUid = 'another-uid';
  await assert.rejects(h.run(adopt), /did not prove the exact/);
  h.controls.proofUid = undefined;
  h.controls.configApiKey = `wrong_${randomUUID()}`;
  await assert.rejects(h.run(adopt), /exact unifind-dev Auth config API key/);
  assert.deepEqual(creates(h), []);
  assert.deepEqual(h.dbMutations, []);
  assert.deepEqual(proofs(h), [emails.STAFF, emails.STAFF]);
  h.controls.configApiKey = undefined;
  assert.deepEqual(await h.run(adopt), { enrolled: 3, kept: 0 });
  assert.deepEqual(creates(h), [emails.USER, emails.ADMIN]);
  assert.deepEqual((await h.db.get('audit_logs', 'preview_demo_staff')).fields.source, text('adopted'));
  assert.deepEqual(await h.run(), { enrolled: 0, kept: 3 });
});

test('duplicate email or unsafe Auth metadata blocks the entire batch', async () => {
  for (const change of [
    row => ({ ...row, disabled: true }),
    row => ({ ...row, emailVerified: false }),
    row => ({ ...row, providerUserInfo: [...row.providerUserInfo, { providerId: 'google.com', email: row.email }] }),
    row => ({ ...row, mfaInfo: [{ mfaEnrollmentId: 'factor' }] }),
    row => ({ ...row, customAttributes: '{"staff":true}' }),
    row => ({ ...row, tenantId: 'wrong-tenant' }),
  ]) {
    const h = harness();
    const uid = 'existing-admin-uid';
    h.identities.set(uid, change(authRow(emails.ADMIN, uid)));
    await assert.rejects(h.run(new Map([[emails.ADMIN, uid]])), /password-only demo account/);
    assert.deepEqual(creates(h), []);
    assert.deepEqual(h.dbMutations, []);
  }
  const h = harness();
  for (const uid of ['existing-admin-uid', 'second-admin-uid']) h.identities.set(uid, authRow(emails.ADMIN, uid));
  await assert.rejects(h.run(new Map([[emails.ADMIN, 'existing-admin-uid']])), /ambiguous/);
  assert.deepEqual(h.dbMutations, []);
});

test('app profile/reservation conflicts and stale counters fail before Auth writes or password proof', async () => {
  const uid = 'existing-admin-uid';
  for (const [collection, key, fields, error] of [
    ['account_emails', await accountIdentityKey(emails.ADMIN), { user_id: int(20), retired: { booleanValue: true } }, /reserved identity/],
    ['account_uids', await accountIdentityKey(uid), { user_id: int(20) }, /reserved identity/],
    ['users', '20', { email: text(emails.ADMIN), firebase_uid: text(uid), role: text('USER') }, /existing UniFind account/],
    ['users', '1', { email: text('other@example.test') }, /counter would reuse/],
  ]) {
    const h = harness();
    h.identities.set(uid, authRow(emails.ADMIN, uid));
    h.addDocument(collection, key, fields);
    await assert.rejects(h.run(new Map([[emails.ADMIN, uid]])), error);
    assert.deepEqual(creates(h), []);
    assert.deepEqual(proofs(h), []);
    assert.deepEqual(h.dbMutations, []);
  }
});

test('completed seed refuses Auth re-creation, credential changes, or overwritten app roles', async () => {
  for (const tamper of [
    (h, uid) => h.identities.delete(uid),
    (h, uid) => { h.identities.get(uid).createdAt = '1700000000999'; },
    (h, uid) => { h.identities.get(uid).passwordUpdatedAt++; },
    h => { h.documents.get(`${dbBase}/users/3`).fields.role = text('USER'); },
  ]) {
    const h = harness();
    await h.run();
    tamper(h, [...h.identities.values()].find(user => user.email === emails.ADMIN).localId);
    await assert.rejects(h.run(), /expected existing Auth account|account bindings no longer match|profile no longer matches/);
    assert.deepEqual(creates(h), Object.values(emails));
    assert.equal(h.dbMutations.length, 2);
  }
});

test('unsafe Auth project configuration aborts before looking up accounts', async () => {
  for (const guard of ['wrongProject', 'duplicateEmails']) {
    const h = harness();
    h.controls[guard] = true;
    await assert.rejects(h.run(), /Expected exact unifind-dev Auth configuration/);
    assert.deepEqual(h.events, []);
    assert.deepEqual(h.dbMutations, []);
  }
});

test('CLI defaults offline and rejects unsafe flags, both emulators, missing credentials and missing password', async () => {
  const file = fileURLToPath(new URL('./provision-demo.mjs', import.meta.url));
  const command = (args, env = {}) => promisify(execFile)(process.execPath, ['--experimental-transform-types', file, ...args], {
    env: { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: undefined, UNIFIND_PREVIEW_DEMO_PASSWORD: undefined,
      FIRESTORE_EMULATOR_HOST: undefined, FIREBASE_AUTH_EMULATOR_HOST: undefined, ...env },
  });
  assert.match((await command([], { FIREBASE_AUTH_EMULATOR_HOST: 'ignored', UNIFIND_PREVIEW_DEMO_PASSWORD: password })).stdout,
    /Dry run \(unifind-dev\).*No network requests made/);
  const apply = ['--project', project, '--apply'];
  for (const args of [['--apply'], ['--project', 'unifind-bf9cb', '--apply'], [...apply, '--adopt', 'other@example.test=uid'],
    [...apply, '--adopt'], [...apply, '--adopt', `${emails.USER}=uid`, '--adopt', `${emails.USER}=other-uid`]]) {
    await assert.rejects(command(args), { stderr: /Usage:/ });
  }
  for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) {
    await assert.rejects(command(apply, { [name]: '' }), { stderr: /Unset Firestore and Firebase Auth emulator/ });
  }
  await assert.rejects(command(apply), { stderr: /Set UNIFIND_PREVIEW_DEMO_PASSWORD/ });
  await assert.rejects(command(apply, { UNIFIND_PREVIEW_DEMO_PASSWORD: password }),
    error => /Check the target, external credentials/.test(error.stderr) && !error.stderr.includes(password));
});
