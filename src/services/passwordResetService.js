import apiClient from './apiClient';
import { isFirebaseAuth } from './firebaseConfig';
import { firebaseAuthService } from './firebaseAuthService';

// Always use the online authority. No mock fallback, local token persistence,
// browser mail links, or authentication-token response is supported here.
const passwordResetService = {
  request(email) {
    if (isFirebaseAuth) return firebaseAuthService.requestPasswordReset(email);
    return apiClient.post('/auth/password-reset/request', { email: email.trim() }, {
      timeout: 15000,
      headers: { Authorization: '' },
    });
  },

  confirm(token, newPassword) {
    if (isFirebaseAuth) throw new Error('Hãy mở liên kết Firebase trong email để đặt lại mật khẩu.');
    return apiClient.post('/auth/password-reset/confirm', {
      token,
      new_password: newPassword,
    }, {
      timeout: 15000,
      headers: { Authorization: '' },
    });
  },
};

export default passwordResetService;
