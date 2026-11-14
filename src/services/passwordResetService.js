import apiClient from './apiClient';

// Always use the online authority. No mock fallback, local token persistence,
// browser mail links, or authentication-token response is supported here.
const passwordResetService = {
  request(email) {
    return apiClient.post('/auth/password-reset/request', { email: email.trim() }, {
      timeout: 15000,
      headers: { Authorization: '' },
    });
  },

  confirm(token, newPassword) {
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
