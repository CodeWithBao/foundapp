import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { portalPath } from './portalPaths';
import { hasPermission } from './permissions';

function VerificationUnavailable({ message, retry }) {
  return <div className="min-h-screen flex items-center justify-center p-6 bg-cream-100"><div className="max-w-lg rounded-card border border-cream-300 bg-white p-6 space-y-4"><h1 className="text-xl font-semibold">Chưa thể xác minh phiên</h1><p role="alert">{message}</p><button type="button" onClick={retry} className="min-h-11 rounded-lg bg-burgundy-700 px-4 text-white focus-visible:outline-2 focus-visible:outline-offset-2">Thử xác minh lại</button><p className="text-sm">Hệ thống cũng tự động thử lại khi kết nối phục hồi.</p></div></div>;
}

export function ProtectedRoute({ children }) {
  const { user, loading, firebaseAccount, verificationError, retryVerification } = useAuth();
  const location = useLocation();
  if (loading) return <div className="flex items-center justify-center min-h-screen" role="status" aria-live="polite"><div className="animate-spin motion-reduce:animate-none w-8 h-8 border-4 border-burgundy-700 border-t-transparent rounded-full" aria-hidden="true" /><span className="sr-only">Đang xác minh phiên đăng nhập</span></div>;
  if (verificationError) return <VerificationUnavailable message={verificationError} retry={retryVerification} />;
  if (firebaseAccount) return <Navigate to="/register" replace state={{ from: location }} />;
  if (!user) return <Navigate to="/login" replace state={{ from: location }} />;
  return children;
}

export function RoleRoute({ children, roles = [], permission }) {
  const { user, loading, firebaseAccount, verificationError, retryVerification } = useAuth();
  const location = useLocation();
  if (loading) return <div className="flex items-center justify-center min-h-screen" role="status" aria-live="polite"><div className="animate-spin motion-reduce:animate-none w-8 h-8 border-4 border-burgundy-700 border-t-transparent rounded-full" aria-hidden="true" /><span className="sr-only">Đang xác minh quyền truy cập</span></div>;
  if (verificationError) return <VerificationUnavailable message={verificationError} retry={retryVerification} />;
  if (firebaseAccount) return <Navigate to="/register" replace state={{ from: location }} />;
  if (!user) return <Navigate to="/login" replace state={{ from: location }} />;
  const currentPath = `${location.pathname}${location.search}${location.hash}`;
  const target = portalPath(user.role, currentPath);
  if (target !== currentPath) return <Navigate to={target} replace state={location.state} />;
  if ((roles.length > 0 && !roles.includes(user.role))
    || (permission && !hasPermission(user.role, permission))) {
    return <Navigate to="/403" replace />;
  }
  return children;
}
