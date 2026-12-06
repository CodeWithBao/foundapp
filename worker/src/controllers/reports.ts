import { identifier, success } from '../http.ts';
import { ReportsRepository, type ReportActor } from '../repositories/reports.ts';
import { requirePermission } from '../security/permissions.ts';
import { createReport, deletePost, listReports, toggleHidePost, updateReportStatus } from '../services/reports.ts';

const reportsPath = '/api/v1/reports';
const adminReportsPath = '/api/v1/admin/reports';
type AuthenticateReports = () => Promise<ReportActor>;

export async function handleReports(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: AuthenticateReports,
): Promise<Response | undefined> {
  const repo = new ReportsRepository(db);

  if (request.method === 'POST' && path === reportsPath) {
    return success(await createReport(repo, await authenticate(), request), 201, 'Report submitted successfully');
  }

  if (request.method === 'GET' && path === adminReportsPath) {
    const actor = await authenticate();
    requirePermission(actor.role, 'content.moderate');
    return success(await listReports(repo, request), 200, 'Reports retrieved');
  }

  const status = /^\/api\/v1\/admin\/reports\/([^/]+)\/status$/.exec(path);
  if (request.method === 'PUT' && status) {
    const actor = await authenticate();
    requirePermission(actor.role, 'content.moderate');
    // Validate the route identifier before parsing the JSON body so malformed IDs
    // cannot be mistaken for a successful moderation request.
    await updateReportStatus(repo, actor, identifier(status[1]), request);
    return success(null, 200, 'Report status updated');
  }

  const hide = /^\/api\/v1\/admin\/reports\/([^/]+)\/hide$/.exec(path);
  if (request.method === 'PUT' && hide) {
    const actor = await authenticate();
    requirePermission(actor.role, 'content.moderate');
    await toggleHidePost(repo, actor, identifier(hide[1]), request);
    return success(null, 200, 'Report and post updated');
  }

  const post = /^\/api\/v1\/admin\/reports\/([^/]+)\/post$/.exec(path);
  if (request.method === 'DELETE' && post) {
    const actor = await authenticate();
    requirePermission(actor.role, 'content.moderate');
    await deletePost(repo, actor, identifier(post[1]));
    return success(null, 200, 'Post deleted successfully');
  }

  return undefined;
}
