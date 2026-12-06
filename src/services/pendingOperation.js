import authService from './authService';
import { getAuthSessionKey } from './apiClient';
import { sessionChanged } from './firebaseSession';

// Persist identifiers and SHA-256 digests only. Never persist payloads or tokens,
// never schedule/resubmit requests: callers explicitly invoke each attempt.
const PREFIX = 'unifind:pending-operation:v1:';
const memory = new Map();
const canonical = value => {
  if (Array.isArray(value)) return value.map(v => canonical(v ?? null));
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, canonical(value[k])]));
  return value;
};
export async function operationDigest(value) {
  const bytes = value instanceof ArrayBuffer ? value : new TextEncoder().encode(JSON.stringify(canonical(value)));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}
export async function beginPendingOperation(operation, payload, explicitKey) {
  const session = getAuthSessionKey();
  const actor = authService.getCurrentUser()?.id ?? 'anonymous';
  const digest = await operationDigest([operation, actor, payload]);
  if (session !== getAuthSessionKey()) throw sessionChanged();
  const slot = PREFIX + digest;
  let previous = memory.get(slot);
  try { previous = JSON.parse(localStorage.getItem(slot)) || previous; } catch { /* In-memory fallback. */ }
  const key = explicitKey || (previous?.digest === digest ? previous.key : null) || globalThis.crypto.randomUUID();
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/.test(key)) throw new Error('Invalid client request identifier');
  const record = { key, digest };
  memory.set(slot, record);
  try { localStorage.setItem(slot, JSON.stringify(record)); } catch { /* In-memory fallback. */ }
  return { key, assertCurrent() { if (session !== getAuthSessionKey()) throw sessionChanged(); }, clear() {
    memory.delete(slot);
    try { if (JSON.parse(localStorage.getItem(slot))?.key === key) localStorage.removeItem(slot); } catch { /* Optional persistence. */ }
  } };
}
export async function withPendingOperation(operation, payload, send, explicitKey) {
  const pending = await beginPendingOperation(operation, payload, explicitKey);
  try {
    pending.assertCurrent();
    const result = await send(pending.key);
    pending.assertCurrent();
    pending.clear();
    return result;
  } catch (error) {
    // A timeout/5xx may follow a committed transaction. Preserve its key.
    if (!error.isUncertain && [400, 401, 403, 404, 413, 415, 422].includes(error.status)) pending.clear();
    throw error;
  }
}
