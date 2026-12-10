export interface PasswordResetEmailEnv {
  RESEND_API_KEY?: string;
  PASSWORD_RESET_FROM_EMAIL?: string;
}

function senderDomain(from: string) {
  const address = from.match(/<([^<>]+)>/)?.[1] ?? from;
  const domain = address.trim().toLowerCase().split('@')[1];
  if (!domain) throw new Error('PASSWORD_RESET_EMAIL_NOT_CONFIGURED');
  return domain;
}

export async function checkPasswordResetEmailReadiness(env: PasswordResetEmailEnv) {
  if (!env.RESEND_API_KEY || !env.PASSWORD_RESET_FROM_EMAIL) throw new Error('PASSWORD_RESET_EMAIL_NOT_CONFIGURED');
  const response = await fetch('https://api.resend.com/domains', {
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}` },
  });
  if (!response.ok) throw new Error('PASSWORD_RESET_EMAIL_PROVIDER_UNAVAILABLE');
  const result = await response.json() as { data?: Array<{ name?: unknown; status?: unknown; capabilities?: { sending?: unknown } }> };
  const sender = senderDomain(env.PASSWORD_RESET_FROM_EMAIL);
  const domain = Array.isArray(result.data) ? result.data.find(item => typeof item.name === 'string' && (sender === item.name.toLowerCase() || sender.endsWith(`.${item.name.toLowerCase()}`))) : undefined;
  const domainVerified = domain?.status === 'verified';
  const sendingEnabled = domain?.capabilities?.sending === 'enabled';
  return {
    api_reachable: true,
    sender_domain_verified: domainVerified,
    sending_enabled: sendingEnabled,
    test_only: sender === 'resend.dev' || !domainVerified || !sendingEnabled,
  };
}

export class PasswordResetDeliveryError extends Error {
  constructor(readonly reason: 'provider_rejected' | 'network' | 'invalid_response', readonly providerStatus: number | null = null) {
    super('PASSWORD_RESET_EMAIL_DELIVERY_FAILED');
  }
}

export async function sendPasswordResetOtp(env: PasswordResetEmailEnv, email: string, otp: string, ttlMinutes = 10) {
  if (!env.RESEND_API_KEY || !env.PASSWORD_RESET_FROM_EMAIL) {
    throw new Error('PASSWORD_RESET_EMAIL_NOT_CONFIGURED');
  }
  const response = await fetch('https://api.resend.com/emails', {
    signal: AbortSignal.timeout(8000),
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from: env.PASSWORD_RESET_FROM_EMAIL,
      to: [email],
      subject: 'Mã OTP đặt lại mật khẩu UniFind DNTU',
      text: `Mã OTP của bạn là ${otp}. Mã có hiệu lực trong ${ttlMinutes} phút và chỉ sử dụng được một lần. Nếu bạn không yêu cầu, hãy bỏ qua email này.`,
    }),
  }).catch(() => { throw new PasswordResetDeliveryError('network'); });
  if (!response.ok) throw new PasswordResetDeliveryError('provider_rejected', response.status);
  const result = await response.json().catch(() => null) as { id?: unknown } | null;
  if (!result || typeof result.id !== 'string' || !result.id) throw new PasswordResetDeliveryError('invalid_response', response.status);
}
