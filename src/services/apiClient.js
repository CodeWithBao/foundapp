import { isFirebaseAuth } from './firebaseConfig.js';
import { firebaseSession } from './firebaseSession.js';

const env = import.meta.env ?? {};
const rawBase = env.VITE_API_BASE_URL || env.VITE_API_URL || '/api/v1';
const BASE_URL = (typeof rawBase === 'string' && rawBase.startsWith('http')) ? '/api/v1' : rawBase;
const DEFAULT_TIMEOUT = 5000;

export function getAuthToken() {
  if (isFirebaseAuth) return firebaseSession.getToken();
  let token = localStorage.getItem('token');
  if (!token && !env.PROD) {
    try {
      const currentUser = JSON.parse(localStorage.getItem('unifind_current_user') || '{}');
      token = currentUser?.token;
    } catch {
      token = null;
    }
  }
  return token;
}

export function getAuthSessionKey() {
  return isFirebaseAuth ? firebaseSession.getVerifiedSession()?.key ?? null : getAuthToken();
}

// Capture before awaiting: never substitute B's token for a request begun by A.
export function captureAuthRequest(authSession) {
  if (!isFirebaseAuth) {
    const token = getAuthToken();
    return { token: () => token, assertCurrent() {}, accepts401: () => token === getAuthToken() };
  }
  const session = authSession ?? firebaseSession.getVerifiedSession();
  return {
    token: signal => session ? awaitToken(() => firebaseSession.tokenFor(session), signal) : null,
    assertCurrent: () => { if (session) firebaseSession.assertCurrent(session); },
    accepts401: token => firebaseSession.isCurrent(session) && token === firebaseSession.getToken(),
  };
}

function awaitToken(getToken, signal) {
  if (!signal) return getToken();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(getToken).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function signalInvalidAuth(request, token, endpoint, status) {
  const excluded = ['/auth/login', '/auth/google', '/auth/register', ...(isFirebaseAuth ? ['/auth/me'] : [])];
  if (status === 401 && token && request.accepts401(token) && !excluded.includes(endpoint) && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('unifind:authentication-invalid'));
  }
}

export async function apiFetch(endpoint, options = {}) {
  const { authSession, timeout = DEFAULT_TIMEOUT, signal, ...fetchOptions } = options;
  const request = captureAuthRequest(authSession);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeoutId = setTimeout(abort, timeout);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const method = String(options.method || 'GET').toUpperCase();
  const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  let requestSent = false;

  try {
    const token = isFirebaseAuth ? await request.token(controller.signal) : request.token();
    request.assertCurrent();
    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
    const headers = new Headers(options.headers);
    if (!isFormData && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    if (isFirebaseAuth) headers.delete('Authorization'); // Only the captured SDK session can supply credentials.
    if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    requestSent = true;
    const response = await fetch(`${BASE_URL}${endpoint}`, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
    request.assertCurrent();

    if (!response.ok) {
      const data = await response.json().catch(error => {
        if (controller.signal.aborted) throw error;
        return {};
      });
      request.assertCurrent();
      const code = data.code || data.error?.code || data.error;
      const error = new Error(data.message || data.error?.message || (typeof code === 'string' && code) || (response.status === 429
        ? 'Máy chủ đang giới hạn yêu cầu hoặc tạm ngừng phục vụ. Vui lòng thử lại sau; đây không phải kết quả tìm kiếm trống.'
        : `HTTP Error ${response.status}`));
      error.status = response.status;
      signalInvalidAuth(request, token, endpoint, response.status);
      error.code = code;
      error.method = method;
      error.endpoint = endpoint;
      error.retryAfter = response.headers.get('Retry-After');
      if (response.status >= 500) {
        error.isServerError = true;
        error.isNetworkError = true;
        error.isUncertain = isMutation;
      }
      throw error;
    }

    if (response.status === 204) return null;
    const data = await response.json();
    request.assertCurrent();
    return data?.data !== undefined ? data.data : data;
  } catch (err) {
    request.assertCurrent();
    if (controller.signal.aborted || err.name === 'AbortError') {
      const timeoutErr = new Error('Network timeout');
      timeoutErr.isNetworkError = true;
      timeoutErr.isTimeout = true;
      timeoutErr.isUncertain = isMutation && requestSent;
      timeoutErr.method = method;
      timeoutErr.endpoint = endpoint;
      throw timeoutErr;
    }
    if (
      !err.status ||
      err.message === 'Failed to fetch' ||
      err.message?.includes('NetworkError') ||
      err.message?.includes('fetch') ||
      err.isServerError
    ) {
      err.isNetworkError = true;
      if (isMutation && requestSent) err.isUncertain = true;
    }
    err.method ||= method;
    err.endpoint ||= endpoint;
    throw err;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', abort);
  }
}

export async function apiUpload(endpoint, formData, { onProgress, timeout = 60000 } = {}) {
  const request = captureAuthRequest();
  let token;
  if (isFirebaseAuth) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeout, DEFAULT_TIMEOUT));
    try {
      token = await request.token(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      throw Object.assign(new Error('Không thể xác minh phiên trước khi tải ảnh.'), {
        isNetworkError: true, isTimeout: true, isUncertain: false, method: 'POST', endpoint,
      });
    } finally {
      clearTimeout(timer);
    }
  } else token = request.token();
  request.assertCurrent();
  return new Promise((resolve, reject) => {
    const rejectStale = () => {
      try { request.assertCurrent(); return false; }
      catch (error) { reject(error); return true; }
    };
    const xhr = new XMLHttpRequest();
    let requestSent = false;
    xhr.open('POST', `${BASE_URL}${endpoint}`);
    xhr.timeout = timeout;
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = event => {
      if (rejectStale()) { xhr.abort(); return; }
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      if (rejectStale()) return;
      let payload = {};
      try {
        payload = JSON.parse(xhr.responseText);
        if (payload === null || typeof payload !== 'object') throw new SyntaxError('Invalid upload response');
      } catch (cause) {
        if (xhr.status >= 200 && xhr.status < 300) {
          const error = new Error('Không thể xác nhận kết quả tải ảnh: phản hồi máy chủ không đầy đủ.', { cause });
          error.code = 'MUTATION_RESULT_UNCERTAIN';
          error.isNetworkError = true;
          error.isUncertain = true;
          error.method = 'POST';
          error.endpoint = endpoint;
          reject(error);
          return;
        }
        payload = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload.data !== undefined ? payload.data : payload);
        return;
      }
      const error = new Error(payload.message || payload.error || (xhr.status === 429
        ? 'Máy chủ đang giới hạn yêu cầu hoặc tạm ngừng phục vụ. Chưa thể tải ảnh lên, vui lòng thử lại sau.'
        : `HTTP Error ${xhr.status}`));
      error.status = xhr.status;
      if (isFirebaseAuth) signalInvalidAuth(request, token, endpoint, xhr.status);
      error.method = 'POST';
      error.endpoint = endpoint;
      error.isUncertain = xhr.status >= 500;
      reject(error);
    };
    xhr.onerror = () => {
      const error = new Error('Không thể kết nối máy chủ để tải ảnh');
      error.isNetworkError = true;
      error.isUncertain = requestSent;
      error.method = 'POST';
      error.endpoint = endpoint;
      reject(error);
    };
    xhr.ontimeout = () => {
      const error = new Error('Tải ảnh quá thời gian cho phép');
      error.isNetworkError = true;
      error.isTimeout = true;
      error.isUncertain = requestSent;
      error.method = 'POST';
      error.endpoint = endpoint;
      reject(error);
    };
    xhr.onabort = () => {
      const error = new Error('Đã hủy tải ảnh');
      error.isNetworkError = true;
      error.isUncertain = requestSent;
      error.method = 'POST';
      error.endpoint = endpoint;
      reject(error);
    };
    requestSent = true;
    xhr.send(formData);
  });
}

export async function withFallback(apiFn, fallbackFn) {
  try {
    return await apiFn();
  } catch (err) {
    // Production must use the real online API/database and must never silently
    // switch to browser mock data when the backend is unavailable.
    if (isFirebaseAuth || env.PROD || env.VITE_ENABLE_MOCKS !== 'true') {
      throw err;
    }
    if (
      err.isNetworkError ||
      err.isServerError ||
      err.name === 'AbortError' ||
      err.message === 'Failed to fetch' ||
      err.message?.includes('Network') ||
      err.message?.includes('fetch')
    ) {
      console.warn('Backend unavailable, falling back to mock storageService:', err.message);
      return await fallbackFn();
    }
    throw err;
  }
}

export const apiClient = {
  get: (url, opts) => apiFetch(url, { ...opts, method: 'GET' }),
  post: (url, body, opts) => apiFetch(url, { ...opts, method: 'POST', body: JSON.stringify(body) }),
  put: (url, body, opts) => apiFetch(url, { ...opts, method: 'PUT', body: JSON.stringify(body) }),
  delete: (url, opts) => apiFetch(url, { ...opts, method: 'DELETE' }),
  upload: apiUpload,
};

export default apiClient;
