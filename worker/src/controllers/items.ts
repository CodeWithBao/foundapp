import { identifier, success } from '../http.ts';
import type { Role } from '../security/permissions.ts';
import { ItemsService } from '../services/items.ts';

export async function handleItems(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<{ id: number; role: Role }>,
  optionalActor: () => Promise<{ id: number; role: Role } | null>,
) {
  if (request.method !== 'GET' || !path.startsWith('/api/v1/items')) return undefined;
  const items = new ItemsService(db);
  if (path === '/api/v1/items') {
    const actor = await optionalActor();
    return success(await items.list(new URL(request.url).searchParams, actor), 200, 'Items retrieved successfully');
  }
  if (path === '/api/v1/items/user/me') {
    return success(await items.owned(await authenticate()), 200, 'User items retrieved successfully');
  }
  const lookup = /^\/api\/v1\/items\/request\/([^/]+)$/.exec(path);
  if (lookup) {
    return success(await items.byRequest(lookup[1], await authenticate()), 200, 'Item request retrieved successfully');
  }
  const contact = /^\/api\/v1\/items\/([^/]+)\/contact$/.exec(path);
  if (contact) {
    const actor = await authenticate();
    return success(await items.contact(identifier(contact[1]), actor), 200, 'Item contact retrieved successfully');
  }
  const detail = /^\/api\/v1\/items\/([^/]+)$/.exec(path);
  if (detail) {
    const actor = await optionalActor();
    return success(await items.detail(identifier(detail[1]), actor), 200, 'Item retrieved successfully');
  }
  return undefined;
}
