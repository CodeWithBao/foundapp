import { jsonObject, success } from '../http.ts';
import type { FirestoreAccounts } from '../repositories/firestore-accounts.ts';
import type { Identity } from '../security/firebase.ts';
import { requirePermission } from '../security/permissions.ts';
import { accountDto } from '../services/accounts.ts';
import { changeFirestoreProfile, limitFirestoreAccountRequest, registerFirestoreAccount, requireFirestoreAccount } from '../services/firestore-accounts.ts';

export async function handleFirestoreAccounts(request: Request, path: string, accounts: FirestoreAccounts,
  identify: () => Promise<Identity>) {
  if (path === '/api/v1/auth/me' && request.method === 'GET') {
    return success(accountDto(await requireFirestoreAccount(accounts, await identify())));
  }
  if (path === '/api/v1/auth/register' && request.method === 'POST') {
    const identity = await identify();
    const body = await jsonObject(request);
    await limitFirestoreAccountRequest(accounts, identity.uid, 'register');
    const { account, created } = await registerFirestoreAccount(accounts, identity, body);
    return success({ user: accountDto(account) }, created ? 201 : 200);
  }
  if (path === '/api/v1/users' && request.method === 'GET') {
    const actor = await requireFirestoreAccount(accounts, await identify());
    requirePermission(actor.role, 'inventory.manage');
    return success(await accounts.listOperationalUsers(), 200, 'Users retrieved');
  }
  if (path === '/api/v1/users/profile' && request.method === 'PUT') {
    const identity = await identify();
    const body = await jsonObject(request);
    await requireFirestoreAccount(accounts, identity);
    await limitFirestoreAccountRequest(accounts, identity.uid, 'update');
    return success(accountDto(await changeFirestoreProfile(accounts, identity, body)));
  }
  return undefined;
}
