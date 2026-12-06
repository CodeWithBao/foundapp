const BRIDGE_NAME = 'UniFindGoogleSignInV1';
const TIMEOUT_MS = 180_000;
const TOKEN_FORMAT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
export const ANDROID_BROWSER_LOGIN_HREF = '/login?androidBrowser=1';

function getBridge() {
  if (typeof window === 'undefined' || window.top !== window || !window.isSecureContext
      || typeof window.crypto?.getRandomValues !== 'function') return null;
  const bridge = window[BRIDGE_NAME];
  return typeof bridge?.postMessage === 'function' && typeof bridge.addEventListener === 'function'
    && typeof bridge.removeEventListener === 'function' ? bridge : null;
}

export function getAndroidGoogleMode() {
  const userAgent = typeof window === 'undefined' ? '' : window.navigator.userAgent;
  if (/(?:^|\s)UniFindAndroid\/1(?:\s|$)/.test(userAgent)) return getBridge() ? 'native' : 'external';
  if (/\bAndroid\b/i.test(userAgent) && /;\s*wv\b/i.test(userAgent)) return 'manual';
  return 'browser';
}

const messages = {
  canceled: 'Bạn đã hủy đăng nhập bằng Google.',
  unavailable: 'Không thể đăng nhập Google trong ứng dụng. Hãy mở trang đăng nhập trong trình duyệt.',
  busy: 'Đang có một yêu cầu đăng nhập Google. Vui lòng thử lại.',
  failed: 'Không thể đăng nhập bằng Google. Vui lòng thử lại hoặc mở trang đăng nhập trong trình duyệt.',
};

function signInError(reason) {
  return Object.assign(new Error(messages[reason]), { code: `ANDROID_GOOGLE_${reason.toUpperCase()}` });
}

let inFlight = false;

export async function requestAndroidGoogleIdToken(signal) {
  if (signal?.aborted) throw signInError('canceled');
  const bridge = getBridge();
  if (!bridge || getAndroidGoogleMode() !== 'native') throw signInError('unavailable');
  if (inFlight) throw signInError('busy');

  const id = Array.from(window.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  inFlight = true;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const settle = (error, idToken, notifyNative = false) => {
      if (settled) return;
      settled = true;
      inFlight = false;
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', abort);
      signal?.removeEventListener('abort', abort);
      bridge.removeEventListener('message', onReply);
      if (notifyNative) {
        try { bridge.postMessage(`cancel:${id}`); } catch { /* The document may be leaving. */ }
      }
      if (error) reject(error);
      else resolve(idToken);
    };
    const abort = () => settle(signInError('canceled'), undefined, true);
    const onReply = event => {
      if (typeof event.data !== 'string' || event.data.length > 17_000) return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message?.id !== id) return;
      if (message.status === 'ok' && typeof message.idToken === 'string'
          && message.idToken.length <= 16_384 && TOKEN_FORMAT.test(message.idToken)) {
        settle(null, message.idToken);
      } else {
        const reason = ['canceled', 'unavailable', 'busy'].includes(message.status) ? message.status : 'failed';
        settle(signInError(reason));
      }
    };
    bridge.addEventListener('message', onReply);
    window.addEventListener('pagehide', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    timer = window.setTimeout(() => settle(signInError('unavailable'), undefined, true), TIMEOUT_MS);
    try {
      bridge.postMessage(`signin:${id}`);
    } catch {
      settle(signInError('unavailable'), undefined, true);
    }
  });
}
