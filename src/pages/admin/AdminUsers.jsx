import { useState, useEffect } from 'react';
import { Search, Lock, Unlock, UserCheck, KeyRound } from 'lucide-react';
import adminService from '../../services/adminService';
import { useAuth } from '../../context/AuthContext';
import Select from '../../components/common/Select';
import Badge from '../../components/common/Badge';
import Pagination from '../../components/common/Pagination';
import Avatar from '../../components/common/Avatar';
import { ConfirmModal, Modal } from '../../components/common/Modal';
import Input from '../../components/common/Input';
import Button from '../../components/common/Button';
import { formatDate } from '../../utils';
import { toast } from 'sonner';

export default function AdminUsers() {
  const [users, setUsers] = useState([]);
  const { user: currentUser } = useAuth();
  const [total, setTotal] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [mutating, setMutating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [actionUser, setActionUser] = useState(null);
  const [resetUser, setResetUser] = useState(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirmation, setResetConfirmation] = useState('');
  const perPage = 10;

  useEffect(() => {
    let active = true;
    setLoading(true); setLoadError(''); setTotal(null); setUsers([]);
    const timer = setTimeout(async () => {
      try {
        const data = await adminService.getUsersPage({ page, limit: perPage, search: search.trim(), role: roleFilter, status: statusFilter });
        if (!active) return;
        setTotal(data.total);
        if (page > Math.max(1, Math.ceil(data.total / perPage))) { setPage(Math.max(1, Math.ceil(data.total / perPage))); return; }
        setUsers(data.users);
      } catch (err) {
        if (active) setLoadError(err.message || 'Không thể tải danh sách tài khoản.');
      } finally { if (active) setLoading(false); }
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [page, search, roleFilter, statusFilter, reload]);

  const handleToggleBlock = async () => {
    if (!actionUser || mutating) return;
    setMutating(true);
    try {
      await adminService.changeUserStatus(actionUser.id, actionUser.status === 'blocked' ? 'ACTIVE' : 'BANNED');
      toast.success('Đã cập nhật trạng thái tài khoản.');
      setReload(v => v+1);
    } catch (err) { toast.error(err.message || 'Không thể cập nhật trạng thái'); }
    finally { setMutating(false); setActionUser(null); }
  };

  const handleChangeRole = async (userId, newRole) => {
    const target = users.find(u => u.id === userId);
    if (!target || mutating || target.role === newRole) return;
    setMutating(true);
    try {
      await adminService.changeUserStatus(userId, target.rawStatus, newRole);
      toast.success('Đã cập nhật vai trò.');
      setReload(v => v+1);
    } catch (err) { toast.error(err.message || 'Không thể đổi vai trò'); }
    finally { setMutating(false); }
  };

  const handleResetPassword = async event => {
    event.preventDefault();
    if (!resetUser || mutating) return;
    if (resetPassword.length < 12 || !/[a-z]/.test(resetPassword) || !/[A-Z]/.test(resetPassword) || !/[0-9]/.test(resetPassword) || !/[^A-Za-z0-9]/.test(resetPassword)) {
      toast.error('Mật khẩu phải dài ít nhất 12 ký tự và gồm chữ hoa, chữ thường, số, ký tự đặc biệt.');
      return;
    }
    if (resetPassword !== resetConfirmation) {
      toast.error('Mật khẩu xác nhận không khớp.');
      return;
    }
    setMutating(true);
    try {
      await adminService.resetLocalUserPassword(resetUser.id, resetPassword);
      toast.success('Đã reset mật khẩu và thu hồi các phiên cũ.');
      setResetUser(null);
      setResetPassword('');
      setResetConfirmation('');
    } catch (err) { toast.error(err.message || 'Không thể reset mật khẩu'); }
    finally { setMutating(false); }
  };

  const totalPages = Math.max(1, Math.ceil((total ?? 0) / perPage));
  const paginated = users;

  const roleBadge = (role) => {
    switch (role) {
      case 'ADMIN':
        return <Badge variant="burgundy">Quản trị viên</Badge>;
      case 'STAFF':
        return <Badge variant="info">Nhân viên DNTU</Badge>;
      case 'USER':
      default:
        return <Badge variant="default">Sinh viên / Người dùng</Badge>;
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-text-dark">Quản lý người dùng</h1>
          <p className="text-sm text-warm-gray-500">Quản trị tài khoản sinh viên, cán bộ giảng viên và phân quyền hệ thống</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold px-3 py-1.5 bg-cream-200 text-warm-gray-700 rounded-full border border-cream-300">
            Tổng theo bộ lọc: {total ?? '—'} tài khoản
          </span>
        </div>
      </div>

      {/* Filter and Search Bar */}
      <div className="card p-4 flex flex-col sm:flex-row gap-3">
        <div className="flex-1 relative">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-warm-gray-400" />
          <input
            type="text"
            value={search}
            onChange={e => { setSearch(e.target.value); setPage(1); }}
            placeholder="Tìm theo tên, email, MSSV / Mã cán bộ..."
            className="w-full pl-10 pr-4 py-2 bg-cream-100 border border-cream-300 rounded-button text-sm text-text-dark placeholder-warm-gray-400 focus:outline-none focus:ring-2 focus:ring-burgundy-500/20 focus:border-burgundy-700 transition-colors"
          />
        </div>
        <div className="w-full sm:w-44">
          <Select
            options={[
              { value: 'all', label: 'Tất cả vai trò' },
              { value: 'USER', label: 'Sinh viên / User' },
              { value: 'STAFF', label: 'Nhân viên / Staff' },
              { value: 'ADMIN', label: 'Quản trị viên / Admin' },
            ]}
            value={roleFilter}
            onChange={e => { setRoleFilter(e.target.value); setPage(1); }}
          />
        </div>
        <div className="w-full sm:w-44">
          <Select
            options={[
              { value: 'all', label: 'Tất cả trạng thái' },
              { value: 'active', label: 'Hoạt động' },
              { value: 'blocked', label: 'Bị khóa' },
            ]}
            value={statusFilter}
            onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
          />
        </div>
      </div>

      {loadError && <div role="alert" className="surface p-4 text-red-700 text-sm">{loadError} <button className="underline" onClick={() => setReload(v => v+1)}>Thử lại</button></div>}
      {/* Table */}
      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-warm-gray-600">
            <thead className="bg-cream-200 text-warm-gray-700 uppercase text-xs font-semibold">
              <tr>
                <th className="px-6 py-3.5">Họ tên</th>
                <th className="px-6 py-3.5">MSSV / Mã NV</th>
                <th className="px-6 py-3.5">Email</th>
                <th className="px-6 py-3.5">Vai trò</th>
                <th className="px-6 py-3.5 text-center">Số bài đăng</th>
                <th className="px-6 py-3.5">Ngày tham gia</th>
                <th className="px-6 py-3.5">Trạng thái</th>
                <th className="px-6 py-3.5 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-cream-300">
              {loading ? (
                [1, 2, 3, 4, 5].map(i => (
                  <tr key={i}>
                    <td colSpan={8} className="px-6 py-4">
                      <div className="h-6 bg-cream-200 rounded animate-pulse" />
                    </td>
                  </tr>
                ))
              ) : paginated.length > 0 ? (
                paginated.map(user => {
                  const isBlocked = user.status === 'blocked';
                  const postCount = user.post_count ?? '—';

                  return (
                    <tr key={user.id} className="hover:bg-cream-100 transition-colors">
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center gap-3">
                          <Avatar name={user.name} src={user.avatar} size="sm" />
                          <div>
                            <div className="font-semibold text-text-dark">{user.name}</div>
                            {user.faculty && (
                              <div className="text-xs text-warm-gray-400">{user.faculty}</div>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap font-mono text-xs text-warm-gray-700 font-medium">
                        {user.studentId || '—'}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-xs text-warm-gray-600 font-mono">
                        {user.email}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {roleBadge(user.role)}
                        </div>
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-center">
                        <span className="inline-flex items-center justify-center px-2 py-0.5 text-xs font-bold rounded-full bg-cream-200 text-warm-gray-700">
                          {postCount}
                        </span>
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-xs text-warm-gray-500 font-mono">
                        {formatDate(user.createdAt)}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap">
                        {isBlocked ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-700 border border-red-200">
                            <Lock className="w-3 h-3" /> Bị khóa
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                            <UserCheck className="w-3 h-3" /> Hoạt động
                          </span>
                        )}
                      </td>

                      <td className="px-6 py-4 whitespace-nowrap text-right">
                        <div className="flex items-center justify-end gap-2">
                          {/* Change role select dropdown */}
                          <select
                            value={user.role}
                            disabled={mutating || String(user.id) === String(currentUser?.id)}
                            onChange={e => handleChangeRole(user.id, e.target.value)}
                            aria-label={`Thay đổi vai trò cho ${user.name}`}
                            className="text-xs font-medium bg-white border border-cream-300 rounded px-2 py-1 text-text-dark hover:border-burgundy-500 focus:outline-none focus:ring-1 focus:ring-burgundy-500 transition-colors"
                          >
                            <option value="USER">USER</option>
                            <option value="STAFF">STAFF</option>
                            <option value="ADMIN">ADMIN</option>
                          </select>

                          {user.auth_provider === 'LOCAL' && String(user.id) !== String(currentUser?.id) && (
                            <button
                              disabled={mutating}
                              onClick={() => setResetUser(user)}
                              className="p-1.5 rounded text-burgundy-800 hover:bg-cream-200 transition-colors disabled:opacity-50"
                              title="Reset mật khẩu tài khoản local"
                              aria-label={`Reset mật khẩu cho ${user.name}`}
                            >
                              <KeyRound className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            disabled={mutating || String(user.id) === String(currentUser?.id)}
                            onClick={() => setActionUser(user)}
                            className={`p-1.5 rounded transition-colors ${
                              isBlocked
                                ? 'text-emerald-700 hover:bg-emerald-100'
                                : 'text-red-700 hover:bg-red-100'
                            }`}
                            title={isBlocked ? 'Mở khóa tài khoản' : 'Khóa tài khoản'}
                          >
                            {isBlocked ? (
                              <Unlock className="w-4 h-4" />
                            ) : (
                              <Lock className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center text-warm-gray-400">
                    {loadError ? 'Chưa tải được danh sách.' : 'Không tìm thấy người dùng phù hợp.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="p-4 border-t border-cream-300 flex justify-end">
            <Pagination
              currentPage={page}
              totalPages={totalPages}
              onPageChange={setPage}
            />
          </div>
        )}
      </div>

      {/* Confirmation Modal for Lock / Unlock */}
      <ConfirmModal
        isOpen={!!actionUser}
        onClose={() => setActionUser(null)}
        onConfirm={handleToggleBlock}
        title={actionUser?.status === 'blocked' ? 'Mở khóa tài khoản' : 'Khóa tài khoản người dùng'}
        message={
          actionUser?.status === 'blocked'
            ? `Bạn có chắc chắn muốn mở khóa tài khoản "${actionUser?.name}" (${actionUser?.email}) không? Người này sẽ có thể đăng nhập lại.`
            : `Bạn có chắc chắn muốn khóa tài khoản "${actionUser?.name}" (${actionUser?.email}) không? Người này sẽ bị chặn đăng nhập.`
        }
        confirmText={actionUser?.status === 'blocked' ? 'Mở khóa ngay' : 'Khóa tài khoản'}
        variant={actionUser?.status === 'blocked' ? 'primary' : 'danger'}
      />

      <Modal isOpen={!!resetUser} onClose={() => { if (!mutating) setResetUser(null); }} title="Reset mật khẩu tài khoản" size="sm" closeDisabled={mutating}>
        <form onSubmit={handleResetPassword} className="space-y-4">
          <p className="text-sm text-warm-gray-600">Đặt mật khẩu mới cho <strong>{resetUser?.name}</strong> ({resetUser?.email}). Các phiên đăng nhập hiện tại sẽ bị thu hồi.</p>
          <Input label="Mật khẩu mới" type="password" value={resetPassword} onChange={event => setResetPassword(event.target.value)} autoComplete="new-password" disabled={mutating} />
          <Input label="Xác nhận mật khẩu mới" type="password" value={resetConfirmation} onChange={event => setResetConfirmation(event.target.value)} autoComplete="new-password" disabled={mutating} />
          <p className="text-xs text-warm-gray-500">Tối thiểu 12 ký tự, gồm chữ hoa, chữ thường, số và ký tự đặc biệt.</p>
          <div className="flex justify-end gap-3">
            <Button type="button" variant="ghost" onClick={() => setResetUser(null)} disabled={mutating}>Hủy</Button>
            <Button type="submit" loading={mutating} loadingText="Đang reset...">Reset mật khẩu</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
