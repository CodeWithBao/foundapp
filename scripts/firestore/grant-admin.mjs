import { realpath, readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFirestore } from '../../worker/src/repositories/firestore.ts';
import { promoteFirstAdmin } from '../../worker/src/repositories/firestore-admin-bootstrap.ts';
import { firebaseVerifier } from '../../worker/src/security/firebase.ts';

const projectId = 'unifind-dev';
const usage = 'Preview only (unifind-dev): node --experimental-transform-types scripts/firestore/grant-admin.mjs --uid <verified-uid> [--apply]\n' +
  'Requires GOOGLE_APPLICATION_CREDENTIALS (absolute path outside the repo). Pipe a fresh Firebase ID token for that UID on stdin. Without --apply, no writes are performed.';

async function main() {
  const [flag, uid, mode, ...extra] = process.argv.slice(2);
  if (flag === '--help' && !uid) { console.log(usage); return; }
  if (flag !== '--uid' || !uid || uid.length > 128 || /\s/.test(uid) || extra.length || (mode && mode !== '--apply')) {
    throw new Error(usage);
  }
  if (process.stdin.isTTY) throw new Error('Pass the Firebase ID token through stdin, not through the command line or chat.');
  let token = '';
  for await (const part of process.stdin.setEncoding('utf8')) {
    token += part;
    if (token.length > 8200) throw new Error('Invalid token length.');
  }
  token = token.trim();
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid token format.');
  const identity = await firebaseVerifier()(new Request('https://local.invalid/', { headers: { Authorization: `Bearer ${token}` } }), projectId);
  if (identity.uid !== uid) throw new Error('Firebase UID does not match the signed token.');

  const credential = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credential || !isAbsolute(credential)) throw new Error('Set GOOGLE_APPLICATION_CREDENTIALS to an absolute private file path.');
  const file = await realpath(credential);
  const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  const outside = relative(root, file);
  if (!isAbsolute(outside) && !outside.startsWith(`..${sep}`)) throw new Error('Keep the credential file outside the workspace.');
  const info = await stat(file);
  if (!info.isFile() || info.size > 65536) throw new Error('Invalid credential file.');
  const account = JSON.parse(await readFile(file, 'utf8'));
  if (account.type !== 'service_account' || account.project_id !== projectId) throw new Error('Service-account project mismatch.');
  const db = createFirestore({ projectId, privateKey: account.private_key, serviceAccountEmail: account.client_email });
  const result = await promoteFirstAdmin(db, identity, mode === '--apply');
  console.log(result === 'granted' ? 'First Admin granted. Sign out and sign in again.' : 'Eligible for first-admin bootstrap. No changes written.');
}

try { await main(); }
catch {
  // Never print upstream response bodies, tokens, credential paths, or key material.
  console.error('Admin bootstrap failed. Verify the project, UID, fresh verified sign-in, registered active USER, and IAM access.');
  console.error(usage);
  process.exitCode = 1;
}
