const rawBase = import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL || '/api/v1';
const isLegacyRenderOrigin = typeof rawBase === 'string' && /(?:^|\.)onrender\.com\b/i.test(rawBase);
const BASE_URL = typeof rawBase === 'string' && rawBase.startsWith('http') && !isLegacyRenderOrigin
  ? rawBase.replace(/\/$/, '')
  : (isLegacyRenderOrigin ? '/api/v1' : rawBase);
const READ_TIMEOUT = 15000;
const MUTATION_TIMEOUT = 30000;
const READ_RETRIES = 2;

export function getAuthToken() {
  return sessionStorage.getItem('token') || localStorage.getItem('token');
}

const isRetryableRead = (method, error) =>
  ['GET', 'HEAD', 'OPTIONS'].includes(method) &&
  (error.isNetworkError || [502, 503, 504].includes(error.status));

const wait = delay => new Promise(resolve => setTimeout(resolve, delay));

export async function apiFetch(endpoint, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const timeout = Number(options.timeout) || (isMutation ? MUTATION_TIMEOUT : READ_TIMEOUT);
  const maxAttempts = isMutation ? 1 : READ_RETRIES + 1;
  const token = getAuthToken();
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers = {
    ...(!isFormData ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(`${BASE_URL}${endpoint}`, {
        ...options,
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const error = new Error(data.message || data.error || `HTTP Error ${response.status}`);
        error.status = response.status;
        error.code = data.error;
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

      const data = await response.json();
      return data.data !== undefined ? data.data : data;
    } catch (err) {
      const requestError = err.name === 'AbortError'
        ? Object.assign(new Error('Network timeout'), {
          isNetworkError: true,
          isTimeout: true,
          isUncertain: isMutation,
          method,
          endpoint,
        })
        : err;
      if (
        requestError.message === 'Failed to fetch' ||
        requestError.message?.includes('NetworkError') ||
        requestError.message?.includes('fetch') ||
        requestError.isServerError
      ) {
        requestError.isNetworkError = true;
        if (isMutation) requestError.isUncertain = true;
      }
      requestError.method ||= method;
      requestError.endpoint ||= endpoint;
      if (!isRetryableRead(method, requestError) || attempt === maxAttempts) throw requestError;
      await wait(250 * attempt);
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

export function apiUpload(endpoint, formData, { onProgress, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let requestSent = false;
    xhr.open('POST', `${BASE_URL}${endpoint}`);
    xhr.timeout = timeout;
    const token = getAuthToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = event => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      let payload = {};
      try {
        payload = JSON.parse(xhr.responseText || '{}');
      } catch {
        payload = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload.data !== undefined ? payload.data : payload);
        return;
      }
      const error = new Error(payload.message || payload.error || `HTTP Error ${xhr.status}`);
      error.status = xhr.status;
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
    xhr.onabort = () => reject(new Error('Đã hủy tải ảnh'));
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
    if (import.meta.env.PROD) {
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
