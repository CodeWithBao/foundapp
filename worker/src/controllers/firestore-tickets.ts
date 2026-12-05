import { HttpError, jsonObject, success as jsonSuccess } from '../http.ts';
import { accountIdentityKey } from '../repositories/firestore-accounts.ts';
import type { Firestore } from '../repositories/firestore-claim-views.ts';
import { firestoreTickets, ticketForbidden, ticketMissing, ticketStatuses } from '../repositories/firestore-tickets.ts';
import type { TicketStatus } from '../repositories/tickets.ts';
import type { Identity } from '../security/firebase.ts';

const base = '/api/v1/tickets';
const maxBody = 32 * 1024;
const utf8 = new TextEncoder();
const keyPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/;
const invalid = (message: string) => new HttpError(400, 'INVALID_REQUEST', message);

function stringField(value: unknown, message: string) {
  if (value == null) return '';
  if (typeof value !== 'string') throw invalid(message);
  return value.replace(/[\uD800-\uDFFF]/gu, '\ufffd');
}
function textField(value: unknown, maxBytes: number, message: string, required = false) {
  const raw = stringField(value, message);
  const trimmed = raw.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  if ((required && !trimmed) || utf8.encode(raw).length > maxBytes) throw invalid(message);
  return trimmed;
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
function digest(parts: string[]) {
  // Match Go's encoding/json.Marshal escaping, as the D1 controller does.
  return accountIdentityKey(JSON.stringify(parts).replace(/[<>&\u2028\u2029]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`));
}
function success(data: unknown, status: number, message: string) {
  const response = jsonSuccess(data, status, message);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}

export async function handleFirestoreTickets(request: Request, path: string, db: Firestore,
  identify: () => Promise<Identity>): Promise<Response | undefined> {
  const method = request.method;
  const detail = /^\/api\/v1\/tickets\/([^/]+)(?:\/(messages|status|read))?$/.exec(path);
  const action = path === base
    ? (method === 'GET' ? 'list' : method === 'POST' ? 'create' : undefined)
    : detail && (detail[2] === 'messages' && method === 'POST' ? 'message'
      : detail[2] === 'status' && method === 'PUT' ? 'status'
      : detail[2] === 'read' && method === 'PUT' ? 'read'
      : !detail[2] && method === 'GET' ? 'get' : undefined);
  if (!action) return undefined;

  const repo = firestoreTickets(db, await identify());
  const failed = {
    list: 'Cannot load tickets', create: 'Cannot create ticket', get: 'Cannot load ticket',
    message: 'Cannot save message', status: 'Cannot update ticket', read: 'Cannot mark ticket read',
  };
  try {
    if (action === 'list') {
      return success(await repo.list(new URL(request.url).searchParams.get('status')), 200, 'Tickets retrieved');
    }
    if (action === 'create') {
      await repo.authorize();
      const message = 'Invalid ticket content', body = await jsonObject(request, maxBody);
      const topic = textField(body.topic, 200, message, true), text = textField(body.initialMessage, 5000, message);
      const key = requestKey(request, body.client_request_id, message);
      return success(await repo.create({ topic, text, key, digest: await digest([topic, text]) }), 201, 'Ticket created');
    }
    let id: string;
    try { id = decodeURIComponent(detail![1]); } catch { throw ticketMissing(); }
    if (action === 'read') {
      await repo.read(id);
      return success(undefined, 200, 'Ticket read');
    }
    if (action === 'get') return success(await repo.get(id), 200, 'Ticket retrieved');

    // Preserve access-before-validation, then re-check the live actor and thread in the write transaction.
    const canRespond = await repo.authorizeThread(id);
    const body = await jsonObject(request, maxBody);
    if (action === 'message') {
      const message = 'Invalid message', text = textField(body.text, 5000, message, true);
      const key = requestKey(request, body.client_request_id, message);
      return success(await repo.message(id, { text, key, digest: await digest([id, text]) }), 200, 'Ticket retrieved');
    }
    const status = stringField(body.status, 'Invalid status');
    if (!canRespond && status !== 'RESOLVED' && status !== 'CLOSED') throw ticketForbidden();
    if (!ticketStatuses.includes(status)) throw invalid('Invalid status');
    return success(await repo.status(id, status as TicketStatus), 200, 'Ticket retrieved');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, 'TICKET_OPERATION_FAILED', failed[action]);
  }
}
