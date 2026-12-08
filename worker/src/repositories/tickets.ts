export interface TicketViewer {
  id: number;
  canRespond: boolean;
}

export type TicketStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';

interface TicketAccess {
  active: number;
  found: number;
  allowed: number;
  can_respond: number;
}

export interface TicketRow {
  id: string;
  user_id: number;
  user_name: string | null;
  user_email: string | null;
  user_role: string | null;
  topic: string | null;
  status: TicketStatus;
  unread_by_staff: number | null;
  unread_by_admin: number | null;
  unread_by_user: number | null;
  created_at: string | null;
  updated_at: string | null;
  client_request_id: string | null;
}

export interface TicketMessageRow {
  id: number;
  ticket_id: string;
  sender_id: number | null;
  sender: string | null;
  sender_name: string | null;
  text: string;
  time: string | null;
  client_request_id: string | null;
}

type SqlValue = string | number | null;
type NewRequest = { key: string | null; digest: string; now: string };

// The authenticated role is a ceiling, not a grant on its own. Recheck the
// active account and independent STAFF permission in each statement, including
// writes and the response reads in the same batch.
const actorCTE = `WITH actor AS (
  SELECT id, name, email, role, (role = 'STAFF' AND ? = 1) AS can_respond
  FROM users WHERE id = ? AND status = 'ACTIVE' AND deleted_at IS NULL
)`;
const canAccess = '(t.user_id = a.id OR a.can_respond)';
const ticketColumns = `t.id, t.user_id, t.user_name, t.user_email, t.user_role, t.topic, t.status,
  t.unread_by_staff, t.unread_by_admin, t.unread_by_user, t.created_at, t.updated_at, t.client_request_id`;
const messageColumns = `m.id, m.ticket_id, m.sender_id, m.sender, m.sender_name, m.text, m.time, m.client_request_id`;
const notifyOtherSide = `unread_by_user = CASE WHEN t.user_id <> a.id THEN 1 ELSE t.unread_by_user END,
  unread_by_staff = CASE WHEN t.user_id = a.id THEN 1 ELSE t.unread_by_staff END,
  unread_by_admin = CASE WHEN t.user_id = a.id THEN 1 ELSE t.unread_by_admin END`;

function rows<T>(result: D1Result<unknown>) {
  return result.results as T[];
}

export class TicketsRepository {
  constructor(private readonly db: D1Database) {}

  private scoped(viewer: TicketViewer, sql: string, ...values: SqlValue[]) {
    return this.db.prepare(`${actorCTE} ${sql}`).bind(viewer.canRespond ? 1 : 0, viewer.id, ...values);
  }

  private async batch(statements: D1PreparedStatement[]) {
    const result = await this.db.batch<unknown>(statements);
    if (result.some(item => !item.success)) throw new Error('Ticket database batch failed');
    return result;
  }

  private accessStatement(viewer: TicketViewer, id: string) {
    // Return only access metadata for callers who cannot see the thread.
    return this.scoped(viewer, `SELECT a.id IS NOT NULL AS active, t.id IS NOT NULL AS found,
      COALESCE(a.can_respond, 0) AS can_respond, COALESCE(${canAccess}, 0) AS allowed
      FROM (SELECT 1) LEFT JOIN actor a ON 1 LEFT JOIN support_tickets t ON t.id = ?`, id);
  }

  access(viewer: TicketViewer, id: string) {
    return this.accessStatement(viewer, id).first<TicketAccess>();
  }

  private threadStatements(viewer: TicketViewer, where: string, values: SqlValue[], extraColumns = '') {
    const from = `FROM actor a JOIN support_tickets t ON ${canAccess}`;
    return [
      this.scoped(viewer, `SELECT ${ticketColumns}${extraColumns} ${from}
        WHERE ${where} ORDER BY t.updated_at DESC, t.id DESC`, ...values),
      this.scoped(viewer, `SELECT ${messageColumns} ${from} JOIN support_ticket_messages m ON m.ticket_id = t.id
        WHERE ${where} ORDER BY m.id ASC`, ...values),
    ];
  }

  async list(viewer: TicketViewer, status: string | null, search: string | null) {
    const searchWhere = search ? ` AND (
      instr(lower(t.id), lower(?)) > 0 OR instr(lower(coalesce(t.user_name, '')), lower(?)) > 0
      OR instr(lower(coalesce(t.user_email, '')), lower(?)) > 0 OR instr(lower(coalesce(t.topic, '')), lower(?)) > 0
      OR EXISTS (SELECT 1 FROM support_ticket_messages sm WHERE sm.ticket_id = t.id AND instr(lower(sm.text), lower(?)) > 0)
    )` : '';
    const searchValues = search ? Array(5).fill(search) : [];
    const where = `${status ? 't.status = ?' : '1'}${searchWhere}`;
    const values = [...(status ? [status] : []), ...searchValues] as SqlValue[];
    const [active, tickets, messages] = await this.batch([
      this.scoped(viewer, 'SELECT id FROM actor'),
      ...this.threadStatements(viewer, where, values),
    ]);
    return { active: active.results.length > 0, tickets: rows<TicketRow>(tickets), messages: rows<TicketMessageRow>(messages) };
  }

  private async ticketBatch(viewer: TicketViewer, id: string, writes: D1PreparedStatement[] = []) {
    const results = await this.batch([
      ...writes, this.accessStatement(viewer, id), ...this.threadStatements(viewer, 't.id = ?', [id]),
    ]);
    const [access, ticket, messages] = results.slice(writes.length);
    return {
      writes: results.slice(0, writes.length), access: rows<TicketAccess>(access)[0],
      ticket: rows<TicketRow>(ticket)[0], messages: rows<TicketMessageRow>(messages),
    };
  }

  get(viewer: TicketViewer, id: string) {
    return this.ticketBatch(viewer, id);
  }

  async create(viewer: TicketViewer, input: NewRequest & { id: string; topic: string; text: string }) {
    const { id, topic, text, key, digest, now } = input;
    const statements = [this.scoped(viewer, `INSERT INTO support_tickets
      (id, user_id, user_name, user_email, user_role, topic, status, unread_by_staff, unread_by_admin,
        unread_by_user, created_at, updated_at, client_request_id, request_digest)
      SELECT ?, a.id, a.name, a.email, lower(a.role), ?, 'OPEN', 1, 1, 0, ?, ?, ?, ?
      FROM actor a WHERE 1 ON CONFLICT(user_id, client_request_id) DO NOTHING`, id, topic, now, now, key, digest)];
    if (text) {
      // changes() is scoped to this connection and sees the preceding insert
      // in D1's transaction. A replay must not add another initial message.
      statements.push(this.scoped(viewer, `INSERT INTO support_ticket_messages
        (ticket_id, sender_id, sender, sender_name, text, time)
        SELECT t.id, a.id, 'user', a.name, ?, ? FROM actor a JOIN support_tickets t ON t.user_id = a.id
        WHERE changes() = 1 AND t.id = ?`, text, now, id));
    }
    const results = await this.batch([
      ...statements, this.scoped(viewer, 'SELECT id FROM actor'),
      ...this.threadStatements(viewer, `t.user_id = a.id AND ${key === null ? 't.id = ?' : 't.client_request_id = ?'}`,
        [key ?? id], ', t.request_digest'),
    ]);
    const [active, ticket, messages] = results.slice(statements.length);
    return {
      active: active.results.length > 0, ticket: rows<TicketRow & { request_digest: string | null }>(ticket)[0],
      messages: rows<TicketMessageRow>(messages),
    };
  }

  async message(viewer: TicketViewer, id: string, { key, digest, now, text }: NewRequest & { text: string }) {
    const result = await this.ticketBatch(viewer, id, [
      this.scoped(viewer, `INSERT INTO support_ticket_messages
        (ticket_id, sender_id, sender, sender_name, text, time, client_request_id, request_digest)
        SELECT t.id, a.id, CASE WHEN t.user_id = a.id THEN 'user' ELSE 'staff' END, a.name, ?, ?, ?, ?
        FROM actor a JOIN support_tickets t ON ${canAccess}
        WHERE t.id = ? AND t.status IN ('OPEN', 'IN_PROGRESS')
        ON CONFLICT(sender_id, client_request_id) DO NOTHING RETURNING id`, text, now, key, digest, id),
      this.scoped(viewer, `UPDATE support_tickets AS t SET updated_at = ?, ${notifyOtherSide}
        FROM actor a WHERE changes() = 1 AND t.id = ? AND ${canAccess} AND t.status IN ('OPEN', 'IN_PROGRESS')`, now, id),
      this.scoped(viewer, `SELECT m.ticket_id, m.request_digest FROM actor a JOIN support_tickets t ON ${canAccess}
        JOIN support_ticket_messages m ON m.sender_id = a.id AND m.client_request_id = ? WHERE t.id = ?`, key, id),
    ]);
    return {
      ...result, inserted: result.writes[0].results.length > 0,
      previous: rows<{ ticket_id: string; request_digest: string | null }>(result.writes[2])[0],
    };
  }

  async status(viewer: TicketViewer, id: string, status: TicketStatus, now: string) {
    const result = await this.ticketBatch(viewer, id, [this.scoped(viewer,
      `UPDATE support_tickets AS t SET status = ?, updated_at = ?, ${notifyOtherSide}
      FROM actor a WHERE t.id = ? AND ${canAccess} AND (a.can_respond OR ? IN ('RESOLVED', 'CLOSED')) RETURNING id`,
      status, now, id, status)]);
    return { ...result, updated: result.writes[0].results.length > 0 };
  }

  async read(viewer: TicketViewer, id: string) {
    const [, access] = await this.batch([
      this.scoped(viewer, `UPDATE support_tickets AS t SET
        unread_by_user = CASE WHEN t.user_id = a.id THEN 0 ELSE t.unread_by_user END,
        unread_by_staff = CASE WHEN t.user_id <> a.id THEN 0 ELSE t.unread_by_staff END
        FROM actor a WHERE t.id = ? AND ${canAccess}`, id),
      this.accessStatement(viewer, id),
    ]);
    return rows<TicketAccess>(access)[0];
  }
}
