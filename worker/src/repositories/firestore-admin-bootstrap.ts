import type { Identity } from '../security/firebase.ts';
import { accountIdentityKey } from './firestore-accounts.ts';
import type { createFirestore, FirestoreWrite } from './firestore.ts';

export async function promoteFirstAdmin(db: ReturnType<typeof createFirestore>, identity: Identity, apply: boolean) {
  const now = Math.floor(Date.now() / 1000);
  if (!identity.emailVerified || identity.authenticatedAt > now || now - identity.authenticatedAt > 300) {
    throw new Error('A recent Firebase sign-in with a verified email is required');
  }
  const [uidKey, emailKey] = await Promise.all([accountIdentityKey(identity.uid), accountIdentityKey(identity.email)]);
  const marker = 'bootstrap_admin';
  const event = 'bootstrap_admin';
  return db.transact(async transaction => {
    if (await db.get('system', marker, transaction)) throw new Error('First-admin bootstrap has already been used');
    const uid = (await db.get('account_uids', uidKey, transaction))?.fields;
    const email = (await db.get('account_emails', emailKey, transaction))?.fields;
    const key = uid?.user_id;
    const emailId = email?.user_id;
    if (!key || !emailId || !('integerValue' in key) || !('integerValue' in emailId) ||
      key.integerValue !== emailId.integerValue || !/^[1-9]\d*$/.test(key.integerValue) ||
      !Number.isSafeInteger(Number(key.integerValue)) || uid?.retired || email?.retired) {
      throw new Error('Sign in and register the matching UniFind account before bootstrap');
    }
    const target = await db.get('users', key.integerValue, transaction);
    const fields = target?.fields;
    const exact = (field: string, expected: string) => {
      const value = fields?.[field];
      return value && 'stringValue' in value && value.stringValue === expected;
    };
    const revoked = fields?.auth_revoked_at;
    if (!target?.updateTime || !fields?.deleted_at || !('nullValue' in fields.deleted_at) || !exact('status', 'ACTIVE') ||
      !exact('role', 'USER') || !exact('firebase_uid', identity.uid) || !exact('email', identity.email) ||
      !revoked || !('integerValue' in revoked) || !/^\d+$/.test(revoked.integerValue) || Number(revoked.integerValue) >= identity.authenticatedAt) {
      throw new Error('Only an eligible active and unrevoked USER may receive the first-admin grant');
    }
    const stamp = { timestampValue: new Date(now * 1000).toISOString() };
    const writes: FirestoreWrite[] = apply ? [
      { update: { name: target.name, fields: { ...fields, role: { stringValue: 'ADMIN' }, updated_at: stamp,
        auth_revoked_at: { integerValue: String(now) } } }, currentDocument: { updateTime: target.updateTime } },
      { update: { name: db.name('system', marker), fields: { user_id: key, created_at: stamp } }, currentDocument: { exists: false } },
      { update: { name: db.name('audit_logs', event), fields: { action: { stringValue: 'BOOTSTRAP_ADMIN' },
        target_type: { stringValue: 'USER' }, target_id: key, created_at: stamp } }, currentDocument: { exists: false } },
    ] : [];
    return { result: apply ? 'granted' : 'eligible', writes };
  });
}
