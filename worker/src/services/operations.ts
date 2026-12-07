import { HttpError } from '../http.ts';
import { listOperationalUsers, probeDatabase, updateActivity } from '../repositories/operations.ts';
import { requirePermission, type Role } from '../security/permissions.ts';

export function operationalDirectory(db: D1Database, role: Role) {
  requirePermission(role, 'inventory.manage');
  return listOperationalUsers(db);
}

export async function serverStatus(db: D1Database, role: Role) {
  requirePermission(role, 'system.configure');
  const start = Date.now();
  const schema = await probeDatabase(db);
  if (schema?.tables !== 11) {
    throw new HttpError(503, 'SCHEMA_NOT_READY', 'Cơ sở dữ liệu chưa sẵn sàng.');
  }
  return { topology: 'worker-d1', database: 'Connected', observed_at: new Date().toISOString(),
    latency_ms: Math.max(0, Date.now() - start) };
}

export async function recordActivity(db: D1Database, account: {
  id: number; last_active_at: string | null; last_login_at: string | null; tracking_started_at: string | null;
}, authTime: number) {
  const now = Date.now();
  if (account.tracking_started_at && Date.parse(account.last_active_at ?? '') > now - 5 * 60_000 &&
      Date.parse(account.last_login_at ?? '') >= authTime * 1000) return;
  await updateActivity(db, account.id, authTime, now);
}
