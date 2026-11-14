import { useEffect, useRef, useState } from 'react';
import { Archive, Filter, RefreshCw, Search } from 'lucide-react';
import { toast } from 'sonner';
import userService from '../../services/userService';
import { loginHistoryLabel } from '../../services/adminUsersContract';
import { useAuth } from '../../context/AuthContext';
import { hasPermission, PERMISSIONS } from '../../routes/permissions';
import Select from '../../components/common/Select';
import Button from '../../components/common/Button';
import Badge from '../../components/common/Badge';
import Pagination from '../../components/common/Pagination';
import Avatar from '../../components/common/Avatar';
import AdminUserDetail, { UserStatusBadge } from './AdminUserDetail';
import { USER_ROLES, USER_STATUSES, roleLabel, statusLabel, displayDate, requestError } from './adminUsersPresentation';
import { AdminModal, AdminConfirmModal, UserActionsMenu } from './AdminUsersOverlays';

const INITIAL_QUERY = { page: 1, limit: 20, search: '', role: '', status: '', inactivity_days: '', active_within_days: '', login_state: '', created_from: '', created_to: '', active_from: '', active_to: '', sort: 'created_desc' };
const ACTION_TITLES = { role: 'Xác nhận đổi vai trò', status: 'Xác nhận đổi trạng thái', archive: 'Lưu trữ tài khoản', restore: 'Khôi phục tài khoản', bulk: 'Lưu trữ các tài khoản đã chọn', permanent: 'Xóa vĩnh viễn tài khoản' };
const ACTION_PERMISSIONS = { role: PERMISSIONS.ROLES_MANAGE, status: PERMISSIONS.USERS_BAN, archive: PERMISSIONS.USERS_DELETE, bulk: PERMISSIONS.USERS_DELETE, permanent: PERMISSIONS.USERS_DELETE, restore: PERMISSIONS.USERS_RESTORE };

function rangeError(query) {
  if (query.created_from && query.created_to && query.created_from > query.created_to) return 'Ngày đăng ký bắt đầu phải trước hoặc bằng ngày kết thúc.';
  if (query.active_from && query.active_to && query.active_from > query.active_to) return 'Ngày hoạt động bắt đầu phải trước hoặc bằng ngày kết thúc.';
  return '';
}

export default function AdminUsers() {
  const { user: currentUser } = useAuth();
  const [query, setQuery] = useState(INITIAL_QUERY);
  const [search, setSearch] = useState('');
  const [listState, setListState] = useState({ key: null, data: null, error: '' });
  const [refreshKey, setRefreshKey] = useState(0);
  const [selected, setSelected] = useState([]);
  const [detailId, setDetailId] = useState(null);
  const [action, setAction] = useState(null);
  const [actionValue, setActionValue] = useState('');
  const [reason, setReason] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [verificationMessage, setVerificationMessage] = useState('');
  const requestVersion = useRef(0);
  const mutationLock = useRef(false);
  const headerCheckbox = useRef(null);
  const canRead = hasPermission(currentUser?.role, PERMISSIONS.USERS_READ);
  const canAction = type => hasPermission(currentUser?.role, ACTION_PERMISSIONS[type]);
  const invalidRange = rangeError(query);
  const requestKey = `${JSON.stringify(query)}:${refreshKey}`;
  const searchPending = search.trim() !== query.search;
  const currentResult = listState.key === requestKey && !searchPending;
  const result = currentResult ? listState.data : null;
  const error = currentResult ? listState.error : '';
  const loading = canRead && !invalidRange && !currentResult;
  const users = result?.users || [];
  const isSelf = user => String(user.id) === String(currentUser?.id);
  const selectable = users.filter(user => user.status !== 'DELETED' && !isSelf(user) && canAction('bulk'));
  const allSelected = selectable.length > 0 && selectable.every(user => selected.includes(user.id));

  useEffect(() => {
    const timer = setTimeout(() => setQuery(previous => previous.search === search.trim() ? previous : { ...previous, search: search.trim(), page: 1 }), 350);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let active = true;
    const version = ++requestVersion.current;
    if (!canRead || invalidRange || searchPending) return;
    userService.listUsers(query).then(data => {
      if (!active || version !== requestVersion.current) return;
      const lastPage = Math.max(1, Math.ceil(data.total / data.limit));
      if (data.page > lastPage) setQuery(previous => ({ ...previous, page: lastPage }));
      else setListState({ key: requestKey, data, error: '' });
    }).catch(err => {
      if (active && version === requestVersion.current) setListState({ key: requestKey, data: null, error: requestError(err) });
    });
    return () => { active = false; };
  }, [query, requestKey, canRead, invalidRange, searchPending]);

  useEffect(() => {
    if (headerCheckbox.current) headerCheckbox.current.indeterminate = selected.length > 0 && !allSelected;
  }, [selected, allSelected]);

  const updateQuery = changes => {
    requestVersion.current++;
    setSelected([]);
    setQuery(previous => ({ ...previous, ...changes, page: 1 }));
  };
  const refresh = () => {
    requestVersion.current++;
    setSelected([]);
    setRefreshKey(value => value + 1);
  };
  const openAction = (type, user, detail) => {
    if (!canAction(type) || (user && isSelf(user))) return;
    if (type === 'permanent' && (user?.status !== 'DELETED' || detail?.can_permanently_delete !== true)) return;
    if (type === 'bulk' && (!selected.length || selected.length > 100)) return;
    setAction({ type, user, ids: type === 'bulk' ? [...selected] : undefined });
    setActionValue(type === 'role' ? user.role : type === 'status' ? user.status : '');
    setReason(''); setConfirmation(''); setConfirmed(false); setActionError(''); setUncertain(false);
  };
  const closeAction = () => {
    if (mutationLock.current) return;
    setAction(null); setActionError(''); setUncertain(false);
  };
  const validateAction = () => {
    if (!reason.trim()) return 'Vui lòng nhập lý do để lưu vào nhật ký quản trị.';
    if (reason.trim().length > 1000) return 'Lý do tối đa 1.000 ký tự.';
    if (action.type === 'role' && actionValue === action.user.role) return 'Hãy chọn vai trò mới.';
    if (action.type === 'status' && actionValue === action.user.status) return 'Hãy chọn trạng thái mới.';
    if (action.type === 'permanent' && confirmation !== `DELETE ${action.user.id}`) return `Nhập chính xác DELETE ${action.user.id} để xác nhận.`;
    return '';
  };
  const submitAction = async () => {
    if (!action || mutationLock.current || uncertain) return;
    const validation = validateAction();
    if (validation) { setActionError(validation); setConfirmed(false); return; }
    if (!canAction(action.type) || (action.user && isSelf(action.user))) { setActionError('Bạn không thể thực hiện thao tác này với tài khoản hiện tại.'); return; }
    mutationLock.current = true;
    setBusy(true); setActionError('');
    try {
      const id = action.user?.id;
      switch (action.type) {
        case 'role': await userService.changeRole(id, actionValue, reason.trim()); break;
        case 'status': await userService.changeStatus(id, actionValue, reason.trim()); break;
        case 'archive': await userService.archiveUser(id, reason.trim()); break;
        case 'restore': await userService.restoreUser(id, reason.trim()); break;
        case 'bulk': await userService.bulkArchive(action.ids, reason.trim()); break;
        case 'permanent': await userService.permanentlyDelete(id, confirmation, reason.trim()); break;
        default: throw new Error('Thao tác không hợp lệ.');
      }
      if (action.type === 'permanent') setDetailId(null);
      toast.success(action.type === 'restore' ? 'Đã khôi phục ở trạng thái vô hiệu hóa. Cần chủ động kích hoạt để cho phép đăng nhập.' : 'Máy chủ đã xác nhận cập nhật tài khoản.');
      setAction(null);
      refresh();
    } catch (err) {
      if (err.isUncertain) {
        const affected = action.ids ? action.ids.join(', ') : String(action.user.id);
        const message = `Chưa xác định được kết quả cho tài khoản #${affected}. Yêu cầu có thể đã được máy chủ xử lý. Không gửi lại thao tác; hãy tải lại, kiểm tra trạng thái và lịch sử tài khoản trước khi quyết định tiếp. Với thao tác lưu trữ, kiểm tra cả bộ lọc “Đã lưu trữ”.`;
        setActionError(message); setUncertain(true); setConfirmed(false); setVerificationMessage(message);
        refresh();
      } else {
        setActionError(requestError(err));
        if ([401, 403, 404, 409].includes(err.status)) refresh();
      }
    } finally {
      mutationLock.current = false;
      setBusy(false);
    }
  };
  const actionDescription = !action ? '' : action.type === 'bulk'
    ? `Lưu trữ ${action.ids.length} tài khoản đã chọn? Các tài khoản sẽ bị chặn đăng nhập. Dữ liệu liên quan được giữ lại. Lý do: ${reason.trim()}`
    : `${action.user.name || action.user.email} (#${action.user.id}) — ${action.type === 'role' ? `đổi từ ${roleLabel(action.user.role)} sang ${roleLabel(actionValue)}` : action.type === 'status' ? `đổi từ ${statusLabel(action.user.status)} sang ${statusLabel(actionValue)}` : action.type === 'restore' ? 'khôi phục ở trạng thái INACTIVE (vô hiệu hóa), không tự cho phép đăng nhập' : action.type === 'permanent' ? 'xóa vĩnh viễn, không thể hoàn tác' : 'lưu trữ tài khoản, chặn đăng nhập và giữ dữ liệu liên quan'}. Lý do: ${reason.trim()}`;
  const menuActions = user => [
    { label: 'Xem chi tiết & lịch sử', onClick: () => setDetailId(user.id) },
    ...(user.status === 'DELETED' ? [{ label: 'Khôi phục tài khoản', disabled: isSelf(user) || !canAction('restore'), onClick: () => openAction('restore', user) }] : [
      { label: 'Đổi vai trò…', disabled: isSelf(user) || !canAction('role'), onClick: () => openAction('role', user) },
      { label: 'Đổi trạng thái…', disabled: isSelf(user) || !canAction('status'), onClick: () => openAction('status', user) },
      { label: 'Lưu trữ tài khoản…', danger: true, disabled: isSelf(user) || !canAction('archive'), onClick: () => openAction('archive', user) },
    ]),
  ].map(item => ({ ...item, disabledReason: isSelf(user) ? 'Không thể thay đổi tài khoản đang đăng nhập.' : 'Bạn không có quyền thực hiện thao tác này.' }));

  if (!canRead) return <div role="alert" className="card p-6 text-sm text-red-700">Bạn không có quyền xem danh sách người dùng.</div>;
  return <div className="space-y-6 [&_select]:min-h-11">
    <header className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
      <div><h1 className="text-2xl font-bold text-text-dark">Quản lý người dùng</h1><p className="mt-1 text-sm text-warm-gray-600">Tra cứu tài khoản, kiểm soát truy cập và xem lịch sử quản trị.</p></div>
      <Button variant="outline" icon={RefreshCw} onClick={refresh} disabled={loading || busy}>Tải lại dữ liệu</Button>
    </header>
    {verificationMessage && <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900"><p>{verificationMessage}</p><button type="button" onClick={() => setVerificationMessage('')} className="mt-2 min-h-11 rounded-lg px-3 font-semibold underline focus-visible:ring-2 focus-visible:ring-burgundy-600">Ẩn thông báo</button></div>}
    <section className="card space-y-4 p-4" aria-label="Bộ lọc người dùng">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        <div className="md:col-span-2"><label htmlFor="admin-users-search" className="mb-1.5 block text-sm font-medium text-text-dark">Tìm theo tên, email hoặc MSSV / mã nhân viên</label><div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-warm-gray-500" aria-hidden="true" /><input id="admin-users-search" type="search" value={search} onChange={event => { if (event.target.value.trim() !== query.search) requestVersion.current++; setSelected([]); setSearch(event.target.value); }} placeholder="Nhập tên, email, MSSV…" className="input-field min-h-11 pl-10" autoComplete="off" /></div></div>
        <Select label="Vai trò" aria-label="Lọc theo vai trò" value={query.role} onChange={event => updateQuery({ role: event.target.value })} options={[{ value: '', label: 'Tất cả vai trò' }, ...USER_ROLES]} />
        <Select label="Trạng thái" aria-label="Lọc theo trạng thái" value={query.status} onChange={event => updateQuery({ status: event.target.value })} options={[{ value: '', label: 'Tất cả · trừ đã lưu trữ' }, ...USER_STATUSES]} />
        <Select label="Khoảng hoạt động" aria-label="Lọc khoảng hoạt động" value={query.inactivity_days ? `inactive:${query.inactivity_days}` : query.active_within_days ? `active:${query.active_within_days}` : ''} onChange={event => { const [kind, days] = event.target.value.split(':'); updateQuery({ inactivity_days: kind === 'inactive' ? days : '', active_within_days: kind === 'active' ? days : '' }); }} options={[{ value: '', label: 'Không giới hạn hoạt động' }, ...[30, 60, 90, 180].map(days => ({ value: `inactive:${days}`, label: `Không hoạt động ≥ ${days} ngày` })), ...[30, 60, 90, 180].map(days => ({ value: `active:${days}`, label: `Hoạt động trong ${days} ngày` }))]} />
        <Select label="Dữ liệu đăng nhập" aria-label="Lọc lịch sử đăng nhập" value={query.login_state} onChange={event => updateQuery({ login_state: event.target.value })} options={[{ value: '', label: 'Tất cả dữ liệu đăng nhập' }, { value: 'logged_in', label: 'Đã từng đăng nhập' }, { value: 'never', label: 'Chưa từng đăng nhập · đã theo dõi' }, { value: 'unknown', label: 'Chưa có dữ liệu theo dõi' }]} />
        <Select label="Sắp xếp" aria-label="Sắp xếp người dùng" value={query.sort} onChange={event => updateQuery({ sort: event.target.value })} options={[{ value: 'created_desc', label: 'Đăng ký mới nhất' }, { value: 'created_asc', label: 'Đăng ký cũ nhất' }, { value: 'last_active_desc', label: 'Hoạt động gần nhất' }, { value: 'last_active_asc', label: 'Hoạt động lâu nhất' }]} />
        <Select label="Số tài khoản mỗi trang" aria-label="Số tài khoản mỗi trang" value={query.limit} onChange={event => updateQuery({ limit: Number(event.target.value) })} options={[10, 20, 50, 100].map(value => ({ value, label: `${value} tài khoản / trang` }))} />
      </div>
      <details className="border-t border-cream-300 pt-2"><summary className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-semibold text-burgundy-800"><Filter className="h-4 w-4" aria-hidden="true" />Lọc theo ngày đăng ký & hoạt động</summary><p className="mb-2 text-xs text-warm-gray-600">Khoảng ngày bao gồm ngày bắt đầu và kết thúc, áp dụng theo UTC trên máy chủ.</p><div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">{[
        ['created_from', 'Đăng ký từ ngày'], ['created_to', 'Đăng ký đến ngày'], ['active_from', 'Hoạt động từ ngày'], ['active_to', 'Hoạt động đến ngày'],
      ].map(([key, label]) => <div key={key}><label htmlFor={`users-${key}`} className="mb-1.5 block text-sm font-medium text-text-dark">{label}</label><input id={`users-${key}`} type="date" value={query[key]} onChange={event => updateQuery({ [key]: event.target.value })} className="input-field min-h-11 min-w-0" aria-invalid={!!invalidRange} aria-describedby={invalidRange ? 'users-range-error' : undefined} /></div>)}</div></details>
      {invalidRange && <p id="users-range-error" role="alert" className="text-sm text-red-700">{invalidRange}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-warm-gray-600">Lọc và sắp xếp trên máy chủ. Không suy đoán hoạt động khi thiếu dữ liệu theo dõi.</p><Button variant="ghost" onClick={() => { setSearch(''); updateQuery(INITIAL_QUERY); }}>Xóa bộ lọc</Button></div>
    </section>
    <section className="card overflow-hidden" aria-label="Danh sách tài khoản" aria-busy={loading}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-cream-300 bg-cream-100 px-4 py-3">
        <p className="text-sm text-warm-gray-700" aria-live="polite">{loading ? 'Đang tải từ máy chủ…' : result ? `${result.total.toLocaleString('vi-VN')} tài khoản phù hợp · Trang ${result.page}/${Math.max(1, Math.ceil(result.total / result.limit))}` : 'Chưa tải được danh sách'}</p>
        <div className="flex flex-wrap items-center gap-3"><span className="text-xs text-warm-gray-600">Đã chọn {selected.length}/100 · chỉ trang hiện tại</span>{canAction('bulk') && <Button variant="outline" icon={Archive} disabled={!selected.length || loading || busy} onClick={() => openAction('bulk')}>Lưu trữ đã chọn</Button>}</div>
      </div>
      {error ? <div role="alert" className="space-y-3 p-6"><p className="text-sm text-red-700">{error}</p><Button variant="outline" onClick={refresh}>Thử tải lại</Button></div> : invalidRange ? <p className="p-6 text-sm text-warm-gray-600">Điều chỉnh khoảng ngày để tải dữ liệu.</p> : <div className="overflow-x-auto">
        <table className="w-full text-left text-sm text-warm-gray-600"><caption className="sr-only">Tài khoản theo bộ lọc hiện tại; chọn tối đa 100 tài khoản để lưu trữ. Cuộn ngang để xem tất cả cột.</caption><thead className="bg-cream-200 text-xs font-semibold uppercase text-warm-gray-700"><tr>
          <th scope="col" className="px-2 py-2"><label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center"><input ref={headerCheckbox} type="checkbox" checked={allSelected} disabled={loading || !selectable.length} onChange={event => setSelected(event.target.checked ? selectable.slice(0, 100).map(user => user.id) : [])} aria-label="Chọn tài khoản có thể lưu trữ trên trang hiện tại" className="h-4 w-4 accent-burgundy-700" /></label></th>
          {['Tài khoản', 'MSSV / Mã NV', 'Vai trò', 'Trạng thái', 'Ngày đăng ký', 'Đăng nhập gần nhất', 'Hoạt động gần nhất', 'Thao tác'].map(label => <th key={label} scope="col" className="whitespace-nowrap px-4 py-3">{label}</th>)}
        </tr></thead><tbody className="divide-y divide-cream-300">
          {loading ? <tr><td colSpan={9} className="px-6 py-12 text-center"><span role="status">Đang tải tài khoản…</span></td></tr> : !users.length ? <tr><td colSpan={9} className="px-6 py-12 text-center">Không tìm thấy tài khoản phù hợp. Hãy thử thay đổi bộ lọc.</td></tr> : users.map(user => <tr key={user.id} className="hover:bg-cream-100">
            <td className="px-2 py-2"><label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center"><input type="checkbox" checked={selected.includes(user.id)} disabled={isSelf(user) || user.status === 'DELETED' || !canAction('bulk') || (!selected.includes(user.id) && selected.length >= 100)} onChange={event => setSelected(previous => event.target.checked ? [...previous, user.id] : previous.filter(id => id !== user.id))} aria-label={`Chọn ${user.name || user.email} để lưu trữ`} className="h-4 w-4 accent-burgundy-700" /></label></td>
            <td className="px-4 py-3"><div className="flex min-w-56 items-center gap-3"><Avatar name={user.name} src={user.avatar} size="sm" /><div className="min-w-0"><button type="button" onClick={() => setDetailId(user.id)} className="min-h-11 text-left font-semibold text-text-dark underline-offset-4 hover:text-burgundy-800 hover:underline focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burgundy-600">{user.name || 'Chưa có tên'}{isSelf(user) && <span className="ml-1 text-xs font-normal text-warm-gray-500">(Bạn)</span>}</button><p className="break-all text-xs text-warm-gray-600">{user.email}</p></div></div></td>
            <td className="whitespace-nowrap px-4 py-3 font-mono text-xs">{user.studentId || 'Chưa có dữ liệu'}</td>
            <td className="whitespace-nowrap px-4 py-3"><Badge variant={user.role === 'ADMIN' ? 'burgundy' : user.role === 'STAFF' ? 'info' : 'default'}>{roleLabel(user.role)}</Badge></td>
            <td className="whitespace-nowrap px-4 py-3"><UserStatusBadge status={user.status} /></td>
            <td className="whitespace-nowrap px-4 py-3 text-xs">{displayDate(user.createdAt)}</td>
            <td className="whitespace-nowrap px-4 py-3 text-xs">{user.lastLoginAt ? displayDate(user.lastLoginAt) : loginHistoryLabel(user)}</td>
            <td className="whitespace-nowrap px-4 py-3 text-xs">{displayDate(user.lastActiveAt)}</td>
            <td className="px-4 py-3"><UserActionsMenu user={user} actions={menuActions(user)} disabled={busy} /></td>
          </tr>)}
        </tbody></table>
      </div>}
      {result && !loading && <div className="overflow-x-auto border-t border-cream-300 px-4 pb-4 [&_button]:min-h-11 [&_button]:min-w-11"><Pagination current={result.page} total={result.total} perPage={result.limit} onPageChange={page => { requestVersion.current++; setSelected([]); setQuery(previous => ({ ...previous, page })); }} /></div>}
    </section>
    {detailId !== null && !action && <AdminUserDetail key={detailId} id={detailId} isOpen={true} onClose={() => setDetailId(null)} onAction={openAction} currentUserId={currentUser?.id} refreshKey={refreshKey} canAction={canAction} />}
    <AdminModal isOpen={!!action && !confirmed} onClose={closeAction} closeDisabled={busy} title={ACTION_TITLES[action?.type] || 'Thao tác tài khoản'} size="md">
      {action && <div className="space-y-4">
        {uncertain ? <><p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">{actionError}</p><p className="text-sm text-warm-gray-600">Danh sách đang được tải lại từ máy chủ. Đóng hộp thoại để xem chi tiết và lịch sử từng tài khoản; không có nút gửi lại yêu cầu chưa rõ kết quả.</p><div className="flex flex-wrap justify-end gap-2"><Button variant="outline" onClick={refresh}>Tải lại để kiểm tra</Button><Button onClick={() => { if (action.user) setDetailId(action.user.id); closeAction(); }}>Đóng & kiểm tra</Button></div></> : <form onSubmit={event => { event.preventDefault(); const validation = validateAction(); setActionError(validation); if (!validation) setConfirmed(true); }} className="space-y-4">
          <p className="break-words text-sm text-warm-gray-700">{action.type === 'bulk' ? `${action.ids.length} tài khoản trên trang hiện tại sẽ được lưu trữ. Không có thao tác đổi quyền hoặc xóa vĩnh viễn hàng loạt.` : `${action.user.name || action.user.email} · #${action.user.id}`}</p>
          {action.type === 'role' && <Select label="Vai trò mới" aria-label="Vai trò mới" value={actionValue} onChange={event => setActionValue(event.target.value)} options={USER_ROLES} />}
          {action.type === 'status' && <Select label="Trạng thái mới" aria-label="Trạng thái mới" value={actionValue} onChange={event => setActionValue(event.target.value)} options={USER_STATUSES.filter(option => option.value !== 'DELETED')} />}
          {action.type === 'restore' && <p className="rounded-lg bg-cream-100 p-3 text-sm text-warm-gray-700">Khôi phục đặt tài khoản về INACTIVE (vô hiệu hóa), chưa được đăng nhập. Muốn cho phép đăng nhập, kiểm tra tài khoản rồi đổi trạng thái sang Hoạt động bằng thao tác riêng.</p>}
          {(action.type === 'archive' || action.type === 'bulk') && <p className="text-sm text-warm-gray-600">Lưu trữ sẽ chặn đăng nhập và thu hồi phiên truy cập. Dữ liệu liên quan được giữ lại; có thể khôi phục sau.</p>}
          {action.type === 'role' && <p className="text-sm text-warm-gray-600">Đổi quyền tác động đến quyền truy cập hệ thống. Máy chủ bảo vệ tài khoản quản trị viên cuối cùng và kiểm tra quyền thực tế.</p>}
          {action.type === 'permanent' && <><p className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">Xóa vĩnh viễn không thể hoàn tác. Máy chủ kiểm tra lại dữ liệu phụ thuộc tại thời điểm xóa.</p><div><label htmlFor="users-delete-confirmation" className="mb-1.5 block text-sm font-medium text-text-dark">Nhập chính xác <strong>DELETE {action.user.id}</strong></label><input id="users-delete-confirmation" value={confirmation} onChange={event => setConfirmation(event.target.value)} className="input-field min-h-11 font-mono" autoComplete="off" spellCheck={false} /></div></>}
          <div><label htmlFor="users-action-reason" className="mb-1.5 block text-sm font-medium text-text-dark">Lý do <span className="text-red-700">*</span></label><textarea id="users-action-reason" value={reason} onChange={event => setReason(event.target.value)} rows={3} maxLength={1000} required className="input-field min-h-24 resize-y" placeholder="Mô tả lý do để lưu vào nhật ký quản trị" aria-describedby={actionError ? 'users-action-error' : undefined} /></div>
          {actionError && <p id="users-action-error" role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{actionError}</p>}
          <div className="flex justify-end gap-3"><Button type="button" variant="ghost" onClick={closeAction}>Hủy</Button><Button type="submit" variant={['archive', 'bulk', 'permanent'].includes(action.type) ? 'danger' : 'primary'}>Tiếp tục xác nhận</Button></div>
        </form>}
      </div>}
    </AdminModal>
    <AdminConfirmModal isOpen={!!action && confirmed} onClose={() => { if (!mutationLock.current) { setConfirmed(false); setActionError(''); } }} onConfirm={submitAction} title={ACTION_TITLES[action?.type]} message={actionDescription} confirmText={action?.type === 'permanent' ? 'Xóa vĩnh viễn' : 'Xác nhận thực hiện'} variant={['archive', 'bulk', 'permanent'].includes(action?.type) ? 'danger' : 'primary'} loading={busy} loadingText="Đang chờ máy chủ…" error={actionError} />
  </div>;
}
