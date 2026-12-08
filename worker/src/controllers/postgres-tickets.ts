import { HttpError, failure, field, jsonObject, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv, type PostgresIdentity } from '../services/postgres-auth.ts';

const statuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as const;
type TicketStatus = typeof statuses[number];

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv): Promise<PostgresIdentity> {
  const value = request.headers.get('authorization') ?? '';
  if (!value.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, value.slice(7).trim(), env);
}

function canRespond(identity: PostgresIdentity) {
  return identity.account.role === 'STAFF' || identity.account.role === 'ADMIN';
}

function requestKey(request: Request, body: Record<string, unknown>) {
  const header = request.headers.get('idempotency-key')?.trim() ?? '';
  const bodyKey = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : '';
  const key = header || bodyKey || null;
  if ((header && bodyKey && header !== bodyKey) || (key && !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/.test(key))) {
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Mã idempotency không hợp lệ.');
  }
  return key;
}

async function digest(parts: string[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, value => value.toString(16).padStart(2, '0')).join('');
}

const ticketColumns = `t.id, t.user_id, t.user_name, t.user_email, t.user_role, t.topic, t.status,
  t.unread_by_staff, t.unread_by_admin, t.unread_by_user, t.created_at, t.updated_at, t.client_request_id`;
const messageColumns = `m.id, m.ticket_id, m.sender_id, m.sender, m.sender_name, m.text, m.time, m.client_request_id`;

function ticketDto(row: Record<string, any>, messages: Record<string, any>[]) {
  return {
    id: row.id, userId: row.user_id, userName: row.user_name ?? '', userEmail: row.user_email ?? '',
    userRole: row.user_role ?? '', topic: row.topic ?? '', status: row.status,
    unreadByStaff: Boolean(row.unread_by_staff), unreadByAdmin: Boolean(row.unread_by_admin), unreadByUser: Boolean(row.unread_by_user),
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.client_request_id ? { client_request_id: row.client_request_id } : {}),
    messages: messages.map(message => ({
      id: message.id, sender: message.sender ?? '', senderName: message.sender_name ?? '', text: message.text, time: message.time,
      ...(message.sender_id === null ? {} : { sender_id: message.sender_id }),
      ...(message.client_request_id ? { client_request_id: message.client_request_id } : {}),
    })),
  };
}

async function load(db: PostgresDatabase, identity: PostgresIdentity, id: string) {
  const ticket = await db.query(`SELECT ${ticketColumns} FROM support_tickets t WHERE t.id = $1 AND (t.user_id = $2 OR $3 = TRUE)`, [id, identity.account.id, canRespond(identity)]);
  if (!ticket.rows[0]) throw new HttpError(404, 'NOT_FOUND', 'Ticket không tồn tại.');
  const messages = await db.query(`SELECT ${messageColumns} FROM support_ticket_messages m WHERE m.ticket_id = $1 ORDER BY m.id ASC`, [id]);
  return ticketDto(ticket.rows[0], messages.rows);
}

export async function handlePostgresTickets(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/tickets' && !/^\/api\/v1\/tickets\/[^/]+(?:\/(messages|status|read))?$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    const detail = /^\/api\/v1\/tickets\/([^/]+)(?:\/(messages|status|read))?$/.exec(path);
    if (path === '/api/v1/tickets' && request.method === 'GET') {
      const query = new URL(request.url).searchParams;
      const status = query.get('status');
      const search = query.get('search')?.trim() ?? '';
      if (new TextEncoder().encode(search).length > 100) throw new HttpError(400, 'INVALID_REQUEST', 'Từ khóa tìm kiếm quá dài.');
      const values: unknown[] = [current.account.id, canRespond(current)];
      const where = ['(t.user_id = $1 OR $2 = TRUE)'];
      if (status && status !== 'all') { if (!statuses.includes(status as TicketStatus)) throw new HttpError(400, 'INVALID_STATUS', 'Trạng thái ticket không hợp lệ.'); values.push(status); where.push(`t.status = $${values.length}`); }
      if (search) {
        const placeholders = Array.from({ length: 5 }, () => { values.push(search); return `$${values.length}`; });
        where.push(`(lower(t.id) LIKE '%' || lower(${placeholders[0]}) || '%' OR lower(coalesce(t.user_name, '')) LIKE '%' || lower(${placeholders[1]}) || '%' OR lower(coalesce(t.user_email, '')) LIKE '%' || lower(${placeholders[2]}) || '%' OR lower(coalesce(t.topic, '')) LIKE '%' || lower(${placeholders[3]}) || '%' OR EXISTS (SELECT 1 FROM support_ticket_messages sm WHERE sm.ticket_id = t.id AND lower(sm.text) LIKE '%' || lower(${placeholders[4]}) || '%'))`);
      }
      const tickets = await db.query<Record<string, any>>(`SELECT ${ticketColumns} FROM support_tickets t WHERE ${where.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC`, values);
      const messages = await db.query<Record<string, any>>(`SELECT ${messageColumns} FROM support_ticket_messages m JOIN support_tickets t ON t.id = m.ticket_id WHERE (t.user_id = $1 OR $2 = TRUE) ORDER BY m.id ASC`, values.slice(0, 2));
      const grouped = new Map<string, Record<string, any>[]>();
      for (const message of messages.rows) grouped.set(message.ticket_id as string, [...(grouped.get(message.ticket_id as string) ?? []), message]);
      return success(tickets.rows.map(ticket => ticketDto(ticket, grouped.get(ticket.id) ?? [])));
    }
    if (path === '/api/v1/tickets' && request.method === 'POST') {
      const body = await jsonObject(request) as Record<string, unknown>;
      const topic = field(body.topic, 200, true);
      const text = field(body.initialMessage, 5000);
      const key = requestKey(request, body);
      const requestDigest = await digest([topic, text]);
      const id = `TK-${crypto.randomUUID()}`;
      const result = await db.transaction(async tx => {
        const existing = key ? await tx.query<Record<string, any>>(`SELECT request_digest, id FROM support_tickets WHERE user_id = $1 AND client_request_id = $2`, [current.account.id, key]) : { rows: [] as Record<string, any>[] };
        if (existing.rows[0]) {
          if (existing.rows[0].request_digest !== requestDigest) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Yêu cầu tạo ticket bị trùng mã nhưng khác nội dung.');
          return load(tx, current, String(existing.rows[0].id));
        }
        await tx.query(`INSERT INTO support_tickets (id, client_request_id, request_digest, user_id, user_name, user_email, user_role, topic, status, unread_by_staff, unread_by_admin, unread_by_user) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OPEN', TRUE, TRUE, FALSE)`, [id, key, requestDigest, current.account.id, current.account.name, current.account.email, current.account.role.toLowerCase(), topic]);
        await tx.query(`INSERT INTO notifications (user_id, title, message, type, related_id) SELECT u.id, 'Ticket hỗ trợ mới', $1, 'TICKET_CREATED', 0 FROM users u WHERE u.role IN ('STAFF', 'ADMIN') AND u.status = 'ACTIVE' AND u.deleted_at IS NULL`, [`Ticket ${id} cần được tiếp nhận: ${topic}`]);
        if (text) await tx.query(`INSERT INTO support_ticket_messages (ticket_id, sender_id, client_request_id, request_digest, sender, sender_name, text) VALUES ($1, $2, $3, $4, 'user', $5, $6)`, [id, current.account.id, key, requestDigest, current.account.name, text]);
        return load(tx, current, id);
      });
      return success(await result, 201);
    }
    if (!detail) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
    const id = decodeURIComponent(detail[1]);
    if (!detail[2] && request.method === 'GET') return success(await load(db, current, id));
    if (detail[2] === 'read' && request.method === 'PUT') {
      const ticket = await db.query<{ user_id: number }>('SELECT user_id FROM support_tickets WHERE id = $1 AND (user_id = $2 OR $3 = TRUE)', [id, current.account.id, canRespond(current)]);
      if (!ticket.rows[0]) throw new HttpError(404, 'NOT_FOUND', 'Ticket không tồn tại.');
      await db.query('UPDATE support_tickets SET unread_by_user = CASE WHEN user_id = $2 THEN FALSE ELSE unread_by_user END, unread_by_staff = CASE WHEN user_id <> $2 AND $3 = TRUE THEN FALSE ELSE unread_by_staff END, unread_by_admin = CASE WHEN user_id <> $2 AND $3 = TRUE THEN FALSE ELSE unread_by_admin END WHERE id = $1', [id, current.account.id, canRespond(current)]);
      return success(null);
    }
    if (detail[2] === 'messages' && request.method === 'POST') {
      if (!await db.query('SELECT 1 FROM support_tickets WHERE id = $1 AND (user_id = $2 OR $3 = TRUE) AND status IN (\'OPEN\', \'IN_PROGRESS\')', [id, current.account.id, canRespond(current)]).then(result => result.rows[0])) throw new HttpError(404, 'NOT_FOUND', 'Ticket không tồn tại hoặc đã đóng.');
      const body = await jsonObject(request) as Record<string, unknown>;
      const text = field(body.text, 5000, true);
      const key = requestKey(request, body);
      const requestDigest = await digest([id, text]);
      const result = await db.transaction(async tx => {
        if (key) {
          const previous = await tx.query('SELECT ticket_id, request_digest FROM support_ticket_messages WHERE sender_id = $1 AND client_request_id = $2', [current.account.id, key]);
          if (previous.rows[0]) {
            if (previous.rows[0].ticket_id !== id || previous.rows[0].request_digest !== requestDigest) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Tin nhắn bị trùng mã nhưng khác nội dung.');
            return load(tx, current, id);
          }
        }
        await tx.query(`INSERT INTO support_ticket_messages (ticket_id, sender_id, client_request_id, request_digest, sender, sender_name, text) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, current.account.id, key, requestDigest, canRespond(current) ? 'staff' : 'user', current.account.name, text]);
        await tx.query(`UPDATE support_tickets SET updated_at = NOW(), unread_by_user = CASE WHEN user_id <> $2 THEN TRUE ELSE unread_by_user END, unread_by_staff = CASE WHEN user_id = $2 THEN TRUE ELSE unread_by_staff END, unread_by_admin = CASE WHEN user_id = $2 THEN TRUE ELSE unread_by_admin END, status = CASE WHEN $3 = TRUE AND status = 'OPEN' THEN 'IN_PROGRESS' ELSE status END WHERE id = $1`, [id, current.account.id, canRespond(current)]);
        if (canRespond(current)) await tx.query(`INSERT INTO notifications (user_id, title, message, type, related_id) SELECT user_id, 'Phản hồi ticket', $1, 'TICKET_REPLY', 0 FROM support_tickets WHERE id = $2`, [text.slice(0, 500), id]);
        else await tx.query(`INSERT INTO notifications (user_id, title, message, type, related_id) SELECT u.id, 'Tin nhắn ticket mới', $1, 'TICKET_REPLY', 0 FROM users u WHERE u.role IN ('STAFF', 'ADMIN') AND u.status = 'ACTIVE' AND u.deleted_at IS NULL`, [text.slice(0, 500)]);
        return load(tx, current, id);
      });
      return success(await result);
    }
    if (detail[2] === 'status' && request.method === 'PUT') {
      const body = await jsonObject(request) as Record<string, unknown>;
      const status = field(body.status, 20, true).toUpperCase() as TicketStatus;
      if (!statuses.includes(status)) throw new HttpError(400, 'INVALID_STATUS', 'Trạng thái ticket không hợp lệ.');
      if (!canRespond(current) && !['RESOLVED', 'CLOSED'].includes(status)) throw new HttpError(403, 'FORBIDDEN', 'Bạn không có quyền đổi trạng thái này.');
      const updated = await db.query(`UPDATE support_tickets SET status = $1, updated_at = NOW(), unread_by_user = CASE WHEN user_id <> $2 THEN TRUE ELSE unread_by_user END, unread_by_staff = CASE WHEN user_id = $2 THEN TRUE ELSE unread_by_staff END, unread_by_admin = CASE WHEN user_id = $2 THEN TRUE ELSE unread_by_admin END WHERE id = $3 AND (user_id = $2 OR $4 = TRUE) RETURNING id`, [status, current.account.id, id, canRespond(current)]);
      if (!updated.rows[0]) throw new HttpError(404, 'NOT_FOUND', 'Ticket không tồn tại.');
      return success(await load(db, current, id));
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
  } catch (error) {
    if (error instanceof HttpError) return failure(error);
    throw error;
  }
}
