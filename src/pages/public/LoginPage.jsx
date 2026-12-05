import { useState, useEffect, useRef } from 'react';
import { Link, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { Eye, EyeOff, Lock, Mail, ShieldAlert, CheckCircle2, User, ShieldCheck } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import Button from '../../components/common/Button';
import Input from '../../components/common/Input';
import DNTULogo from '../../components/common/DNTULogo';
import { toast } from 'sonner';
import { ROLES, STORAGE_KEYS } from '../../constants';
import storageService from '../../services/storageService';
import { portalPath } from '../../routes/portalPaths';
import { isFirebaseAuth } from '../../services/firebaseConfig';
import { ANDROID_BROWSER_LOGIN_HREF, getAndroidGoogleMode, requestAndroidGoogleIdToken } from '../../services/androidGoogleAuth';

// Use Vite's compile-time constants so other builds omit the preview credentials entirely.
const showPreviewDemoLogin = import.meta.env.PROD
  && import.meta.env.MODE === 'firebase-preview'
  && import.meta.env.VITE_FIREBASE_PROJECT_ID === 'unifind-dev'
  && import.meta.env.VITE_AUTH_MODE === 'firebase'
  && import.meta.env.VITE_ENABLE_DEMO_LOGIN === 'true';
const previewDemoButtonClass = 'min-h-11 p-2.5 border rounded-xl text-xs font-semibold flex flex-col items-center justify-center gap-1 transition-colors focus-visible:ring-2 focus-visible:ring-[#AD222B] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

export default function LoginPage() {
  const { login, googleLogin, firebaseGoogleLogin, firebaseAccount, user: sessionUser, loading: sessionLoading, verificationError, retryVerification } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const fromLocation = location.state?.from;

  const getSafeReturnPath = () => {
    const pathname = fromLocation?.pathname;
    if (!pathname || !pathname.startsWith('/') || pathname.startsWith('//')) return null;
    return `${pathname}${fromLocation.search || ''}${fromLocation.hash || ''}`;
  };

  const [accountInput, setAccountInput] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const googleBtnRef = useRef(null);
  const androidGoogleRequest = useRef(null);
  const androidGoogleMode = isFirebaseAuth ? getAndroidGoogleMode() : 'browser';
  useEffect(() => () => androidGoogleRequest.current?.abort(), []);

  const handleAuthSuccess = (user) => {
    setSuccessMessage(`Đăng nhập thành công. Xin chào, ${user.name}!`);
    const returnPath = getSafeReturnPath();
    if (returnPath) {
      navigate(portalPath(user.role, returnPath), {
        replace: true,
        state: fromLocation.state || (location.state?.resumeAction ? { resumeAction: location.state.resumeAction } : null),
      });
    } else if (user.role === ROLES.ADMIN) {
      navigate('/admin');
    } else if (user.role === ROLES.STAFF) {
      navigate('/staff');
    } else {
      navigate('/');
    }
  };

  const handleGoogleCallback = async (response) => {
    if (!response?.credential || loading) return;
    setLoading(true);
    setError('');
    setSuccessMessage('');
    try {
      const user = await googleLogin(response.credential);
      handleAuthSuccess(user);
    } catch (err) {
      if (err.status === 409 || err.code === 'ACCOUNT_ALREADY_EXISTS' || err.message?.includes('ACCOUNT_ALREADY_EXISTS')) {
        const msg = 'Tài khoản email này đã được đăng ký bằng mật khẩu. Vui lòng đăng nhập bằng Email và Mật khẩu.';
        setError(msg);
        toast.error(msg);
      } else {
        const msg = err.message || 'Đăng nhập bằng Google thất bại.';
        setError(msg);
        toast.error(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  const isGoogleConfigured = !isFirebaseAuth && import.meta.env.VITE_GOOGLE_CLIENT_ID && import.meta.env.VITE_GOOGLE_CLIENT_ID !== '1081395892804-demo.apps.googleusercontent.com';

  useEffect(() => {
    const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID || '1081395892804-demo.apps.googleusercontent.com';
    if (isGoogleConfigured && window.google?.accounts?.id && googleBtnRef.current) {
      try {
        window.google.accounts.id.disableAutoSelect();
        window.google.accounts.id.initialize({
          client_id: googleClientId,
          callback: handleGoogleCallback,
          auto_select: false,
          cancel_on_tap_outside: true,
        });
        window.google.accounts.id.renderButton(googleBtnRef.current, {
          theme: 'outline',
          size: 'large',
          width: '100%',
          text: 'signin_with',
          locale: 'vi',
          ux_mode: 'popup',
        });
      } catch (err) {
        console.warn('Google Identity initialization failed:', err);
      }
    }
  }, []);

  const handleLoginSubmit = async (emailToLogin, passwordToLogin) => {
    if (loading) return;
    setLoading(true);
    setError('');
    setSuccessMessage('');
    try {
      let targetEmail = emailToLogin.trim();
      if (!isFirebaseAuth && import.meta.env.DEV && !targetEmail.includes('@')) {
        const users = storageService.get(STORAGE_KEYS.USERS) || [];
        const found = users.find(u => u.studentId?.toLowerCase() === targetEmail.toLowerCase());
        if (found) {
          targetEmail = found.email;
        }
      }

      const user = await login(targetEmail, passwordToLogin, { rememberMe });
      if (user) handleAuthSuccess(user);
      else if (isFirebaseAuth) navigate('/register', { replace: true, state: location.state });
    } catch (err) {
      const msg = err.message || 'Đăng nhập thất bại. Vui lòng kiểm tra lại thông tin.';
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!accountInput.trim() || !password) {
      setError(isFirebaseAuth ? 'Vui lòng nhập đầy đủ email và mật khẩu' : 'Vui lòng nhập đầy đủ Email/MSSV và mật khẩu');
      return;
    }
    handleLoginSubmit(accountInput, password);
  };

  const handlePreviewDemoLogin = (email, roleName) => {
    if (loading || sessionLoading) return;
    const demoPassword = '123456';
    setAccountInput(email);
    setPassword(demoPassword);
    toast.info(`Đang đăng nhập nhanh bằng tài khoản ${roleName}...`);
    handleLoginSubmit(email, demoPassword);
  };

  const handleFirebaseGoogle = async () => {
    if (loading || sessionLoading || androidGoogleRequest.current) return;
    const controller = androidGoogleMode === 'native' ? new AbortController() : null;
    androidGoogleRequest.current = controller;
    setLoading(true);
    setError('');
    try {
      const user = await firebaseGoogleLogin(controller ? {
        rememberMe,
        getGoogleIdToken: () => requestAndroidGoogleIdToken(controller.signal),
      } : { rememberMe });
      if (controller?.signal.aborted) return;
      if (user) handleAuthSuccess(user);
      else navigate('/register', { replace: true, state: location.state });
    } catch (err) {
      if (!controller?.signal.aborted) {
        const fallback = 'Không thể đăng nhập bằng Google. Vui lòng thử lại.';
        if (!controller || err.code?.startsWith('ANDROID_GOOGLE_')) setError(err.message || fallback);
        else if (err.code === 'auth/account-exists-with-different-credential') {
          setError('Email đã được sử dụng. Hãy đăng nhập bằng phương thức đã đăng ký.');
        } else setError(fallback);
      }
    } finally {
      androidGoogleRequest.current = null;
      if (!controller?.signal.aborted) setLoading(false);
    }
  };

  if (isFirebaseAuth && firebaseAccount) return <Navigate to="/register" replace state={location.state} />;
  if (isFirebaseAuth && sessionUser) {
    const returnPath = getSafeReturnPath();
    const target = returnPath ? portalPath(sessionUser.role, returnPath) : portalPath(sessionUser.role, '/');
    return <Navigate to={target === '/' && sessionUser.role !== ROLES.USER ? (sessionUser.role === ROLES.ADMIN ? '/admin' : '/staff') : target} replace state={fromLocation?.state || (location.state?.resumeAction ? { resumeAction: location.state.resumeAction } : null)} />;
  }

  return (
    <div className="min-h-screen flex bg-[#FAF8F2]">
      {/* LEFT COLUMN - Split Screen Visual Panel */}
      <div
        className="hidden lg:flex lg:w-1/2 text-white p-12 lg:p-16 flex-col justify-between relative overflow-hidden"
        style={{
          backgroundImage: `linear-gradient(145deg, rgba(20, 26, 31, 0.94) 0%, rgba(138, 26, 34, 0.88) 55%, rgba(173, 34, 43, 0.82) 100%), url(/DNTU_Web_Asset_Kit/asset/03_why_dntu_campus.jpg)`,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
        }}
      >
        <div className="absolute inset-0 opacity-15 bg-[radial-gradient(#FAF8F2_1px,transparent_1px)] [background-size:20px_20px] pointer-events-none" />
        
        <div className="relative z-10">
          <div className="mb-12">
            <DNTULogo size="lg" light={true} />
          </div>
          
          <div className="mt-14 space-y-6 max-w-lg">
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-white/10 backdrop-blur-md border border-white/20 text-[#E4C87F] text-[11px] font-mono font-semibold uppercase tracking-wider">
              <span className="w-1.5 h-1.5 rounded-full bg-[#E4C87F] animate-ping" />
              Cổng Thông Tin Học Đường DNTU
            </div>
            <h2 className="text-4xl lg:text-5xl font-serif font-semibold leading-[1.15] text-white tracking-tight">
              Tri thức kết nối,<br />
              <span className="italic text-[#E4C87F] font-normal">Lan tỏa niềm tin</span>
            </h2>
            <blockquote className="text-white/85 text-sm lg:text-base leading-relaxed border-l-2 border-[#B9882E] pl-4 font-normal">
              "Tìm lại những điều quan trọng, kết nối cộng đồng DNTU với sự trung thực, trách nhiệm và nhân ái."
            </blockquote>
          </div>
        </div>

        <div className="relative z-10 border-t border-white/15 pt-6 text-white/70 text-xs flex justify-between items-center font-mono">
          <p>© 2026 UniFind DNTU · All rights reserved</p>
          <p className="font-serif italic text-[#E4C87F]">Trường Đại học Công nghệ Đồng Nai</p>
        </div>
      </div>

      {/* RIGHT COLUMN - Form */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-12 lg:p-16">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center sm:text-left">
            <div className="flex justify-center sm:justify-start mb-5">
              <DNTULogo size="lg" />
            </div>
            <span className="label-micro text-[#AD222B]">UniFind Portal</span>
            <h1 className="page-title text-3xl font-serif text-[#1C2530] mt-1">Đăng nhập</h1>
            <p className="text-[#5B6574] text-sm mt-1.5">Chào mừng bạn trở lại với UniFind DNTU</p>
          </div>

          {isFirebaseAuth && verificationError && <div className="surface p-4 space-y-2 text-sm" role="alert"><p>{verificationError}</p><Button type="button" onClick={retryVerification}>Thử xác minh lại</Button></div>}
          {error && (
            <div role="alert" className="bg-red-50/90 border border-red-200 text-red-700 text-sm p-3.5 rounded-xl flex items-center gap-2.5 animate-fadeIn">
              <ShieldAlert className="w-5 h-5 text-red-500 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {successMessage && (
            <div className="flex items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50/90 p-4 text-sm text-emerald-800 shadow-sm animate-fadeIn">
              <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
              <span>{successMessage}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4 surface p-6 sm:p-7">
            <Input 
              label={isFirebaseAuth ? 'Email' : 'Email hoặc Mã số sinh viên (MSSV)'}
              type={isFirebaseAuth ? 'email' : 'text'}
              autoComplete="username"
              value={accountInput} 
              onChange={e => setAccountInput(e.target.value)} 
              placeholder={isFirebaseAuth ? 'user@dntu.edu.vn' : 'user@dntu.edu.vn hoặc SV20210001'}
              icon={Mail}
              required
            />

            <div className="relative">
              <Input 
                label="Mật khẩu" 
                type={showPw ? 'text' : 'password'}
                autoComplete="current-password"
                value={password} 
                onChange={e => setPassword(e.target.value)} 
                placeholder="••••••••" 
                icon={Lock}
                required
              />
              <button 
                type="button" 
                onClick={() => setShowPw(!showPw)}
                className="absolute right-3 top-[38px] text-[#8C95A3] hover:text-[#1C2530] transition-colors"
                aria-label={showPw ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                aria-pressed={showPw}
              >
                {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex items-center justify-between text-xs sm:text-sm pt-1">
              <label className="flex items-center gap-2 cursor-pointer text-[#5B6574]">
                <input 
                  type="checkbox" 
                  checked={rememberMe} 
                  onChange={e => setRememberMe(e.target.checked)}
                  className="rounded border-[#E0E2E6] text-[#AD222B] focus:ring-[#AD222B]" 
                />
                <span>Ghi nhớ đăng nhập</span>
              </label>
              <Link to="/reset-password" className="text-[#AD222B] hover:text-[#8A1A22] font-medium">
                Quên mật khẩu?
              </Link>
            </div>

            <Button type="submit" loading={loading} disabled={isFirebaseAuth && sessionLoading} className="btn-primary w-full py-3">
              Đăng nhập DNTU
            </Button>

            <div className="relative my-4">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-[#E0E2E6]"></div>
              </div>
              <div className="relative flex justify-center text-[11px] uppercase font-mono tracking-wider">
                <span className="bg-[#FAF8F2] px-3 text-[#8C95A3]">Hoặc</span>
              </div>
            </div>

            {isFirebaseAuth ? (
              <>
                {(androidGoogleMode === 'browser' || androidGoogleMode === 'native') && (
                  <Button type="button" variant="outline" className={androidGoogleMode === 'native' ? 'w-full min-h-12' : 'w-full min-h-11'} disabled={loading || sessionLoading} onClick={handleFirebaseGoogle}>Đăng nhập bằng Google</Button>
                )}
                {(androidGoogleMode === 'external' || androidGoogleMode === 'native') && (
                  <div className="text-center text-sm text-[#5B6574]">
                    <a href={ANDROID_BROWSER_LOGIN_HREF} className="inline-flex min-h-12 items-center font-semibold text-[#AD222B] underline underline-offset-4">Mở trang đăng nhập trong trình duyệt</a>
                    <p>Phiên đăng nhập trên trình duyệt tách biệt với ứng dụng.</p>
                  </div>
                )}
                {androidGoogleMode === 'manual' && (
                  <p className="text-center text-sm text-[#5B6574]">
                    Mở <span className="break-all font-semibold">{window.location.origin}/login</span> trong trình duyệt để đăng nhập bằng Google, hoặc dùng email và mật khẩu ngay trong ứng dụng.
                  </p>
                )}
              </>
            ) : isGoogleConfigured ? (
              <div ref={googleBtnRef} className="w-full flex justify-center min-h-[44px]"></div>
            ) : (
              <div className="w-full text-center p-3 border border-amber-300/80 bg-amber-50/70 text-amber-900 rounded-xl text-xs leading-relaxed font-mono">
                <strong>Chưa cấu hình Google Client ID:</strong> Vui lòng điền <code>VITE_GOOGLE_CLIENT_ID</code> trong <code>.env</code>
              </div>
            )}
          </form>

          {showPreviewDemoLogin && (
            <section className="surface p-4 space-y-2.5">
              <h2 id="preview-demo-login-heading" className="label-micro text-[#5B6574]">
                Tài khoản trải nghiệm nhanh (Demo Preview)
              </h2>
              <fieldset aria-labelledby="preview-demo-login-heading" disabled={loading || sessionLoading} className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => handlePreviewDemoLogin('user@dntu.edu.vn', 'Sinh viên')}
                  className={`${previewDemoButtonClass} bg-red-50/60 border-red-200/70 enabled:hover:bg-red-100/70 text-[#AD222B]`}
                >
                  <User className="w-4 h-4" aria-hidden="true" />
                  Sinh viên
                </button>

                <button
                  type="button"
                  onClick={() => handlePreviewDemoLogin('staff@dntu.edu.vn', 'Cán bộ')}
                  className={`${previewDemoButtonClass} bg-amber-50/60 border-amber-200/70 enabled:hover:bg-amber-100/70 text-amber-800`}
                >
                  <ShieldCheck className="w-4 h-4 text-amber-700" aria-hidden="true" />
                  Cán bộ
                </button>

                <button
                  type="button"
                  onClick={() => handlePreviewDemoLogin('admin@dntu.edu.vn', 'Quản trị')}
                  className={`${previewDemoButtonClass} bg-purple-50/60 border-purple-200/70 enabled:hover:bg-purple-100/70 text-purple-800`}
                >
                  <ShieldAlert className="w-4 h-4 text-purple-700" aria-hidden="true" />
                  Quản trị
                </button>
              </fieldset>
            </section>
          )}

          <p className="text-center text-sm text-[#5B6574]">
            Chưa có tài khoản?{' '}
            <Link to="/register" state={isFirebaseAuth ? location.state : undefined} className="text-[#AD222B] hover:text-[#8A1A22] font-semibold underline underline-offset-4">
              Đăng ký ngay
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
