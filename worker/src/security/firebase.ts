import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { HttpError } from '../http.ts';

const googleKeys = createRemoteJWKSet(new URL(
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
), { timeoutDuration: 2500 });

export interface Identity {
  uid: string;
  email: string;
  emailVerified: boolean;
  provider: 'password' | 'google.com';
  authenticatedAt: number;
}

export type VerifyIdentity = (request: Request, project: string) => Promise<Identity>;

function unauthorized() {
  return new HttpError(401, 'INVALID_SESSION', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
}

export function firebaseVerifier(resolveKey: JWTVerifyGetKey = googleKeys): VerifyIdentity {
  return async (request, project) => {
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(project)) {
      throw new HttpError(503, 'AUTH_UNAVAILABLE', 'Dịch vụ xác thực chưa sẵn sàng.');
    }
    const header = request.headers.get('authorization');
    const token = header?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i)?.[1];
    if (!token || token.length > 8192) throw unauthorized();
    try {
      const { alg, kid } = decodeProtectedHeader(token);
      if (alg !== 'RS256' || typeof kid !== 'string' || !kid || kid.length > 128) throw unauthorized();
      const { payload } = await jwtVerify(token, resolveKey, {
        algorithms: ['RS256'],
        issuer: `https://securetoken.google.com/${project}`,
        audience: project,
        requiredClaims: ['exp', 'iat', 'sub', 'auth_time', 'aud', 'iss'],
      });
      const { sub: uid, email, email_verified, firebase, iat, auth_time } = payload;
      const provider = typeof firebase === 'object' && firebase !== null && 'sign_in_provider' in firebase
        ? firebase.sign_in_provider : undefined;
      const now = Math.floor(Date.now() / 1000);
      if (!uid || uid.length > 128 || payload.aud !== project || typeof email !== 'string' || email.length > 100 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          (provider !== 'password' && provider !== 'google.com') ||
          typeof auth_time !== 'number' || !Number.isSafeInteger(auth_time) || auth_time <= 0 ||
          typeof iat !== 'number' || !Number.isSafeInteger(iat) || auth_time > iat || iat > now) throw unauthorized();
      return { uid, email: email.trim().toLowerCase(), emailVerified: email_verified === true, provider, authenticatedAt: auth_time };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : '';
      if (['ERR_JWT_EXPIRED', 'ERR_JWT_INVALID', 'ERR_JWS_INVALID', 'ERR_JOSE_ALG_NOT_ALLOWED',
        'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JWKS_NO_MATCHING_KEY'].includes(String(code))) {
        throw unauthorized();
      }
      throw new HttpError(503, 'AUTH_UNAVAILABLE', 'Dịch vụ xác thực tạm thời không khả dụng.');
    }
  };
}
