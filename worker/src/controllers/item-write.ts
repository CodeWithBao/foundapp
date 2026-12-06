import { failure, HttpError, identifier, success } from '../http.ts';
import { ItemsService } from '../services/items.ts';
import { editItem, ITEMS_PATH, removeItem, reportItem, type ItemWriteActor } from '../services/item-write.ts';

function privateResponse(response: Response) {
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}

export async function handleItemWrite(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<ItemWriteActor>,
): Promise<Response | undefined> {
  const create = path === ITEMS_PATH && request.method === 'POST';
  const tail = path.startsWith(`${ITEMS_PATH}/`) ? path.slice(ITEMS_PATH.length + 1) : '';
  const individual = !!tail && !tail.includes('/') && (request.method === 'PUT' || request.method === 'DELETE');
  if (!create && !individual) return undefined;
  try {
    const actor = await authenticate();
    const items = new ItemsService(db);
    if (create) {
      const id = await reportItem(db, request, actor);
      return privateResponse(success(await items.snapshot(id, actor), 201, 'Item created successfully'));
    }
    const itemId = identifier(tail);
    if (request.method === 'PUT') {
      const id = await editItem(db, request, itemId, actor);
      return privateResponse(success(await items.snapshot(id, actor), 200, 'Item updated successfully'));
    }
    await removeItem(db, itemId, actor);
    return privateResponse(success(null, 200, 'Item deleted successfully'));
  } catch (error) {
    if (error instanceof HttpError) return privateResponse(failure(error));
    throw error;
  }
}
