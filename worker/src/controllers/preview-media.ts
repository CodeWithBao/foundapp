import { failure, HttpError, success } from '../http.ts';
import type { FirestoreAccounts } from '../repositories/firestore-accounts.ts';
import type { PreviewMediaMetadata } from '../repositories/preview-media-metadata.ts';
import type { Identity } from '../security/firebase.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { PREVIEW_MEDIA_PATH, readPreviewMedia, removePreviewMedia, uploadPreviewMedia,
  type PreviewMediaBytes } from '../services/preview-media.ts';

function noStore(response: Response) {
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.append('Vary', 'Authorization');
  return response;
}

export async function handlePreviewMedia(request: Request, path: string, accounts: FirestoreAccounts,
  metadata: PreviewMediaMetadata, bytes: PreviewMediaBytes, identify: () => Promise<Identity>,
  afterWrite?: (ownerId: number) => void): Promise<Response | undefined> {
  const upload = path === PREVIEW_MEDIA_PATH && request.method === 'POST';
  const id = path.startsWith(`${PREVIEW_MEDIA_PATH}/`) ? path.slice(PREVIEW_MEDIA_PATH.length + 1) : '';
  if (!upload && (!id || id.includes('/') || (request.method !== 'GET' && request.method !== 'DELETE'))) return;

  try {
    const actor = async () => requireFirestoreAccount(accounts, await identify());
    const actorForWrite = async (action: 'media-upload' | 'media-delete') => {
      const identity = await identify();
      const account = await requireFirestoreAccount(accounts, identity);
      if (!await accounts.takeRateLimit(identity.uid, action, 30, 3600)) {
        throw new HttpError(429, 'RATE_LIMITED', 'Yêu cầu ảnh quá nhanh. Vui lòng thử lại sau.');
      }
      return { account, identity };
    };
    if (upload) {
      const { account: { id: ownerId }, identity } = await actorForWrite('media-upload');
      const uploaded = await uploadPreviewMedia(metadata, bytes, request, ownerId, async tx =>
        (await requireFirestoreAccount(accounts, identity, tx)).id);
      afterWrite?.(ownerId);
      return noStore(success(uploaded, 201, 'Image uploaded successfully'));
    }
    if (request.method === 'DELETE') {
      const { account: { id: ownerId } } = await actorForWrite('media-delete');
      await removePreviewMedia(metadata, bytes, id, ownerId);
      return noStore(success(null, 200, 'Image deleted successfully'));
    }
    const account = await actor().catch(error => {
      if (!request.headers.has('authorization') && error instanceof HttpError && error.status === 401) return null;
      throw error;
    });
    const { data, contentType } = await readPreviewMedia(metadata, bytes, id, account, actor).catch(error => {
      if (!account && error instanceof HttpError && error.status === 404) {
        throw new HttpError(401, 'INVALID_SESSION', 'Cần đăng nhập để xem ảnh.');
      }
      throw error;
    });
    return noStore(new Response(data, { headers: {
      'Content-Type': contentType,
      'Content-Length': String(data.byteLength),
      'Content-Disposition': 'inline',
    } }));
  } catch (error) {
    if (error instanceof HttpError) return noStore(failure(error));
    throw error;
  }
}
