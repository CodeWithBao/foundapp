import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Eye, EyeOff, Lock, Mail, ShieldAlert, ShieldCheck } from 'lucide-react';
import Button from '../../components/common/Button';
import Input from '../../components/common/Input';
import DNTULogo from '../../components/common/DNTULogo';
import passwordResetService from '../../services/passwordResetService';
import { isFirebaseAuth } from '../../services/firebaseConfig';

const GENERIC_REQUEST_MESSAGE = 'Nếu tài khoản đủ điều kiện, hướng dẫn đặt lại mật khẩu sẽ được gửi đến email của bạn. Vui lòng kiểm tra cả thư rác. Tài khoản Google tiếp tục sử dụng đăng nhập Google.';
const UNAVAILABLE_MESSAGE = 'Dịch vụ khôi phục mật khẩu hiện chưa sẵn sàng. Vui lòng thử lại sau hoặc liên hệ cán bộ quản trị. Không có mật khẩu tạm nào được cấp.';

export default function PasswordResetPage() {
  const [mode, setMode] = useState('loading');
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const consumedFragment = useRef(false);
  const errorRef = useRef(null);
  const submission = useRef(false);

  useEffect(() => {
    // Read once, before any request, and immediately remove the secret from the
    // address bar/history entry. React state is the only place it is retained.
    if (consumedFragment.current) return;
    consumedFragment.current = true;
    const fragment = window.location.hash;
    const secret = new URLSearchParams(fragment.slice(1)).get('token');
    if (fragment) window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    // Firebase reset/verification use Firebase-hosted action links. Old Go
    // reset links are not sent to Firebase or to the Worker after cutover.
    if (!isFirebaseAuth && secret && /^[A-Za-z0-9_-]{43}$/.test(secret)) {
      // Intentional one-time synchronization with the external URL, guarded for StrictMode.
      // oxlint-disable-next-line react/set-state-in-effect
      setToken(secret);
      setMode('confirm');
    } else {
      setMode(fragment ? 'invalid' : 'request');
    }
  }, []);

  useEffect(() => {
    // RouteMetadata owns title/robots, including navigation away from this page.
    const previousReferrer = document.querySelector('meta[name="referrer"]');
    const referrer = previousReferrer || document.createElement('meta');
    const oldReferrer = referrer.getAttribute('content');
    referrer.setAttribute('name', 'referrer');
    referrer.setAttribute('content', 'no-referrer');
    if (!previousReferrer) document.head.appendChild(referrer);
    return () => {
      if (!previousReferrer) referrer.remove();
      else if (oldReferrer === null) referrer.removeAttribute('content');
      else referrer.setAttribute('content', oldReferrer);
    };
  }, []);

  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  const startNewRequest = () => {
    setToken('');
    setPassword('');
    setConfirmation('');
    setError('');
    setSuccess('');
    setMode('request');
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submission.current || mode === 'loading') return;
    setError('');
    setSuccess('');
    if (mode === 'confirm') {
      if (password.length < 12 || new TextEncoder().encode(password).length > 72) {
        setError('Mật khẩu mới cần ít nhất 12 ký tự và không quá 72 byte. Bạn có thể sử dụng trình quản lý mật khẩu.');
        return;
      }
      if (password !== confirmation) {
        setError('Mật khẩu xác nhận chưa khớp. Vui lòng kiểm tra lại.');
        return;
      }
    }
    submission.current = true;
    setLoading(true);
    try {
      if (mode === 'confirm') {
        await passwordResetService.confirm(token, password);
        setToken('');
        setPassword('');
        setConfirmation('');
        setMode('complete');
        setSuccess('Mật khẩu đã được đặt lại. Các phiên đăng nhập cũ đã bị thu hồi. Vui lòng đăng nhập bằng mật khẩu mới.');
      } else {
        await passwordResetService.request(email);
        setSuccess(GENERIC_REQUEST_MESSAGE);
      }
    } catch (requestError) {
      if (requestError.status === 429) {
        setError('Bạn đã gửi quá nhiều yêu cầu. Vui lòng chờ một lúc rồi thử lại.');
      } else if (mode === 'confirm' && requestError.status === 400) {
        setToken('');
        setPassword('');
        setConfirmation('');
        setMode('invalid');
        setError('Liên kết không hợp lệ, đã hết hạn hoặc đã được sử dụng. Vui lòng yêu cầu liên kết mới.');
      } else {
        // Never echo backend/transport details or the reset token into UI/logs.
        setError(UNAVAILABLE_MESSAGE);
      }
    } finally {
      submission.current = false;
      setLoading(false);
    }
  };

  const confirming = mode === 'confirm';
  const canSubmit = confirming || mode === 'request';

  return (
    <main className="min-h-screen bg-paper flex items-center justify-center px-4 py-12 sm:px-8">
      <section className="w-full max-w-md space-y-6" aria-labelledby="reset-title">
        <div className="flex justify-center"><DNTULogo size="lg" /></div>
        <div className="text-center">
          <span className="label-micro text-accent">Bảo vệ tài khoản UniFind</span>
          <h1 id="reset-title" className="page-title mt-2 text-3xl font-serif text-ink">
            {confirming ? 'Đặt mật khẩu mới' : 'Khôi phục mật khẩu'}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            {confirming ? 'Liên kết chỉ sử dụng được một lần và có hiệu lực trong 30 phút.' : 'Khôi phục an toàn dành cho tài khoản đăng ký bằng email và mật khẩu.'}
          </p>
        </div>

        {error && (
          <div ref={errorRef} tabIndex={-1} role="alert" className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 focus:outline-none focus:ring-2 focus:ring-red-600">
            <ShieldAlert className="h-5 w-5 shrink-0" aria-hidden="true" />
            <p>{error}</p>
          </div>
        )}
        {success && (
          <div role="status" aria-live="polite" className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
            <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden="true" />
            <p>{success}</p>
          </div>
        )}

        <div className="surface p-6 sm:p-7">
          {mode === 'loading' && <p role="status" className="text-sm text-muted">Đang kiểm tra liên kết…</p>}
          {mode === 'invalid' && (
            <div className="space-y-4">
              <p className="text-sm leading-relaxed text-ink">Liên kết không hợp lệ hoặc không còn sử dụng được. Yêu cầu liên kết mới để tiếp tục.</p>
              <Button type="button" className="min-h-11 w-full" onClick={startNewRequest}>Yêu cầu liên kết mới</Button>
            </div>
          )}
          {mode === 'complete' && <Link to="/login" className="btn-primary inline-flex min-h-11 w-full items-center justify-center">Đăng nhập với mật khẩu mới</Link>}
          {canSubmit && (
            <form onSubmit={handleSubmit} className="space-y-5" aria-busy={loading}>
              {confirming ? (
                <>
                  <div>
                    <label htmlFor="reset-password" className="mb-1.5 block text-sm font-medium text-ink">Mật khẩu mới</label>
                    <div className="relative">
                      <Input id="reset-password" name="new-password" type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} required minLength={12} maxLength={72} aria-describedby="reset-password-hint" disabled={loading} className="[&_input]:pr-14" />
                      <button type="button" aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'} aria-pressed={showPassword} aria-controls="reset-password reset-confirmation" onClick={() => setShowPassword(value => !value)} className="absolute inset-y-0 right-1 flex min-w-11 items-center justify-center rounded-lg text-muted hover:text-ink focus:outline-none focus:ring-2 focus:ring-accent" disabled={loading}>
                        {showPassword ? <EyeOff className="h-5 w-5" aria-hidden="true" /> : <Eye className="h-5 w-5" aria-hidden="true" />}
                      </button>
                    </div>
                    <p id="reset-password-hint" className="mt-2 text-xs leading-relaxed text-muted">Ít nhất 12 ký tự, tối đa 72 byte. Cho phép dán và sử dụng trình quản lý mật khẩu.</p>
                  </div>
                  <div>
                    <label htmlFor="reset-confirmation" className="mb-1.5 block text-sm font-medium text-ink">Xác nhận mật khẩu mới</label>
                    <Input id="reset-confirmation" name="confirm-password" type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} required minLength={12} maxLength={72} disabled={loading} />
                  </div>
                </>
              ) : (
                <div>
                  <label htmlFor="reset-email" className="mb-1.5 block text-sm font-medium text-ink">Email đã đăng ký</label>
                  <Input id="reset-email" name="email" type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} required maxLength={254} disabled={loading} placeholder="ban@dntu.edu.vn" aria-describedby="reset-email-hint" />
                  <p id="reset-email-hint" className="mt-2 text-xs leading-relaxed text-muted">Không tiết lộ tài khoản có tồn tại hay không. Nếu dùng Google, hãy tiếp tục đăng nhập bằng Google.</p>
                </div>
              )}
              <Button type="submit" className="min-h-11 w-full" loading={loading} loadingText="Đang xử lý" icon={confirming ? Lock : Mail}>
                {confirming ? 'Lưu mật khẩu mới' : 'Gửi hướng dẫn khôi phục'}
              </Button>
            </form>
          )}
        </div>

        <p className="flex items-start gap-2 text-xs leading-relaxed text-muted">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          Không chia sẻ liên kết khôi phục. UniFind không gửi mật khẩu tạm và không yêu cầu bạn cung cấp mật khẩu qua email.
        </p>
        <Link to="/login" className="inline-flex min-h-11 items-center gap-2 rounded-lg text-sm font-medium text-accent underline-offset-4 hover:underline focus:outline-none focus:ring-2 focus:ring-accent">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Trở lại đăng nhập
        </Link>
      </section>
    </main>
  );
}
