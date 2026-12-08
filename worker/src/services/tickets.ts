import { HttpError, jsonObject } from '../http.ts';
import type { TicketMessageRow, TicketRow, TicketsRepository, TicketStatus } from '../repositories/tickets.ts';
import { hasPermission, type Role } from '../security/permissions.ts';

type Actor = { id: number; role: Role };
const viewer = (actor: Actor) => ({ id: actor.id, canRespond: hasPermission(actor.role, 'tickets.respond') });
const statuses: readonly string[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
const keyPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/;
// All fields within their byte limits fit even if escaped as \uXXXX in JSON.
const maxBody = 32 * 1024;
const utf8 = new TextEncoder();
const zeroTime = '0001-01-01T00:00:00Z';
const forbidden = () => new HttpError(403, 'FORBIDDEN', 'Access denied');
const invalid = (message: string) => new HttpError(400, 'INVALID_REQUEST', message);

function requireAccess(access: Awaited<ReturnType<TicketsRepository['access']>>) {
  if (!access?.active) throw forbidden();
  if (!access.found) throw new HttpError(404, 'NOT_FOUND', 'Ticket not found');
  if (!access.allowed) throw forbidden();
  return access;
}

function stringField(value: unknown, message: string) {
  if (value == null) return '';
  if (typeof value !== 'string') throw invalid(message);
  // Go's JSON decoder replaces unpaired UTF-16 surrogates with U+FFFD.
  return value.replace(/[\uD800-\uDFFF]/gu, '\ufffd');
}

function textField(value: unknown, maxBytes: number, message: string, required = false) {
  const raw = stringField(value, message);
  const text = raw.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  if ((required && !text) || utf8.encode(raw).length > maxBytes) throw invalid(message);
  return text;
}

function requestKey(request: Request, body: unknown, message: string) {
  const bodyKey = stringField(body, message);
  const header = request.headers.get('idempotency-key') ?? '';
  const key = header || bodyKey;
  if ((header && bodyKey && header !== bodyKey) || (key && !keyPattern.test(key))) {
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'invalid idempotency key (use 1-64 safe ASCII characters)');
  }
  return key || null;
}

async function digestRequest(parts: string[]) {
  // Match encoding/json.Marshal (including HTML and line-separator escaping)
  // so a request can replay rows imported from Go, not just Worker writes.
  const json = JSON.stringify(parts).replace(/[<>&\u2028\u2029]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(json)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function messageDto(row: TicketMessageRow) {
  return {
    id: row.id, sender: row.sender ?? '', senderName: row.sender_name ?? '', text: row.text, time: row.time ?? zeroTime,
    ...(row.sender_id === null ? {} : { sender_id: row.sender_id }),
    ...(row.client_request_id === null ? {} : { client_request_id: row.client_request_id }),
  };
}

function ticketDto(row: TicketRow | undefined, messages: TicketMessageRow[]) {
  if (!row) throw new Error('Missing authorized ticket');
  return {
    id: row.id, userId: row.user_id, userName: row.user_name ?? '', userEmail: row.user_email ?? '',
    userRole: row.user_role ?? '', topic: row.topic ?? '', status: row.status,
    unreadByStaff: row.unread_by_staff === 1, unreadByAdmin: row.unread_by_admin === 1, unreadByUser: row.unread_by_user === 1,
    createdAt: row.created_at ?? zeroTime, updatedAt: row.updated_at ?? zeroTime, messages: messages.map(messageDto),
    ...(row.client_request_id === null ? {} : { client_request_id: row.client_request_id }),
  };
}

export async function listTickets(repo: TicketsRepository, actor: Actor, status: string | null, search: string | null) {
  const query = search?.trim() ?? '';
  if (utf8.encode(query).length > 100) throw invalid('Ticket search is too long');
  const result = await repo.list(viewer(actor), status === 'all' ? null : status, query || null);
  if (!result.active) throw forbidden();
  const byTicket = new Map<string, TicketMessageRow[]>();
  for (const message of result.messages) {
    const thread = byTicket.get(message.ticket_id);
    if (thread) thread.push(message);
    else byTicket.set(message.ticket_id, [message]);
  }
  return result.tickets.map(ticket => ticketDto(ticket, byTicket.get(ticket.id) ?? []));
}

export async function getTicket(repo: TicketsRepository, actor: Actor, id: string) {
  const result = await repo.get(viewer(actor), id);
  requireAccess(result.access);
  return ticketDto(result.ticket, result.messages);
}

export async function createTicket(repo: TicketsRepository, actor: Actor, request: Request) {
  const message = 'Invalid ticket content';
  const body = await jsonObject(request, maxBody);
  const topic = textField(body.topic, 200, message, true);
  const text = textField(body.initialMessage, 5000, message);
  const key = requestKey(request, body.client_request_id, message);
  const digest = await digestRequest([topic, text]);
  const result = await repo.create(viewer(actor), { id: `TK-${crypto.randomUUID()}`, topic, text, key, digest, now: new Date().toISOString() });
  if (!result.active) throw forbidden();
  if (key !== null && result.ticket && result.ticket.request_digest !== digest) {
    throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Cannot create ticket');
  }
  return ticketDto(result.ticket, result.messages);
}

export async function addTicketMessage(repo: TicketsRepository, actor: Actor, id: string, request: Request) {
  const scope = viewer(actor);
  // The preflight preserves Go's access-before-validation behavior. The
  // repository checks access again inside the atomic write and read-back.
  requireAccess(await repo.access(scope, id));
  const message = 'Invalid message';
  const body = await jsonObject(request, maxBody);
  const text = textField(body.text, 5000, message, true);
  const key = requestKey(request, body.client_request_id, message);
  const digest = await digestRequest([id, text]);
  const result = await repo.message(scope, id, { key, digest, text, now: new Date().toISOString() });
  requireAccess(result.access);
  if (!result.inserted) {
    if (!result.previous) throw new HttpError(409, 'TICKET_NOT_OPEN', 'Cannot save message');
    if (result.previous.ticket_id !== id || result.previous.request_digest !== digest) {
      throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Cannot save message');
    }
  }
  return ticketDto(result.ticket, result.messages);
}

export async function updateTicketStatus(repo: TicketsRepository, actor: Actor, id: string, request: Request) {
  const scope = viewer(actor);
  const access = requireAccess(await repo.access(scope, id));
  const body = await jsonObject(request, maxBody);
  const status = stringField(body.status, 'Invalid status');
  if (!access.can_respond && status !== 'RESOLVED' && status !== 'CLOSED') throw forbidden();
  if (!statuses.includes(status)) throw invalid('Invalid status');
  const result = await repo.status(scope, id, status as TicketStatus, new Date().toISOString());
  requireAccess(result.access);
  if (!result.updated) throw forbidden();
  return ticketDto(result.ticket, result.messages);
}

export async function markTicketRead(repo: TicketsRepository, actor: Actor, id: string) {
  requireAccess(await repo.read(viewer(actor), id));
}
