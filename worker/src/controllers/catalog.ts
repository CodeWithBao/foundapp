import { identifier, jsonObject, success } from '../http.ts';
import { requirePermission, type Role } from '../security/permissions.ts';
import { CatalogService, locationBodyLimit } from '../services/catalog.ts';

export async function handleCatalog(
  request: Request,
  path: string,
  db: D1Database,
  authorize: () => Promise<{ id: number; role: Role }>,
): Promise<Response | undefined> {
  const match = /^\/api\/v1\/(categories|locations)(?:\/([^/]+))?$/.exec(path);
  if (!match) return;
  const kind = match[1] === 'categories' ? 'categories' : 'locations';
  const rawId = match[2];
  const service = new CatalogService(db, kind);
  if (request.method === 'GET') {
    if (rawId) return success(await service.get(identifier(rawId)), 200, `${service.label} retrieved`);
    return success(await service.list(), 200, kind === 'categories' ? 'Categories retrieved' : 'Locations retrieved');
  }

  const creating = request.method === 'POST' && !rawId;
  const updating = request.method === 'PUT' && rawId;
  const deleting = request.method === 'DELETE' && rawId;
  if (!creating && !updating && !deleting) return;

  requirePermission((await authorize()).role, 'system.configure');
  if (deleting) {
    await service.delete(identifier(deleting));
    return success(null, 200, `${service.label} deleted`);
  }
  const id = updating ? identifier(updating) : undefined;
  const body = await jsonObject(request, kind === 'locations' ? locationBodyLimit : undefined);
  if (id === undefined) return success(await service.create(body), 201, `${service.label} created`);
  return success(await service.update(id, body), 200, `${service.label} updated`);
}
