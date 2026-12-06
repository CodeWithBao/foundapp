import { HttpError, identifier, jsonObject, success } from '../http.ts';
import type { CatalogInput } from '../repositories/catalog.ts';
import { firestoreAccounts } from '../repositories/firestore-accounts.ts';
import { firestoreCatalog } from '../repositories/firestore-catalog.ts';
import type { createFirestore } from '../repositories/firestore.ts';
import type { Identity } from '../security/firebase.ts';
import { requirePermission } from '../security/permissions.ts';
import { inputFor, locationBodyLimit } from '../services/catalog.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';

function rejectInlineImages(input: CatalogInput) {
  // Legacy inputFor normalizes the image source and serializes validated photos.
  // Firestore documents have a 1 MiB limit and should not duplicate image bytes.
  const photos = (input.photos ? JSON.parse(String(input.photos)) : []) as { url: string }[];
  if ((typeof input.image_url === 'string' && input.image_url.startsWith('data:')) ||
      photos.some(({ url }) => url.startsWith('data:'))) {
    throw new HttpError(422, 'CATALOG_IMAGE_URL_REQUIRED', 'Hãy dùng đường dẫn ảnh HTTPS hoặc ảnh trong khuôn viên thay cho ảnh nhúng.');
  }
}

export async function handleFirestoreCatalog(
  request: Request,
  path: string,
  db: ReturnType<typeof createFirestore>,
  identify?: () => Promise<Identity>,
): Promise<Response | undefined> {
  const match = /^\/api\/v1\/(categories|locations)(?:\/([^/]+))?$/.exec(path);
  if (!match) return;

  const kind = match[1] === 'categories' ? 'categories' : 'locations';
  const rawId = match[2];
  const repo = firestoreCatalog(db, kind);
  const label = kind === 'categories' ? 'Category' : 'Location';
  if (request.method === 'GET') {
    if (!rawId) {
      return success(await repo.list(), 200, kind === 'categories' ? 'Categories retrieved' : 'Locations retrieved');
    }
    const row = await repo.get(identifier(rawId));
    if (!row) throw new HttpError(404, 'NOT_FOUND', `${label} not found`);
    return success(row, 200, `${label} retrieved`);
  }

  const creating = request.method === 'POST' && !rawId;
  const updating = request.method === 'PUT' && rawId;
  const deleting = request.method === 'DELETE' && rawId;
  // Callers that supply no verifier continue to expose only the public GET routes.
  if (!identify || (!creating && !updating && !deleting)) return;

  const identity = await identify();
  // Authorize before consuming the body. The repository rechecks inside the write transaction.
  requirePermission((await requireFirestoreAccount(firestoreAccounts(db), identity)).role, 'system.configure');
  const id = rawId ? identifier(rawId) : undefined;
  if (deleting) {
    // Deletion is unsafe until every writer of catalog references participates in FK protection.
    throw new HttpError(503, 'CATALOG_DELETE_NOT_READY', 'Xóa danh mục hoặc địa điểm chưa được hỗ trợ trên cơ sở dữ liệu mới.');
  }
  const body = await jsonObject(request, kind === 'locations' ? locationBodyLimit : undefined);
  const input = inputFor(kind, body, creating);
  if (kind === 'locations') rejectInlineImages(input);
  if (id === undefined) return success(await repo.create(identity, input), 201, `${label} created`);
  return success(await repo.update(identity, id, input), 200, `${label} updated`);
}
