import { jsonObject, success } from '../http.ts';
import type { Identity } from '../security/firebase.ts';
import { takeRateLimit } from '../security/rate-limit.ts';
import { accountDto, changeProfile, register, requireAccount } from '../services/accounts.ts';

export async function handleAccounts(request: Request, path: string, db: D1Database, identify: () => Promise<Identity>,
  authenticate = async () => requireAccount(db, await identify())) {
  if (path === '/api/v1/auth/me' && request.method === 'GET') {
    return success(accountDto(await authenticate()));
  }
  if (path === '/api/v1/auth/register' && request.method === 'POST') {
    const identity = await identify();
    const body = await jsonObject(request);
    await takeRateLimit(db, `profile:register:${identity.uid}`, 5, 3600);
    const { account, created } = await register(db, identity, body);
    return success({ user: accountDto(account) }, created ? 201 : 200);
  }
  if (path === '/api/v1/users/profile' && request.method === 'PUT') {
    const identity = await identify();
    const body = await jsonObject(request);
    await requireAccount(db, identity);
    await takeRateLimit(db, `profile:update:${identity.uid}`, 20, 3600);
    return success(accountDto(await changeProfile(db, identity, body)));
  }
  return undefined;
}
