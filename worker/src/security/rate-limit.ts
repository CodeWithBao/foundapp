import { HttpError } from '../http.ts';

export async function requestRateKey(request: Request) {
  const address = request.headers.get('cf-connecting-ip');
  if (!address || !/^[a-fA-F0-9.:]{3,45}$/.test(address)) return 'unknown';
  // The date bounds cross-day correlation; the exchange does not persist the address.
  const scope = Math.floor(Date.now() / 86_400_000);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${scope}:${address}`));
  return Array.from(new Uint8Array(bytes).subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function takeRateLimit(db: D1Database, key: string, max: number, windowSeconds: number) {
  const now = Math.floor(Date.now() / 1000);
  const window = now - (now % windowSeconds);
  const row = await db.prepare(`INSERT INTO rate_limits (key, window_start, hits) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET
      hits = CASE WHEN excluded.window_start > rate_limits.window_start THEN 1 ELSE rate_limits.hits + 1 END,
      window_start = MAX(excluded.window_start, rate_limits.window_start)
    WHERE excluded.window_start > rate_limits.window_start OR rate_limits.hits < ?
    RETURNING hits`).bind(key, window, max).first();
  if (!row) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh. Vui lòng thử lại sau.');
}
