import { field, HttpError, identifier, jsonObject, success as jsonSuccess } from '../http.ts';
import { firestoreReports } from '../repositories/firestore-reports.ts';
import type { Firestore } from '../repositories/firestore-claim-views.ts';
import type { Identity } from '../security/firebase.ts';
import { adminPage } from '../services/admin.ts';

const base = '/api/v1/reports';
const admin = '/api/v1/admin/reports';
const statuses = ['PENDING', 'REVIEWING', 'RESOLVED', 'REJECTED'] as const;
const invalid = (message = 'Dữ liệu báo cáo không hợp lệ.') => new HttpError(400, 'INVALID_REQUEST', message);
function only(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw invalid();
}
function success(data: unknown, status: number, message: string) {
  const response = jsonSuccess(data, status, message);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}

export async function handleFirestoreReports(request: Request, path: string, db: Firestore,
  identify: () => Promise<Identity>): Promise<Response | undefined> {
  const route = /^\/api\/v1\/admin\/reports\/([^/]+)\/(status|hide|post)$/.exec(path);
  if (request.method === 'POST' && path === base) {
    const repo = firestoreReports(db, await identify());
    const body = await jsonObject(request);
    only(body, ['post_id', 'reason', 'description']);
    if (typeof body.post_id !== 'number' || !Number.isSafeInteger(body.post_id) || body.post_id < 1) throw invalid('Invalid post ID');
    return success(await repo.create(body.post_id, field(body.reason, 255, true), field(body.description, 8000)), 201, 'Report submitted successfully');
  }
  if (request.method === 'GET' && path === admin) {
    const repo = firestoreReports(db, await identify());
    const { page, limit } = adminPage(request);
    const query = new URL(request.url).searchParams;
    const status = query.get('status') ?? '';
    if (status && status !== 'all' && !(statuses as readonly string[]).includes(status)) throw invalid('Invalid report status');
    const reason = query.get('reason') ?? '';
    return success(await repo.list({ page, limit, status: status === 'all' ? '' : status,
      reason: reason === 'all' ? '' : field(reason, 255) }), 200, 'Reports retrieved');
  }
  if (route && ((request.method === 'PUT' && route[2] !== 'post') || (request.method === 'DELETE' && route[2] === 'post'))) {
    const repo = firestoreReports(db, await identify());
    const id = identifier(route[1]);
    // Check authorization before parsing user-controlled payloads.
    await repo.authorize();
    if (route[2] === 'status') {
      const body = await jsonObject(request);
      only(body, ['status', 'admin_note']);
      if (typeof body.status !== 'string' || !(statuses as readonly string[]).includes(body.status)) throw invalid('Invalid report status');
      await repo.moderate(id, { kind: 'status', status: body.status, note: field(body.admin_note, 8000) });
      return success(null, 200, 'Report status updated');
    }
    if (route[2] === 'hide') {
      const body = await jsonObject(request);
      only(body, ['is_hidden', 'reason']);
      if (typeof body.is_hidden !== 'boolean') throw invalid('Invalid hidden state');
      const reason = field(body.reason, 1000);
      await repo.moderate(id, { kind: 'visibility', hidden: body.is_hidden,
        note: body.is_hidden ? `Đã ẩn bài đăng: ${reason}` : 'Đã khôi phục bài đăng' });
      return success(null, 200, 'Report and post updated');
    }
    await repo.moderate(id, { kind: 'delete', note: 'Đã xóa bài đăng vi phạm' });
    return success(null, 200, 'Post deleted successfully');
  }
  return undefined;
}
