import { useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Lock, Mail, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../../context/AuthContext';
import Button from '../../components/common/Button';
import Input from '../../components/common/Input';
import DNTULogo from '../../components/common/DNTULogo';
import { ROLES } from '../../constants';

export default function AdminLoginPage() {
  const { adminLogin, user, loading: sessionLoading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (user?.role === ROLES.ADMIN) return <Navigate to="/admin" replace />;

  const handleSubmit = async event => {
    event.preventDefault();
    if (loading || sessionLoading) return;
    if (!email.trim() || !password) {
      setError('Vui lòng nhập email quản trị và mật khẩu.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const account = await adminLogin(email.trim(), password, rememberMe);
      if (!account) return;
      const from = location.state?.from;
      const path = from?.pathname;
      const allowed = new Set(['/admin', '/admin/users', '/admin/categories', '/admin/locations', '/admin/posts', '/admin/claims', '/admin/reports', '/admin/audit-logs', '/admin/statistics', '/admin/settings']);
      navigate(allowed.has(path) ? path : '/admin', { replace: true });
    } catch (err) {
      const message = err.message || 'Đăng nhập quản trị thất bại. Vui lòng kiểm tra lại thông tin.';
      setError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#FAF8F2] px-4 py-8">
      <div className="w-full max-w-md rounded-2xl border border-warm-gray-200 bg-white p-6 shadow-xl sm:p-8">
        <div className="mb-8 flex flex-col items-center text-center">
          <DNTULogo size="md" />
          <div className="mt-6 flex h-12 w-12 items-center justify-center rounded-full bg-[#8A1A22]/10 text-[#8A1A22]">
            <ShieldCheck aria-hidden="true" />
          </div>
          <h1 className="mt-4 text-2xl font-serif font-semibold text-text-dark">Đăng nhập quản trị</h1>
          <p className="mt-2 text-sm text-muted">Cổng quản trị UniFind DNTU · Chỉ dành cho ADMIN.</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <Input id="admin-email" label="Email quản trị" type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="username" disabled={loading} icon={Mail} />
          <div className="relative">
            <Input id="admin-password" label="Mật khẩu" type={showPassword ? 'text' : 'password'} value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" disabled={loading} icon={Lock} />
            <button type="button" onClick={() => setShowPassword(value => !value)} className="absolute right-3 top-9 rounded p-1 text-muted hover:text-text-dark focus:outline-none focus:ring-2 focus:ring-accent" aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}>
              {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
          <label className="flex items-center gap-2 text-sm text-muted">
            <input type="checkbox" checked={rememberMe} onChange={event => setRememberMe(event.target.checked)} disabled={loading} />
            Ghi nhớ trên thiết bị cá nhân
          </label>
          {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <Button type="submit" className="w-full" disabled={loading || sessionLoading}>{loading ? 'Đang xác thực…' : 'Đăng nhập quản trị'}</Button>
        </form>

        <p className="mt-6 text-center text-sm text-muted">
          Không phải quản trị viên? <Link to="/login" className="font-semibold text-accent hover:underline">Đăng nhập UniFind</Link>
        </p>
      </div>
    </div>
  );
}
