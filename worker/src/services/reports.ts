import { field, HttpError, jsonObject } from '../http.ts';
import type { ReportActor, ReportFilters, ReportIssue, ReportsRepository, ReportStatus } from '../repositories/reports.ts';
import { adminPage } from './admin.ts';

const statuses = new Set<ReportStatus>(['PENDING', 'REVIEWING', 'RESOLVED', 'REJECTED']);
const invalid = (message = 'Dữ liệu báo cáo không hợp lệ.') => new HttpError(400, 'INVALID_REQUEST', message);
const missingReport = () => new HttpError(404, 'REPORT_NOT_FOUND', 'Report not found');
const missingItem = () => new HttpError(404, 'ITEM_NOT_FOUND', 'Item not found');
const itemConflict = () => new HttpError(409, 'ITEM_CONFLICT', 'Item is locked or has business records');

function parseJson(value: string | null) {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('Invalid report projection');
  }
}

function view(row: Awaited<ReturnType<ReportsRepository['list']>>['rows'][number]) {
  const { item_json, reporter_json, handler_json, post_total_reports, ...report } = row;
  return {
    ...report,
    item: parseJson(item_json),
    reporter: parseJson(reporter_json),
    ...(handler_json !== null ? { handler: parseJson(handler_json) } : {}),
    post_total_reports: Number(post_total_reports ?? 0),
  };
}

function checkFields(body: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw invalid();
}

function reportFilters(request: Request): ReportFilters {
  const { page, limit } = adminPage(request);
  const params = new URL(request.url).searchParams;
  const rawStatus = params.get('status') ?? '';
  const statusValue = rawStatus === 'all' ? '' : rawStatus;
  if (statusValue && !statuses.has(statusValue as ReportStatus)) throw invalid('Invalid report status');

  const rawReason = params.get('reason') ?? '';
  const reason = rawReason === 'all' ? '' : field(rawReason, 255);
  return { page, limit, status: statusValue as ReportStatus | '', reason };
}

function issueError(issue: ReportIssue) {
  if (issue === 'ACTOR_INACTIVE') return new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không còn hiệu lực.');
  if (issue === 'ACTOR_FORBIDDEN') return new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền thực hiện thao tác này.');
  if (issue === 'ITEM_MISSING') return missingItem();
  if (issue === 'REPORT_MISSING') return missingReport();
  if (issue === 'ITEM_CONFLICT') return itemConflict();
  return new HttpError(409, 'REPORT_DUPLICATE', 'Bạn đã báo cáo bài đăng này rồi.');
}

export async function createReport(repo: ReportsRepository, actor: ReportActor, request: Request) {
  const body = await jsonObject(request, 16 * 1024);
  checkFields(body, ['post_id', 'reason', 'description']);
  if (typeof body.post_id !== 'number' || !Number.isSafeInteger(body.post_id) || body.post_id < 1) {
    throw invalid('Invalid post ID');
  }
  const reason = field(body.reason, 255, true);
  const description = field(body.description, 8_000);
  const result = await repo.create({ postId: body.post_id, actor, reason, description });
  if ('issue' in result) throw issueError(result.issue);
  return result.row;
}

export async function listReports(repo: ReportsRepository, request: Request) {
  const filters = reportFilters(request);
  const result = await repo.list(filters);
  return { reports: result.rows.map(view), total: result.total, page: filters.page, limit: filters.limit };
}

export async function updateReportStatus(
  repo: ReportsRepository, actor: ReportActor, id: number, request: Request,
) {
  const body = await jsonObject(request, 16 * 1024);
  checkFields(body, ['status', 'admin_note']);
  if (typeof body.status !== 'string' || !statuses.has(body.status as ReportStatus)) {
    throw invalid('Invalid report status');
  }
  const adminNote = field(body.admin_note, 8_000);
  const issue = await repo.moderate(id, actor, { kind: 'status', status: body.status as ReportStatus, note: adminNote });
  if (issue) throw issueError(issue);
}

export async function toggleHidePost(
  repo: ReportsRepository, actor: ReportActor, id: number, request: Request,
) {
  const body = await jsonObject(request, 16 * 1024);
  checkFields(body, ['is_hidden', 'reason']);
  if (typeof body.is_hidden !== 'boolean') throw invalid('Invalid hidden state');
  const reason = field(body.reason, 1_000);
  const note = body.is_hidden ? `Đã ẩn bài đăng: ${reason}` : 'Đã khôi phục bài đăng';
  const issue = await repo.moderate(id, actor, { kind: 'visibility', hidden: body.is_hidden, note });
  if (issue) throw issueError(issue);
}

export async function deletePost(repo: ReportsRepository, actor: ReportActor, id: number) {
  const issue = await repo.moderate(id, actor, { kind: 'delete', note: 'Đã xóa bài đăng vi phạm' });
  if (issue) throw issueError(issue);
}
