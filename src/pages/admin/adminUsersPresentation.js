export const USER_ROLES = [
  { value: 'USER', label: 'Sinh viên / Người dùng' },
  { value: 'STAFF', label: 'Nhân viên DNTU' },
  { value: 'ADMIN', label: 'Quản trị viên' },
];
export const USER_STATUSES = [
  { value: 'ACTIVE', label: 'Hoạt động' },
  { value: 'BANNED', label: 'Bị khóa' },
  { value: 'INACTIVE', label: 'Vô hiệu hóa' },
  { value: 'DELETED', label: 'Đã lưu trữ' },
];
export const roleLabel = role => USER_ROLES.find(option => option.value === role)?.label || role || 'Chưa có dữ liệu';
export const statusLabel = status => USER_STATUSES.find(option => option.value === status)?.label || status || 'Chưa có dữ liệu';
export function displayDate(value) {
  if (!value) return 'Chưa có dữ liệu';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Chưa có dữ liệu' : date.toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
}
export function requestError(error) {
  const prefix = ({
    401: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.',
    403: 'Bạn không có quyền thực hiện thao tác này.',
    404: 'Tài khoản hoặc dữ liệu không còn tồn tại. Hãy tải lại danh sách.',
    409: 'Dữ liệu đã thay đổi hoặc thao tác bị ràng buộc an toàn. Hãy kiểm tra lại trạng thái.',
  })[error?.status];
  return prefix ? `${prefix}${error.message && !error.message.startsWith('HTTP Error') ? ` ${error.message}` : ''}` : error?.message || 'Không thể kết nối máy chủ. Vui lòng thử tải lại.';
}
