import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudAccessToken, cloudCredentials } from './bootstrap-catalog.mjs';
import { accountIdentityKey } from '../../worker/src/repositories/firestore-accounts.ts';
import { createFirestore } from '../../worker/src/repositories/firestore.ts';
import { firebaseVerifier } from '../../worker/src/security/firebase.ts';

const project = 'unifind-dev';
const personas = [
  { role: 'USER', email: 'user@dntu.edu.vn', name: 'Demo Sinh viên' },
  { role: 'STAFF', email: 'staff@dntu.edu.vn', name: 'Demo Cán bộ' },
  { role: 'ADMIN', email: 'admin@dntu.edu.vn', name: 'Demo Quản trị' },
];
const action = 'PREVIEW_DEMO_ENROLL';
const usage = `Usage: node --experimental-transform-types scripts/firestore/provision-demo.mjs [--project unifind-dev --apply [--adopt <demo-email>=<known-uid>]...]
No arguments: offline dry run; no credentials, password, or network used.
Apply requires an external unifind-dev service account in GOOGLE_APPLICATION_CREDENTIALS, no emulators,
and UNIFIND_PREVIEW_DEMO_PASSWORD in the process environment. Enable Firebase Email/Password and one account per email.
Only these three synthetic demo accounts are in scope. Never use this to enroll real DNTU mailboxes.
Adoption and Auth-only recovery require UNIFIND_PREVIEW_FIREBASE_API_KEY from the target project to prove the password.
To adopt, supply the independently known UID; pre-existing UniFind profiles/reservations are never adopted or promoted.`;

class ProvisionError extends Error {}
const fail = message => { throw new ProvisionError(message); };
const conflict = (p, reason) => fail(`${p.email}: ${reason}`);
const uidPattern = /^[A-Za-z0-9_-]{1,128}$/;
const seedUidPattern = /^unifind-demo-[0-9a-f-]{36}$/;
const validUid = value => typeof value === 'string' && uidPattern.test(value);
const canonicalId = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value));
const stamp = () => ({ timestampValue: new Date().toISOString() });
const text = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const nil = { nullValue: null };
const marker = p => `preview_demo_${p.role.toLowerCase()}`;
const validPassword = password => typeof password === 'string' && password.length >= 6 && password.length <= 256;

export function firebaseDemoAuth(token, apiKey, transport = fetch, verify = firebaseVerifier()) {
  const origin = 'https://identitytoolkit.googleapis.com';
  const base = `${origin}/v1/projects/${project}`;
  let config;
  async function request(url, body, label, privileged = true) {
    try {
      const response = await transport(url, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', ...(privileged && { Authorization: `Bearer ${token}` }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result) || Object.hasOwn(result, 'error')) throw new Error();
      return result;
    } catch {
      // Neither upstream messages nor request bodies are safe to print.
      return fail(`Firebase Auth ${label} failed. Check the Preview project, IAM access, and account state.`);
    }
  }
  return {
    async assertProject() {
      config = await request(`${origin}/admin/v2/projects/${project}/config`, undefined, 'configuration read');
      if (config.name !== `projects/${project}/config` || config.signIn?.email?.enabled !== true ||
          config.signIn.email.passwordRequired !== true || ![undefined, false].includes(config.signIn.allowDuplicateEmails)) {
        fail('Expected exact unifind-dev Auth configuration with Email/Password and one account per email.');
      }
    },
    async lookup(field, value) {
      if (!['email', 'localId'].includes(field)) fail('Invalid Firebase Auth lookup field.');
      const result = await request(`${base}/accounts:lookup`, { [field]: [value] }, 'lookup');
      const users = result.users === undefined ? [] : result.users;
      if (!Array.isArray(users) || users.length > 1 || (users.length === 1 && users[0]?.[field] !== value)) {
        fail('Firebase Auth lookup returned an ambiguous or mismatched identity.');
      }
      return users[0] ?? null;
    },
    async create(p, password) {
      const result = await request(`${base}/accounts`, {
        localId: p.uid, email: p.email, password, emailVerified: true, disabled: false, displayName: p.name,
      }, 'creation');
      if (result.localId !== p.uid) conflict(p, 'Auth creation could not be corroborated; keep the reservation and retry.');
    },
    async prove(p, password) {
      if (!/^[A-Za-z0-9_-]{30,120}$/.test(apiKey ?? '') || config?.client?.apiKey !== apiKey) {
        fail('Set UNIFIND_PREVIEW_FIREBASE_API_KEY to the exact unifind-dev Auth config API key for adoption or recovery.');
      }
      const url = new URL(`${origin}/v1/accounts:signInWithPassword`);
      url.searchParams.set('key', apiKey);
      const result = await request(url.href, { email: p.email, password, returnSecureToken: true }, 'password proof', false);
      let identity;
      try {
        if (typeof result.idToken !== 'string' || result.idToken.length > 8192) throw new Error();
        identity = await verify(new Request('https://local.invalid/', { headers: { Authorization: `Bearer ${result.idToken}` } }), project);
      } catch {
        conflict(p, 'the supplied password did not produce a verifiable Preview identity.');
      }
      const now = Math.floor(Date.now() / 1000);
      if (identity?.uid !== p.uid || identity.email !== p.email || identity.emailVerified !== true ||
          identity.provider !== 'password' || !Number.isSafeInteger(identity.authenticatedAt) ||
          identity.authenticatedAt > now || identity.authenticatedAt < now - 120) {
        conflict(p, 'the supplied password did not prove the exact verified Preview identity.');
      }
    },
  };
}

function authSnapshot(p, user) {
  const providers = user?.providerUserInfo === undefined ? [] : user.providerUserInfo;
  const updated = user?.passwordUpdatedAt;
  const passwordUpdated = typeof updated === 'number' || typeof updated === 'string' ? String(updated) : '';
  if (updated !== undefined && (!canonicalId(passwordUpdated) || passwordUpdated === '0')) {
    conflict(p, 'Auth password metadata is invalid.');
  }
  // A local password can be recorded separately from federated provider data.
  const passwordOnly = Array.isArray(providers) && (providers.length === 0 ? passwordUpdated !== '' :
    providers.length === 1 && providers[0]?.providerId === 'password' && providers[0].email === p.email);
  if (!user || user.localId !== p.uid || user.email !== p.email || user.emailVerified !== true ||
      ![undefined, false].includes(user.disabled) || user.tenantId !== undefined || user.phoneNumber !== undefined ||
      ![undefined, '{}'].includes(user.customAttributes) ||
      (user.mfaInfo !== undefined && (!Array.isArray(user.mfaInfo) || user.mfaInfo.length !== 0)) ||
      !passwordOnly || !canonicalId(user.createdAt) || user.createdAt === '0') {
    conflict(p, 'Auth identity is not an exact, active, verified, password-only demo account.');
  }
  return { created: user.createdAt, passwordUpdated };
}

async function readAuth(auth, p) {
  const byEmail = await auth.lookup('email', p.email);
  const byUid = await auth.lookup('localId', p.uid);
  if (!byEmail && !byUid) return null;
  if (!p.hadIntent && p.source === 'created' && byEmail && byEmail.localId !== p.uid) {
    conflict(p, 'an existing Auth account requires explicit adoption of an independently known UID.');
  }
  const a = authSnapshot(p, byEmail);
  const b = authSnapshot(p, byUid);
  if (a.created !== b.created || a.passwordUpdated !== b.passwordUpdated) conflict(p, 'Auth changed during lookup.');
  return a;
}

function fields(db, doc, collection, id) {
  if (!doc) return null;
  if (doc.name !== db.name(collection, id) || !doc.fields || typeof doc.fields !== 'object' || Array.isArray(doc.fields)) {
    fail('Unexpected Firestore document; no existing account will be changed.');
  }
  return doc.fields;
}

function readIntent(db, doc, p) {
  const f = fields(db, doc, 'system', marker(p));
  if (!f) return null;
  const uid = f.firebase_uid?.stringValue, source = f.source?.stringValue;
  if (f.email?.stringValue !== p.email || f.role?.stringValue !== p.role || !validUid(uid) ||
      !['created', 'adopted'].includes(source) || (source === 'created' && !seedUidPattern.test(uid))) {
    conflict(p, 'the existing seed intent is invalid.');
  }
  return { uid, source };
}

function put(db, collection, id, fields, previous) {
  if (previous && (typeof previous.updateTime !== 'string' || !previous.updateTime)) fail('Unexpected Firestore update precondition.');
  return { update: { name: db.name(collection, id), fields },
    currentDocument: previous ? { updateTime: previous.updateTime } : { exists: false } };
}

async function checkFirestore(db, plan, phase) {
  return db.transact(async tx => {
    const writes = [], pending = [];
    const counter = await db.get('counters', 'users', tx);
    const last = counter ? fields(db, counter, 'counters', 'users').last_id?.integerValue : '0';
    if (!canonicalId(last)) fail('Invalid Firestore users counter.');
    let next = Number(last);
    for (const p of plan) {
      const intent = readIntent(db, await db.get('system', marker(p), tx), p);
      const log = fields(db, await db.get('audit_logs', marker(p), tx), 'audit_logs', marker(p));
      if ((intent && (intent.uid !== p.uid || intent.source !== p.source)) || (!intent && (p.hadIntent || phase === 'enroll'))) {
        conflict(p, 'the seed intent changed; retry without altering account data.');
      }
      const uid = fields(db, await db.get('account_uids', p.uidKey, tx), 'account_uids', p.uidKey);
      const email = fields(db, await db.get('account_emails', p.emailKey, tx), 'account_emails', p.emailKey);
      // Catch orphan/migrated profiles as well as the normal hashed reservations.
      const [uidRows, emailRows] = await Promise.all(['firebase_uid', 'email'].map((field, i) =>
        db.runQuery('users', [{ field, equal: text(i === 0 ? p.uid : p.email) }], 2, { transaction: tx })));
      if (log) {
        const id = log.target_id?.integerValue;
        if (!intent || !p.auth || !canonicalId(id) || id === '0' || Number(id) > Number(last) ||
            log.action?.stringValue !== action || log.target_type?.stringValue !== 'USER' ||
            log.role?.stringValue !== p.role || log.email?.stringValue !== p.email ||
            log.firebase_uid?.stringValue !== p.uid || log.source?.stringValue !== p.source ||
            log.firebase_created_at?.stringValue !== p.auth.created ||
            log.firebase_password_updated_at?.stringValue !== p.auth.passwordUpdated ||
            uid?.user_id?.integerValue !== id || email?.user_id?.integerValue !== id || uid.retired !== undefined || email.retired !== undefined ||
            uidRows.length !== 1 || emailRows.length !== 1) conflict(p, 'completed seed audit or account bindings no longer match.');
        for (const row of [...uidRows, ...emailRows]) {
          const f = fields(db, row, 'users', id);
          if (f.firebase_uid?.stringValue !== p.uid || f.email?.stringValue !== p.email || f.role?.stringValue !== p.role ||
              f.status?.stringValue !== 'ACTIVE' || f.auth_provider?.stringValue !== 'LOCAL' || f.deleted_at?.nullValue !== null ||
              (f.id && f.id.integerValue !== id) || !canonicalId(f.auth_revoked_at?.integerValue)) {
            conflict(p, 'the seeded profile no longer matches; it will not be repaired or promoted.');
          }
        }
        continue;
      }
      if (p.hadAudit) conflict(p, 'the seed audit disappeared; refusing to recreate the account.');
      if (uid || email || uidRows.length || emailRows.length) conflict(p, 'an existing UniFind account or reserved identity will not be adopted or changed.');
      if (next >= Number.MAX_SAFE_INTEGER || await db.get('users', String(++next), tx)) fail('Firestore users counter would reuse an existing or invalid ID.');
      pending.push(p);
      if (phase === 'reserve' && !intent) {
        writes.push(put(db, 'system', marker(p), { firebase_uid: text(p.uid), email: text(p.email), role: text(p.role),
          source: text(p.source), created_at: stamp() }));
      }
      if (phase !== 'enroll') continue;
      if (!p.auth) conflict(p, 'Auth enrollment could not be verified.');
      const reservation = { user_id: int(next) };
      const now = stamp();
      writes.push(
        put(db, 'users', String(next), { firebase_uid: text(p.uid), email: text(p.email), name: text(p.name),
          role: text(p.role), status: text('ACTIVE'), auth_provider: text('LOCAL'), auth_revoked_at: int(0),
          phone: text(''), student_id: text(''), deleted_at: nil, tracking_started_at: now, created_at: now, updated_at: now }),
        put(db, 'account_uids', p.uidKey, reservation), put(db, 'account_emails', p.emailKey, reservation),
        put(db, 'audit_logs', marker(p), { action: text(action), target_type: text('USER'), target_id: int(next),
          email: text(p.email), firebase_uid: text(p.uid), role: text(p.role), source: text(p.source),
          firebase_created_at: text(p.auth.created), firebase_password_updated_at: text(p.auth.passwordUpdated), created_at: now }),
      );
    }
    if (phase === 'enroll' && pending.length) writes.push(put(db, 'counters', 'users', { last_id: int(next) }, counter));
    return { result: pending, writes };
  });
}

export async function provisionDemo({ db, auth, password, adopt = new Map() }) {
  if (!validPassword(password)) fail('Set UNIFIND_PREVIEW_DEMO_PASSWORD in the environment for apply (6–256 characters).');
  await auth.assertProject();
  const plan = [];
  for (const persona of personas) {
    const prior = readIntent(db, await db.get('system', marker(persona)), persona);
    const hadAudit = Boolean(await db.get('audit_logs', marker(persona)));
    if (hadAudit && !prior) conflict(persona, 'the seed audit has no corresponding intent.');
    const explicit = adopt.get(persona.email);
    if (explicit && (!validUid(explicit) || (prior && (prior.uid !== explicit || prior.source !== 'adopted')))) {
      conflict(persona, '--adopt does not match the previously reserved identity.');
    }
    if (prior?.source === 'adopted' && !hadAudit && !explicit) conflict(persona, 'repeat --adopt with the independently known UID to finish adoption.');
    const uid = prior?.uid ?? explicit ?? `unifind-demo-${randomUUID()}`;
    const source = prior?.source ?? (explicit ? 'adopted' : 'created');
    const [uidKey, emailKey] = await Promise.all([accountIdentityKey(uid), accountIdentityKey(persona.email)]);
    const p = { ...persona, uid, source, hadIntent: Boolean(prior), hadAudit, uidKey, emailKey };
    p.auth = await readAuth(auth, p);
    if (!p.auth && (source === 'adopted' || hadAudit)) conflict(p, 'the expected existing Auth account is missing.');
    if (p.auth && !prior && !explicit) conflict(p, 'an existing Auth account requires an explicit known UID.');
    if (plan.some(other => other.uid === uid)) conflict(p, 'two personas cannot share a UID.');
    plan.push(p);
  }

  // All personas pass conflict checks before reserving anything or attempting a password sign-in.
  const pending = await checkFirestore(db, plan, 'inspect');
  if (!pending.length) return { enrolled: 0, kept: personas.length };
  for (const p of pending) if (p.auth) await auth.prove(p, password);
  const reserved = await checkFirestore(db, plan, 'reserve');
  for (const p of reserved) {
    if (!p.auth) {
      // The intent survives ambiguous failures. Never issue an Auth update or delete.
      await auth.create(p, password);
      p.auth = await readAuth(auth, p);
      if (!p.auth) conflict(p, 'Auth creation could not be confirmed; retry with the same password.');
    } else {
      const current = await readAuth(auth, p);
      if (!current || current.created !== p.auth.created || current.passwordUpdated !== p.auth.passwordUpdated) {
        conflict(p, 'Auth changed after password proof.');
      }
    }
  }
  const enrolled = await checkFirestore(db, plan, 'enroll');
  return { enrolled: enrolled.length, kept: personas.length - enrolled.length };
}

function parseApply(args) {
  if (args[0] !== '--project' || args[1] !== project || args[2] !== '--apply' || args.length % 2 === 0) fail(usage);
  const adopt = new Map();
  for (let i = 3; i < args.length; i += 2) {
    const [email, uid, ...extra] = args[i + 1].split('=');
    if (args[i] !== '--adopt' || extra.length || !personas.some(p => p.email === email) || !validUid(uid) || adopt.has(email)) fail(usage);
    adopt.set(email, uid);
  }
  return adopt;
}

async function main(args, env) {
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    if (args.length) console.log(usage);
    else console.log(`Dry run (${project}): ${personas.map(({ email, role }) => `${email} (${role})`).join(', ')}. No network requests made.`);
    return;
  }
  const adopt = parseApply(args);
  if (env.FIRESTORE_EMULATOR_HOST !== undefined || env.FIREBASE_AUTH_EMULATOR_HOST !== undefined) fail('Unset Firestore and Firebase Auth emulator variables for Preview apply.');
  const password = env.UNIFIND_PREVIEW_DEMO_PASSWORD;
  if (!validPassword(password)) fail('Set UNIFIND_PREVIEW_DEMO_PASSWORD in the environment for apply (6–256 characters).');
  const account = cloudCredentials(env);
  const db = createFirestore({ projectId: project, privateKey: account.private_key, serviceAccountEmail: account.client_email });
  const token = await cloudAccessToken(account, 'https://www.googleapis.com/auth/cloud-platform');
  const auth = firebaseDemoAuth(token, env.UNIFIND_PREVIEW_FIREBASE_API_KEY);
  const { enrolled, kept } = await provisionDemo({ db, auth, password, adopt });
  console.log(`Preview demo accounts (${project}): ${enrolled} enrolled, ${kept} existing kept. No passwords were updated.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2), process.env).catch(error => {
    console.error(error instanceof ProvisionError ? error.message : 'Preview demo provisioning failed. Check the target, external credentials, permissions, and network.');
    process.exitCode = 1;
  });
}
