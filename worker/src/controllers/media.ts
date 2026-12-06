import { failure, HttpError, success } from '../http.ts';
import { takeRateLimit } from '../security/rate-limit.ts';
import { MEDIA_PATH, readMedia, removeMedia, uploadMedia, type MediaActor } from '../services/media.ts';

function noStore(response: Response) {
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}

export async function handleMedia(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<MediaActor>,
  optionalActor: () => Promise<MediaActor | null>,
): Promise<Response | undefined> {
  try {
    if (path === MEDIA_PATH && request.method === 'POST') {
      const actor = await authenticate();
      await takeRateLimit(db, `media:upload:${actor.id}`, 40, 60);
      const data = await uploadMedia(db, request, actor);
      return noStore(success(data, 201, 'Image uploaded successfully'));
    }
    const id = path.startsWith(`${MEDIA_PATH}/`) ? path.slice(MEDIA_PATH.length + 1) : '';
    if (!id || id.includes('/')) return undefined;

    if (request.method === 'GET') {
      const { bytes, contentType } = await readMedia(db, id, await optionalActor());
      return noStore(new Response(bytes, { headers: {
        'Content-Type': contentType,
        'Content-Disposition': 'inline',
        'X-Content-Type-Options': 'nosniff',
      } }));
    }
    if (request.method === 'DELETE') {
      await removeMedia(db, id, await authenticate());
      return noStore(success(null, 200, 'Image deleted successfully'));
    }
  } catch (error) {
    if (error instanceof HttpError) return noStore(failure(error));
    throw error;
  }
}
