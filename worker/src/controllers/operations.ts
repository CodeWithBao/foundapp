import { success } from '../http.ts';
import type { Role } from '../security/permissions.ts';
import { operationalDirectory, serverStatus } from '../services/operations.ts';

export async function handleOperations(
  request: Request, path: string, db: D1Database, authenticate: () => Promise<{ role: Role }>,
) {
  if (request.method !== 'GET') return undefined;
  if (path === '/api/v1/users') return success(await operationalDirectory(db, (await authenticate()).role), 200, 'Users retrieved');
  if (path === '/api/v1/admin/server-status') return success(await serverStatus(db, (await authenticate()).role));
  return undefined;
}
