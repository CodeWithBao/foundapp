import test from 'node:test';
import assert from 'node:assert/strict';
import { createUserService, loginHistoryLabel, normalizeAdminUser, usersQuery } from '../src/services/adminUsersContract.js';

// Transport doubles verify frontend contracts only; these are not backend/E2E tests.
function harness(response) {
  const calls = [];
  const record = method => async (url, body) => {
    calls.push({ method, url, body });
    if (response instanceof Error) throw response;
    return response;
  };
  return {
    calls,
    service: createUserService({ get: record('GET'), post: record('POST'), put: record('PUT'), delete: record('DELETE') }, async (url, options) => {
      calls.push({ method: options.method, url, body: JSON.parse(options.body) });
      if (response instanceof Error) throw response;
      return response;
    }),
  };
}

test('list query encodes only server filters including MSSV and date/activity fields', () => {
  const filters = { page: 3, limit: 50, search: '  Nguyễn & mssv=123  ', role: 'STAFF', status: 'INACTIVE', inactivity_days: 90, active_within_days: 30, login_state: 'never', created_from: '2026-01-01', created_to: '2026-03-31', active_from: '2026-02-01', active_to: '2026-02-28', sort: 'last_active_asc', ignored: 'not-sent' };
  const encoded = usersQuery(filters);
  const decoded = Object.fromEntries(new URLSearchParams(encoded));
  const { ignored: _, ...expected } = filters;
  assert.deepEqual(decoded, Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, String(value).trim()])));
  assert.ok(encoded.includes('%26'));
  assert.equal(new URLSearchParams(usersQuery({ role: 'all', status: '', search: '  ', page: -5, limit: 999 })).toString(), 'page=1&limit=100');
});

test('admin list is one paginated GET; total and server page are preserved without local filtering', async () => {
  const { service, calls } = harness({ users: [{ id: 9, status: 'BANNED', student_id: 'SV001', created_at: '2026-01-01' }], total: 301, page: 3, limit: 20 });
  const data = await service.listUsers({ page: 3, role: 'ADMIN', search: 'SV001', sort: 'last_active_desc' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/admin/users?page=3&limit=20&search=SV001&role=ADMIN&sort=last_active_desc');
  assert.equal(data.total, 301);
  assert.equal(data.page, 3);
  assert.equal(data.users[0].studentId, 'SV001');
  assert.equal(data.users[0].status, 'BANNED');
});

test('all canonical statuses survive normalization; missing tracking is never classified never-login', () => {
  for (const status of ['ACTIVE', 'BANNED', 'INACTIVE', 'DELETED']) assert.equal(normalizeAdminUser({ status }).status, status);
  assert.equal(loginHistoryLabel(normalizeAdminUser({ last_login_at: null, tracking_started_at: null })), 'Chưa có dữ liệu');
  assert.equal(loginHistoryLabel(normalizeAdminUser({ last_login_at: null, tracking_started_at: '2026-01-01' })), 'Chưa từng đăng nhập');
  assert.equal(loginHistoryLabel(normalizeAdminUser({ last_login_at: '2026-01-02', tracking_started_at: null })), null);
  assert.equal(normalizeAdminUser({}).status, '');
});

test('legacy directory still returns array rather than page envelope', async () => {
  const { service, calls } = harness({ users: [{ id: 7, name: 'A', student_id: 'S7' }] });
  const users = await service.getUsers();
  assert.ok(Array.isArray(users));
  assert.equal(users[0].fullName, 'A');
  assert.equal(calls[0].url, '/users');
});

test('detail and audit use account-specific endpoints and preserve eligibility/dependencies', async () => {
  const detail = { user: { id: 5, status: 'DELETED', delete_reason: 'reason' }, dependencies: { items: 2 }, can_permanently_delete: false, permanent_delete_blockers: ['items'] };
  const { service, calls } = harness(detail);
  const data = await service.getUserDetail(5);
  assert.equal(calls[0].url, '/admin/users/5');
  assert.deepEqual(data.dependencies, { items: 2 });
  assert.equal(data.can_permanently_delete, false);
  assert.equal(data.user.deleteReason, 'reason');
  const history = harness({ logs: [], total: 0, page: 2, limit: 10 });
  await history.service.getUserAuditLogs(5, { page: 2, limit: 10 });
  assert.equal(history.calls[0].url, '/admin/users/5/audit-logs?page=2&limit=10');
});

test('role and status are separate PATCH requests, never directory read/combined PUT', async () => {
  const { service, calls } = harness({ user: { id: 3 } });
  await service.changeRole(3, 'STAFF', 'staff appointment');
  await service.changeStatus(3, 'INACTIVE', 'access review');
  assert.deepEqual(calls, [
    { method: 'PATCH', url: '/admin/users/3/role', body: { role: 'STAFF', reason: 'staff appointment' } },
    { method: 'PATCH', url: '/admin/users/3/status', body: { status: 'INACTIVE', reason: 'access review' } },
  ]);
});

test('archive restore bulk and permanent-delete send exact methods and bodies', async () => {
  const { service, calls } = harness({});
  await service.archiveUser(3, 'retired');
  await service.restoreUser(3, 'verified');
  await service.bulkArchive([3, 4, 3], 'cleanup');
  await service.permanentlyDelete(3, 'DELETE 3', 'approved');
  assert.deepEqual(calls, [
    { method: 'DELETE', url: '/admin/users/3', body: { body: JSON.stringify({ reason: 'retired' }) } },
    { method: 'POST', url: '/admin/users/3/restore', body: { reason: 'verified' } },
    { method: 'POST', url: '/admin/users/bulk-archive', body: { ids: [3, 4], reason: 'cleanup' } },
    { method: 'DELETE', url: '/admin/users/3/permanent', body: { body: JSON.stringify({ confirmation: 'DELETE 3', reason: 'approved' }) } },
  ]);
  assert.throws(() => service.bulkArchive([], 'reason'), /1 đến 100/);
  assert.throws(() => service.bulkArchive(Array.from({ length: 101 }, (_, i) => i + 1), 'reason'), /1 đến 100/);
  assert.throws(() => service.permanentlyDelete(3, 'delete 3', 'reason'), /không khớp/);
  assert.equal(calls.length, 4);
});

test('backend/network errors propagate unchanged: no fallback, retries, or success fabrication', async () => {
  for (const status of [401, 403, 404, 409, 503]) {
    const error = Object.assign(new Error('server rejected'), { status, isUncertain: status === 503 });
    const { service, calls } = harness(error);
    await assert.rejects(service.listUsers(), value => value === error);
    await assert.rejects(service.archiveUser(3, 'reason'), value => value === error);
    assert.equal(calls.length, 2);
  }
});

test('malformed list/history responses are errors, not invented empty results', async () => {
  await assert.rejects(harness([]).service.listUsers(), /không hợp lệ/);
  await assert.rejects(harness({ users: [], total: 5 }).service.listUsers(), /không hợp lệ/);
  await assert.rejects(harness({ logs: [], total: 0, page: 0, limit: 10 }).service.getUserAuditLogs(3), /không hợp lệ/);
});
