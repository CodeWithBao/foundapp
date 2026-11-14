import { useEffect, useState } from 'react';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import userService from '../../services/userService';
import { loginHistoryLabel } from '../../services/adminUsersContract';
import Badge from '../../components/common/Badge';
import Button from '../../components/common/Button';
import Pagination from '../../components/common/Pagination';
import { AdminModal } from './AdminUsersOverlays';

import { roleLabel, displayDate, requestError, statusLabel } from './adminUsersPresentation';

export function UserStatusBadge({ status }) {
  return <Badge variant={status === 'ACTIVE' ? 'success' : status === 'BANNED' ? 'danger' : 'default'}>{statusLabel(status)}</Badge>;
}

const DEPENDENCY_LABELS = {
  items: 'Bài đăng / vật phẩm', claims: 'Yêu cầu nhận lại', handovers: 'Biên bản bàn giao', reports: 'Báo cáo',
  tickets: 'Phiếu hỗ trợ', messages: 'Tin nhắn', conversations: 'Cuộc trò chuyện', notifications: 'Thông báo',
  saved_items: 'Vật phẩm đã lưu', audit_logs: 'Nhật ký quản trị',
  claim_evidences: 'Minh chứng yêu cầu nhận lại', item_images: 'Ảnh vật phẩm', handover_records: 'Biên bản bàn giao',
  chat_conversations: 'Cuộc trò chuyện', chat_messages: 'Tin nhắn trò chuyện', chat_reports: 'Báo cáo trò chuyện',
  support_tickets: 'Phiếu hỗ trợ', support_ticket_messages: 'Trao đổi hỗ trợ', uploaded_images: 'Ảnh đã tải lên',
  audit_actor_references: 'Nhật ký do tài khoản thực hiện', account_archive_actor_references: 'Tài khoản đã lưu trữ bởi người này',
  password_reset_tokens: 'Yêu cầu khôi phục mật khẩu',
};

export default function AdminUserDetail({ id, isOpen, onClose, onAction, currentUserId, refreshKey, canAction }) {
  const [detailState, setDetailState] = useState({ key: null, data: null, error: '' });
  const [revision, setRevision] = useState(0);
  const [historyState, setHistoryState] = useState({ key: null, data: null, error: '' });
  const [historyPage, setHistoryPage] = useState(1);
  const detailKey = `${id}:${refreshKey}:${revision}`;
  const detail = detailState.key === detailKey ? detailState.data : null;
  const error = detailState.key === detailKey ? detailState.error : '';
  const loading = detailState.key !== detailKey;
  const historyKey = `${detailKey}:${historyPage}`;
  const history = historyState.key === historyKey ? historyState.data : null;
  const historyError = historyState.key === historyKey ? historyState.error : '';
  const historyLoading = historyState.key !== historyKey;
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    userService.getUserDetail(id).then(data => { if (active) setDetailState({ key: detailKey, data, error: '' }); })
      .catch(err => { if (active) setDetailState({ key: detailKey, data: null, error: requestError(err) }); });
    return () => { active = false; };
  }, [id, isOpen, detailKey]);
  useEffect(() => {
    if (!isOpen || !detail) return;
    let active = true;
    userService.getUserAuditLogs(id, { page: historyPage, limit: 10 }).then(data => {
      if (!active) return;
      const lastPage = Math.max(1, Math.ceil(data.total / data.limit));
      if (data.page > lastPage) setHistoryPage(lastPage);
      else setHistoryState({ key: historyKey, data, error: '' });
    }).catch(err => { if (active) setHistoryState({ key: historyKey, data: null, error: requestError(err) }); });
    return () => { active = false; };
  }, [id, isOpen, detail, historyPage, historyKey]);
  const user = detail?.user;
  const self = user && String(user.id) === String(currentUserId);
  const archived = user?.status === 'DELETED';
  const field = (label, value) => <div><dt className="text-xs font-medium text-warm-gray-500">{label}</dt><dd className="mt-1 break-words text-sm text-text-dark">{value || 'Chưa có dữ liệu'}</dd></div>;
  return <AdminModal isOpen={isOpen} onClose={onClose} title="Chi tiết tài khoản" size="xl">
    <div className="space-y-6">
      {loading && <p role="status" className="text-sm text-warm-gray-600">Đang tải chi tiết từ máy chủ…</p>}
      {error && <div role="alert" className="space-y-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700"><p>{error}</p><Button variant="outline" onClick={() => setRevision(value => value + 1)}>Tải lại chi tiết</Button></div>}
      {user && <>
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-cream-300 pb-4">
          <div className="min-w-0"><h3 className="break-words text-lg font-bold text-text-dark">{user.name || 'Chưa có tên'}</h3><p className="break-all text-sm text-warm-gray-600">{user.email}</p><p className="mt-1 text-xs text-warm-gray-500">ID: {user.id}{self ? ' · Tài khoản của bạn' : ''}</p></div>
          <UserStatusBadge status={user.status} />
        </div>
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {field('MSSV / Mã nhân viên', user.studentId)}
          {field('Vai trò', roleLabel(user.role))}
          {field('Điện thoại', user.phone)}
          {field('Ngày đăng ký', displayDate(user.createdAt))}
          {field('Đăng nhập gần nhất', user.lastLoginAt ? displayDate(user.lastLoginAt) : loginHistoryLabel(user))}
          {field('Hoạt động gần nhất', displayDate(user.lastActiveAt))}
          {field('Bắt đầu ghi nhận hoạt động', displayDate(user.trackingStartedAt))}
          {field('Phương thức đăng nhập', user.authProvider)}
          {archived && field('Ngày lưu trữ', displayDate(user.deletedAt))}
          {archived && field('Lý do lưu trữ', user.deleteReason)}
        </dl>
        <p className="rounded-lg bg-cream-100 p-3 text-xs text-warm-gray-600">Không có thời gian hoạt động không đồng nghĩa với không hoạt động. Chỉ hiển thị “Chưa từng đăng nhập” khi máy chủ đã bắt đầu ghi nhận và chưa có lần đăng nhập nào.</p>
        <div className="flex flex-wrap gap-2">
          {!archived && <><Button variant="outline" disabled={self || !canAction('role')} onClick={() => onAction('role', user)}>Đổi vai trò</Button><Button variant="outline" disabled={self || !canAction('status')} onClick={() => onAction('status', user)}>Đổi trạng thái</Button><Button variant="danger" disabled={self || !canAction('archive')} onClick={() => onAction('archive', user)}>Lưu trữ tài khoản</Button></>}
          {archived && <Button variant="outline" disabled={self || !canAction('restore')} onClick={() => onAction('restore', user)}>Khôi phục tài khoản</Button>}
        </div>
        {self && <p className="text-xs text-warm-gray-600">Không thể thay đổi quyền, trạng thái hoặc xóa tài khoản đang đăng nhập tại đây. Máy chủ kiểm tra quản trị viên cuối cùng và mọi ràng buộc khác.</p>}
        <section className="rounded-xl border border-cream-300 bg-cream-100 p-4" aria-labelledby="user-password-help">
          <h3 id="user-password-help" className="font-semibold text-text-dark">Khôi phục quyền truy cập an toàn</h3>
          <p className="mt-2 text-sm text-warm-gray-600">{String(user.authProvider).toUpperCase() === 'GOOGLE' ? 'Tài khoản này sử dụng Google. Hướng dẫn chủ tài khoản khôi phục tài khoản qua Google hoặc bộ phận CNTT của trường.' : 'Hướng dẫn chủ tài khoản liên hệ bộ phận CNTT và xác minh danh tính để sử dụng quy trình khôi phục mật khẩu an toàn đã được cấu hình.'}</p>
          <p className="mt-2 text-xs text-warm-gray-600">Trang này không đặt mật khẩu mặc định, không gửi liên kết và không xác nhận đã gửi email khôi phục. Không chia sẻ mật khẩu qua kênh hỗ trợ.</p>
        </section>
        <section className="space-y-3" aria-labelledby="user-dependencies">
          <h3 id="user-dependencies" className="font-semibold text-text-dark">Dữ liệu liên quan & điều kiện xóa</h3>
          {detail.dependencies && typeof detail.dependencies === 'object' ? <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">{Object.entries(detail.dependencies).map(([key, count]) => <div key={key} className="flex justify-between gap-3 rounded-lg border border-cream-300 px-3 py-2 text-sm"><dt className="break-words text-warm-gray-600">{DEPENDENCY_LABELS[key] || key}</dt><dd className="font-semibold text-text-dark">{String(count)}</dd></div>)}</dl> : <p className="text-sm text-warm-gray-500">Chưa có dữ liệu về các ràng buộc.</p>}
          <p className="text-sm text-warm-gray-600">{detail.can_permanently_delete === true ? 'Máy chủ xác nhận tài khoản hiện đủ điều kiện xóa vĩnh viễn. Điều kiện sẽ được kiểm tra lại khi thực hiện.' : 'Tài khoản hiện chưa đủ điều kiện xóa vĩnh viễn.'}</p>
          {Array.isArray(detail.permanent_delete_blockers) && detail.permanent_delete_blockers.length > 0 && <ul className="list-inside list-disc space-y-1 text-sm text-warm-gray-600">{detail.permanent_delete_blockers.map((blocker, index) => <li key={index}>{blocker === 'account_not_archived' ? 'Tài khoản chưa được lưu trữ.' : DEPENDENCY_LABELS[blocker] ? `Còn dữ liệu liên quan: ${DEPENDENCY_LABELS[blocker]}.` : blocker}</li>)}</ul>}
        </section>
        {archived && <details className="rounded-xl border border-red-200 p-4"><summary className="flex min-h-11 cursor-pointer items-center gap-2 font-semibold text-red-700"><ShieldAlert aria-hidden="true" className="h-4 w-4" />Nâng cao · Xóa vĩnh viễn</summary><p className="my-3 text-sm text-warm-gray-600">Thao tác không thể hoàn tác, chỉ áp dụng cho tài khoản đã lưu trữ và không còn dữ liệu phụ thuộc. Cần nhập xác nhận chính xác và lý do.</p><Button variant="danger" disabled={self || !canAction('permanent') || detail.can_permanently_delete !== true} onClick={() => onAction('permanent', user, detail)}>Xóa vĩnh viễn…</Button></details>}
        <section className="space-y-3 border-t border-cream-300 pt-5" aria-labelledby="user-audit-history">
          <div className="flex flex-wrap items-center justify-between gap-2"><h3 id="user-audit-history" className="font-semibold text-text-dark">Lịch sử quản trị tài khoản này</h3><Button variant="ghost" icon={RefreshCw} disabled={historyLoading} onClick={() => setRevision(value => value + 1)}>Tải lại</Button></div>
          {historyLoading ? <p role="status" className="text-sm text-warm-gray-600">Đang tải lịch sử…</p> : historyError ? <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{historyError}</p> : history?.logs.length ? <ol className="space-y-3">{history.logs.map((log, index) => <li key={log.id || index} className="rounded-xl border border-cream-300 p-3"><div className="flex flex-wrap justify-between gap-2 text-xs text-warm-gray-500"><span>{displayDate(log.created_at)}</span><span>{log.user_name || `Quản trị viên #${log.user_id ?? '—'}`}</span></div><p className="mt-1 break-words text-sm font-semibold text-text-dark">{log.action}</p>{log.description && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-warm-gray-600">{log.description}</p>}</li>)}</ol> : <p className="text-sm text-warm-gray-500">Máy chủ chưa ghi nhận lịch sử quản trị cho tài khoản này.</p>}
          {history && <div className="overflow-x-auto [&_button]:min-h-11 [&_button]:min-w-11"><Pagination current={history.page} total={history.total} perPage={history.limit} onPageChange={setHistoryPage} /></div>}
        </section>
      </>}
      <div className="flex justify-end"><Button variant="outline" onClick={onClose}>Đóng chi tiết</Button></div>
    </div>
  </AdminModal>;
}
