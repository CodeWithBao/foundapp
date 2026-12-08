import { HttpError } from '../http.ts';
import { AdminRepository, type AccountOperation, type Page, type UserFilters } from '../repositories/admin.ts';
import { isRole, requirePermission, type Permission, type Role } from '../security/permissions.ts';

type Actor = { id: number; role: Role; auth_revoked_at?: number };
export type AuthenticateAdmin = () => Promise<Actor>;
export const accountMutationPermission = {
  role: 'roles.manage', status: 'users.ban', archive: 'users.delete', restore: 'users.restore', permanent: 'users.delete',
} satisfies Record<AccountOperation, Permission>;

const invalid = (message: string) => new HttpError(400, 'INVALID_REQUEST', message);
const missing = () => new HttpError(404, 'NOT_FOUND', 'User not found');
const inactive = () => new HttpError(401, 'INVALID_SESSION', 'Acting account is no longer active');
const forbidden = (message: string) => new HttpError(403, 'FORBIDDEN', message);
const conflict = (message: string) => new HttpError(409, 'ACCOUNT_CONFLICT', message);

function query(request: Request) {
  const { search, searchParams } = new URL(request.url);
  try {
    if (search.includes(';')) throw new Error('Invalid query delimiter');
    decodeURIComponent(search);
  } catch {
    throw invalid('Invalid query parameters');
  }
  return searchParams;
}

function integer(raw: string) {
  return /^[+-]?\d+$/.test(raw) ? Number(raw) : NaN;
}

function pagination(params: URLSearchParams): Page {
  const page = integer(params.get('page') ?? '1');
  const limit = integer(params.get('limit') ?? '20');
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000) throw invalid('Page must be between 1 and 1000000');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('Limit must be between 1 and 100');
  return { page, limit };
}

export function adminPage(request: Request) {
  return pagination(query(request));
}

function isUserId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 4_294_967_295;
}

export function adminUserId(value: string) {
  const id = Number(value);
  if (!/^\d+$/.test(value) || !isUserId(id)) throw invalid('Invalid user ID');
  return id;
}

function mutationReason(value: unknown, required: boolean) {
  if (typeof value !== 'string') throw invalid(required ? 'Reason is required' : 'Invalid reason');
  const reason = value.trim();
  if ((required && !reason) || [...reason].length > 1000) {
    throw invalid(required ? 'Reason is required and must contain at most 1000 characters' : 'Reason must contain at most 1000 characters');
  }
  return reason;
}

function dateFilter(value: string, end: boolean) {
  if (!value) return null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const date = new Date(value.slice(0, 10));
  if ((!day && !timestamp.test(value)) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw invalid('Dates must be RFC3339 timestamps or YYYY-MM-DD');
  }
  const instant = new Date(day ? date.valueOf() + (end ? 86_400_000 : 0) : Date.parse(value));
  // SQLite dates use a four-digit year.
  if (!Number.isFinite(instant.valueOf()) || instant.toISOString().length !== 24) {
    throw invalid('Dates must be RFC3339 timestamps or YYYY-MM-DD');
  }
  return instant.toISOString();
}

function isStatus(value: unknown): value is 'ACTIVE' | 'BANNED' | 'INACTIVE' {
  return value === 'ACTIVE' || value === 'BANNED' || value === 'INACTIVE';
}

export function adminUserFilters(request: Request): UserFilters {
  const params = query(request);
  const page = pagination(params);
  const search = (params.get('search') ?? '').trim();
  const role = params.get('role') ?? '';
  const status = params.get('status') ?? '';
  const loginState = params.get('login_state') ?? '';
  const sort = params.get('sort') ?? 'created_desc';
  if (new TextEncoder().encode(search).length > 300) throw invalid('Search must contain at most 300 bytes');
  if (search.includes('\u0000')) throw invalid('Invalid search');
  if (role !== '' && !isRole(role)) throw invalid('Invalid role filter');
  if (status !== '' && status !== 'DELETED' && !isStatus(status)) throw invalid('Invalid status filter');
  if (loginState !== '' && loginState !== 'unknown' && loginState !== 'never' && loginState !== 'logged_in') throw invalid('Invalid login state filter');
  if (sort !== 'created_desc' && sort !== 'created_asc' && sort !== 'last_active_desc' && sort !== 'last_active_asc') throw invalid('Invalid sort');
  function activityDays(key: string) {
    const raw = params.get(key);
    if (raw === null || raw === '') return 0;
    const days = integer(raw);
    if (![30, 60, 90, 180].includes(days)) throw invalid('Activity day filters must be 30, 60, 90 or 180');
    return days;
  }
  const inactivityDays = activityDays('inactivity_days');
  const activeWithinDays = activityDays('active_within_days');
  if (inactivityDays && activeWithinDays) throw invalid('Use only one activity day filter');
  const createdFrom = dateFilter(params.get('created_from') ?? '', false);
  const createdTo = dateFilter(params.get('created_to') ?? '', true);
  const activeFrom = dateFilter(params.get('active_from') ?? '', false);
  const activeTo = dateFilter(params.get('active_to') ?? '', true);
  if ((createdFrom && createdTo && createdFrom >= createdTo) || (activeFrom && activeTo && activeFrom >= activeTo)) {
    throw invalid('Date range start must precede end');
  }
  return { ...page, search, role, status, loginState, sort, inactivityDays, activeWithinDays, createdFrom, createdTo, activeFrom, activeTo };
}

export class AdminService {
  private readonly repository: AdminRepository;

  constructor(db: D1Database) {
    this.repository = new AdminRepository(db);
  }

  async users(filters: UserFilters) {
    return { ...await this.repository.users(filters), page: filters.page, limit: filters.limit };
  }

  async user(id: number) {
    const detail = await this.repository.user(id);
    if (!detail) throw missing();
    const blockers = Object.keys(detail.dependencies).filter(key => detail.dependencies[key] > 0).sort();
    if (detail.user.deleted_at === null) blockers.unshift('account_not_archived');
    return { ...detail, can_permanently_delete: blockers.length === 0, permanent_delete_blockers: blockers };
  }

  async auditLogs(page: Page, id?: number) {
    return { ...await this.repository.auditLogs(page, id), ...page };
  }

  async settings() {
    return this.repository.settings();
  }

  async updateSettings(actor: Actor, body: Record<string, unknown>) {
    const allowed = ['systemName', 'slogan', 'contactEmail', 'supportPhone', 'storageRetentionDays', 'requireProof'];
    const unknown = Object.keys(body).filter(key => !allowed.includes(key));
    if (unknown.length || !Object.keys(body).length) throw invalid('No valid settings provided');
    const entries: Array<[string, unknown]> = [];
    for (const [key, value] of Object.entries(body)) {
      if (['systemName', 'slogan', 'contactEmail', 'supportPhone'].includes(key)) {
        if (typeof value !== 'string' || value.trim().length === 0 || [...value].length > 200) throw invalid('Text setting is invalid');
        if (key === 'contactEmail' && !/^\S+@\S+\.\S+$/.test(value)) throw invalid('Contact email is invalid');
        entries.push([key, value.trim()]);
      } else if (key === 'storageRetentionDays') {
        if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 3650) throw invalid('Storage retention is invalid');
        entries.push([key, value]);
      } else if (key === 'requireProof') {
        if (typeof value !== 'boolean') throw invalid('Proof requirement is invalid');
        entries.push([key, value]);
      }
    }
    return this.repository.updateSettings(actor.id, entries);
  }

  stats() { return this.repository.stats(); }

  async monthlyStats() {
    const counts = await this.repository.monthlyStats(new Date().getUTCFullYear());
    return Array.from({ length: 12 }, (_, index) => {
      const row = counts.find(count => count.month === index + 1);
      return { month: `T${index + 1}`, lost: row?.lost ?? 0, found: row?.found ?? 0 };
    });
  }

  async changeAccount(
    actor: Actor, id: number, operation: 'role' | 'status', legacy: boolean,
    body: Record<string, unknown>, ip: string, authenticate: AuthenticateAdmin,
  ) {
    const requestedRole = body.role ?? '';
    let role: Role | null = null;
    let status: 'ACTIVE' | 'BANNED' | 'INACTIVE' | null = null;
    if (operation === 'status') {
      if (requestedRole !== '' && !legacy) throw invalid('Use the separate role endpoint to change roles');
      if (requestedRole !== '') requirePermission(actor.role, 'roles.manage');
      if (!isStatus(body.status)) throw invalid('Status must be ACTIVE, BANNED or INACTIVE');
      status = body.status;
    }
    if (operation === 'role' || requestedRole !== '') {
      if (typeof requestedRole !== 'string' || !isRole(requestedRole)) throw invalid('Invalid role');
      role = requestedRole;
    }
    const reason = mutationReason(body.reason ?? '', false);
    return (await this.mutate(actor, [id], operation, reason, ip, authenticate, role, status))[0];
  }

  async archiveUsers(actor: Actor, ids: unknown, body: Record<string, unknown>, ip: string, authenticate: AuthenticateAdmin) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every(isUserId) || new Set(ids).size !== ids.length) {
      throw invalid('Provide between 1 and 100 unique valid user IDs');
    }
    return this.mutate(actor, ids, 'archive', mutationReason(body.reason, true), ip, authenticate);
  }

  async restoreUser(actor: Actor, id: number, body: Record<string, unknown>, ip: string, authenticate: AuthenticateAdmin) {
    return (await this.mutate(actor, [id], 'restore', mutationReason(body.reason, true), ip, authenticate))[0];
  }

  async permanentlyDeleteUser(actor: Actor, id: number, body: Record<string, unknown>, ip: string, authenticate: AuthenticateAdmin) {
    if (body.confirmation !== `DELETE ${id}`) throw invalid('Confirmation must be DELETE followed by the user ID');
    await this.mutate(actor, [id], 'permanent', mutationReason(body.reason, true), ip, authenticate);
  }

  private async mutate(
    actor: Actor, targetIds: number[], operation: AccountOperation, reason: string, ip: string, authenticate: AuthenticateAdmin,
    role?: Role | null, status?: 'ACTIVE' | 'BANNED' | 'INACTIVE' | null,
  ) {
    let actorEpoch: number;
    // requireAccount returns the validated epoch in production. For an adapter
    // that returns only the public id/role shape, re-authenticate after reading
    // the epoch so a stale authentication does not bless a newer database epoch.
    if (typeof actor.auth_revoked_at === 'number' && Number.isSafeInteger(actor.auth_revoked_at)) {
      actorEpoch = actor.auth_revoked_at;
    } else {
      const current = await this.repository.actor(actor.id);
      if (!current || current.deleted_at !== null || current.status !== 'ACTIVE') throw inactive();
      if (current.role !== 'ADMIN') throw forbidden('Administrator permission required');
      const confirmed = await authenticate();
      if (confirmed.id !== actor.id) throw inactive();
      requirePermission(confirmed.role, accountMutationPermission[operation]);
      actorEpoch = current.auth_revoked_at;
    }
    const result = await this.repository.changeAccount({ actorId: actor.id, actorEpoch, targetIds, role, status, operation, reason, ip });
    switch (result.verdict) {
      case 'actor_inactive': throw inactive();
      case 'actor_forbidden': throw forbidden('Administrator permission required');
      case 'target_missing': throw missing();
      case 'self_target': throw forbidden('Cannot disable, delete or demote your own account');
      case 'target_archived': throw conflict('Restore the archived account before changing it');
      case 'target_not_archived': throw conflict(operation === 'restore' ? 'Account is not archived' : 'Archive the account before permanent deletion');
      case 'retained_dependencies': throw conflict('Account has retained dependencies and cannot be permanently deleted');
      case 'target_changed': throw conflict('Account changed; retry');
      case 'last_admin': throw conflict('Cannot remove the last active administrator');
      case 'ok': return result.users;
    }
  }
}
