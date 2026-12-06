import { failure, HttpError, identifier, success } from '../http.ts';
import { assertFirestoreItemImageURLs, decodeFirestoreItemRequestKey, firestoreItemWrite } from '../repositories/firestore-item-write.ts';
import type { createFirestore } from '../repositories/firestore.ts';
import type { Identity } from '../security/firebase.ts';
import { ITEMS_PATH, parseItemEdit, parseItemReport } from '../services/item-write.ts';

export async function handleFirestoreItemWrite(
  request: Request, path: string, db: ReturnType<typeof createFirestore>, identify: () => Promise<Identity>,
): Promise<Response | undefined> {
  const tail = path.startsWith(`${ITEMS_PATH}/`) ? path.slice(ITEMS_PATH.length + 1) : '';
  const create = request.method === 'POST' && path === ITEMS_PATH;
  const individual = tail && !tail.includes('/') && (request.method === 'PUT' || request.method === 'DELETE');
  const requestKey = request.method === 'GET' && /^request\/([^/]+)$/.exec(tail);
  if (!create && !individual && !requestKey) return;

  let response: Response;
  try {
    const identity = await identify();
    const repo = firestoreItemWrite(db);
    if (create) {
      const input = await parseItemReport(request);
      assertFirestoreItemImageURLs(input.images);
      response = success(await repo.create(identity, input), 201, 'Item created successfully');
    } else if (requestKey) {
      const key = decodeFirestoreItemRequestKey(requestKey[1]);
      response = success(await repo.byClientRequest(identity, key), 200, 'Item retrieved successfully');
    } else {
      const id = identifier(tail);
      if (request.method === 'PUT') {
        const input = await parseItemEdit(request);
        assertFirestoreItemImageURLs(input.images);
        response = success(await repo.update(identity, id, input), 200, 'Item updated successfully');
      } else {
        response = success(await repo.remove(identity, id), 200, 'Item deleted successfully');
      }
    }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    response = failure(error);
  }
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}
