// Pure request/response contract; no browser storage or offline fallback.
const FILTER_KEYS = ['search', 'role', 'status', 'inactivity_days', 'active_within_days', 'login_state', 'created_from', 'created_to', 'active_from', 'active_to', 'sort'];

export function usersQuery(filters = {}) {
  const params = new URLSearchParams();
  params.set('page', String(Math.max(1, Math.trunc(Number(filters.page) || 1))));
  params.set('limit', String(Math.min(100, Math.max(1, Math.trunc(Number(filters.limit) || 20)))));
  for (const key of FILTER_KEYS) {
    const value = filters[key];
    if (value !== undefined && value !== null && String(value).trim() !== '' && value !== 'all') {
      params.set(key, key === 'search' ? String(value).trim() : String(value));
    }
  }
  return params.toString();
}

export function normalizeAdminUser(user) {
  return {
    ...user,
    name: user.name ?? user.fullName ?? '',
    fullName: user.name ?? user.fullName ?? '',
    role: String(user.role ?? '').toUpperCase(),
    status: user.status === 'blocked' ? 'BANNED' : String(user.status ?? '').toUpperCase(),
    studentId: user.student_id ?? user.studentId ?? '',
    avatar: user.avatar_url || user.avatar || '',
    authProvider: user.auth_provider ?? user.authProvider ?? null,
    createdAt: user.created_at ?? user.createdAt ?? null,
    lastLoginAt: user.last_login_at ?? user.lastLoginAt ?? null,
    lastActiveAt: user.last_active_at ?? user.lastActiveAt ?? null,
    trackingStartedAt: user.tracking_started_at ?? user.trackingStartedAt ?? null,
    deletedAt: user.deleted_at ?? user.deletedAt ?? null,
    deleteReason: user.delete_reason ?? user.deleteReason ?? null,
  };
}

export function loginHistoryLabel(user) {
  if (user.lastLoginAt) return null; // The caller renders the recorded timestamp.
  return user.trackingStartedAt ? 'Chưa từng đăng nhập' : 'Chưa có dữ liệu';
}

function normalizePage(data, key, normalize = value => value) {
  if (!data || !Array.isArray(data[key]) || !Number.isFinite(Number(data.total)) || Number(data.total) < 0 || !Number.isInteger(Number(data.page)) || Number(data.page) < 1 || !Number.isInteger(Number(data.limit)) || Number(data.limit) < 1) {
    throw new Error('Dữ liệu phân trang từ máy chủ không hợp lệ. Vui lòng tải lại.');
  }
  return { ...data, [key]: data[key].map(normalize), total: Number(data.total), page: Number(data.page), limit: Number(data.limit) };
}

const userPath = id => `/admin/users/${encodeURIComponent(String(id))}`;

export function createUserService(client, request) {
  const patch = (url, body) => request(url, { method: 'PATCH', body: JSON.stringify(body) });
  return {
    async listUsers(filters = {}) {
      return normalizePage(await client.get(`/admin/users?${usersQuery(filters)}`), 'users', normalizeAdminUser);
    },
    // Legacy directory consumers expect an array, never a page envelope.
    async getUsers(filters = {}) {
      const params = new URLSearchParams();
      for (const key of ['role', 'status', 'search']) {
        if (filters[key] && filters[key] !== 'all') params.set(key, String(filters[key]));
      }
      const data = await client.get(`/users${params.size ? `?${params}` : ''}`);
      const users = Array.isArray(data) ? data : data?.users;
      if (!Array.isArray(users)) throw new Error('Dữ liệu người dùng từ máy chủ không hợp lệ.');
      return users.map(normalizeAdminUser);
    },
    async getUserDetail(id) {
      const data = await client.get(userPath(id));
      if (!data?.user) throw new Error('Dữ liệu chi tiết tài khoản không hợp lệ.');
      return { ...data, user: normalizeAdminUser(data.user) };
    },
    async getUserById(id) {
      return (await this.getUserDetail(id)).user;
    },
    async getUserAuditLogs(id, { page = 1, limit = 10 } = {}) {
      return normalizePage(await client.get(`${userPath(id)}/audit-logs?${usersQuery({ page, limit })}`), 'logs');
    },
    changeRole(id, role, reason) {
      return patch(`${userPath(id)}/role`, { role, reason });
    },
    changeStatus(id, status, reason) {
      return patch(`${userPath(id)}/status`, { status, reason });
    },
    archiveUser(id, reason) {
      return client.delete(userPath(id), { body: JSON.stringify({ reason }) });
    },
    restoreUser(id, reason) {
      return client.post(`${userPath(id)}/restore`, { reason });
    },
    bulkArchive(ids, reason) {
      const uniqueIds = [...new Set(ids)];
      if (!uniqueIds.length || uniqueIds.length > 100) throw new Error('Chọn từ 1 đến 100 tài khoản để lưu trữ.');
      return client.post('/admin/users/bulk-archive', { ids: uniqueIds, reason });
    },
    permanentlyDelete(id, confirmation, reason) {
      if (confirmation !== `DELETE ${id}`) throw new Error('Nội dung xác nhận xóa vĩnh viễn không khớp.');
      return client.delete(`${userPath(id)}/permanent`, { body: JSON.stringify({ confirmation, reason }) });
    },
    updateUser(id, data) {
      return client.put(`/users/${encodeURIComponent(String(id))}`, data);
    },
  };
}
