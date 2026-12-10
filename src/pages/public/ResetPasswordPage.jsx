import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock, Mail, ShieldCheck } from 'lucide-react';
import Button from '../../components/common/Button';
import Input from '../../components/common/Input';
import DNTULogo from '../../components/common/DNTULogo';
import authService from '../../services/authService';
import { toast } from 'sonner';

export default function ResetPasswordPage() {
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [step, setStep] = useState('request');
  const [loading, setLoading] = useState(false);

  const requestOtp = async event => {
    event.preventDefault();
    if (!email.trim()) return toast.error('Vui lòng nhập email Google đã dùng đăng nhập.');
    setLoading(true);
    try {
      await authService.requestPasswordReset(email.trim());
      setStep('verify');
      toast.success('Đã tiếp nhận yêu cầu. Nếu tài khoản đủ điều kiện và dịch vụ gửi mail hoạt động, hãy kiểm tra hộp thư.');
    } catch (error) {
      toast.error(error.message || 'Không thể gửi mã OTP. Vui lòng thử lại sau.');
    } finally {
      setLoading(false);
    }
  };

  const verifyOtp = async event => {
    event.preventDefault();
    if (!/^\d{6}$/.test(otp)) return toast.error('Mã OTP phải gồm 6 chữ số.');
    if (newPassword.length < 12 || !/[a-z]/.test(newPassword) || !/[A-Z]/.test(newPassword) || !/\d/.test(newPassword) || !/[^A-Za-z0-9]/.test(newPassword)) {
      return toast.error('Mật khẩu phải có ít nhất 12 ký tự, gồm chữ hoa, chữ thường, số và ký tự đặc biệt.');
    }
    if (newPassword !== confirmPassword) return toast.error('Mật khẩu xác nhận không khớp.');
    setLoading(true);
    try {
      await authService.verifyPasswordReset(email.trim(), otp, newPassword);
      toast.success('Đã đặt lại mật khẩu. Bạn có thể đăng nhập bằng email và mật khẩu mới.');
      setStep('done');
    } catch (error) {
      toast.error(error.message || 'Mã OTP không hợp lệ hoặc đã hết hạn.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAF8F2] flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <DNTULogo className="mx-auto mb-5" />
          <h1 className="font-serif text-2xl font-bold text-[#1C2530]">Đặt lại mật khẩu</h1>
          <p className="mt-2 text-sm text-[#5B6574]">Khôi phục mật khẩu UniFind DNTU bằng OTP email. Không thay đổi mật khẩu Google.</p>
        </div>

        <div className="surface p-6 sm:p-8">
          {step === 'request' && (
            <form onSubmit={requestOtp} className="space-y-5">
              <Input label="Email Google" type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="you@dntu.edu.vn" autoComplete="email" icon={Mail} disabled={loading} />
              <p className="text-xs leading-relaxed text-[#5B6574]">Mã OTP chỉ được gửi đến email thuộc tài khoản Google đã xác minh. Mã có hiệu lực trong thời gian ngắn và chỉ dùng một lần.</p>
              <Button type="submit" loading={loading} loadingText="Đang gửi mã OTP..." className="w-full">Gửi mã OTP</Button>
            </form>
          )}

          {step === 'verify' && (
            <form onSubmit={verifyOtp} className="space-y-5">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 flex gap-2"><ShieldCheck className="w-4 h-4 mt-0.5 shrink-0" />Kiểm tra hộp thư và thư rác. Nếu nhận được mã, nhập 6 chữ số bên dưới. Đợi ít nhất 60 giây trước khi yêu cầu mã khác.</div>
              <Input label="Mã OTP" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={otp} onChange={event => setOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} autoComplete="one-time-code" icon={ShieldCheck} disabled={loading} />
              <Input label="Mật khẩu mới" type="password" value={newPassword} onChange={event => setNewPassword(event.target.value)} autoComplete="new-password" icon={Lock} disabled={loading} />
              <p className="text-xs leading-relaxed text-[#5B6574]">Dùng ít nhất 12 ký tự, gồm chữ hoa, chữ thường, số và ký tự đặc biệt.</p>
              <Input label="Xác nhận mật khẩu mới" type="password" value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} autoComplete="new-password" icon={Lock} disabled={loading} />
              <Button type="submit" loading={loading} loadingText="Đang cập nhật..." className="w-full">Đổi mật khẩu</Button>
              <button type="button" className="w-full text-sm text-[#AD222B] underline" onClick={() => setStep('request')} disabled={loading}>Gửi lại mã / đổi email</button>
            </form>
          )}

          {step === 'done' && (
            <div className="space-y-5 text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-50 text-emerald-700"><ShieldCheck className="h-7 w-7" /></div>
              <p className="text-sm text-[#5B6574]">Mật khẩu đã được cập nhật và các phiên cũ đã bị thu hồi.</p>
              <Link to="/login" className="btn-primary w-full text-center block">Đăng nhập</Link>
            </div>
          )}
        </div>

        <p className="mt-6 text-center text-sm text-[#5B6574]"><Link to="/login" className="font-semibold text-[#AD222B] underline">Quay lại đăng nhập</Link></p>
      </div>
    </div>
  );
}
