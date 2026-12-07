import { HttpError } from '../http.ts';
import type { Identity } from '../security/firebase.ts';
import { hasPermission } from '../security/permissions.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { accountIdentityKey, firestoreAccounts } from './firestore-accounts.ts';
import { bool, boolean, checked, corrupt, documentId, int, isNull, nil, number, optionalText, readText, text, time,
  type Fields, type Firestore } from './firestore-claim-views.ts';
import type { FirestoreDocument, FirestoreWrite } from './firestore.ts';
import type { TicketStatus } from './tickets.ts';

// An import must populate both reservation collections and seed the message counter
// to the highest historical numeric ID, including IDs that were removed.
const tickets = 'support_tickets', messages = 'support_ticket_messages';
const createKeys = 'support_ticket_create_keys', messageKeys = 'support_ticket_message_keys';
const maxTickets = 25, maxThread = 50, maxListMessages = 100;
const zeroTime = '0001-01-01T00:00:00Z';
const utf8 = new TextEncoder();
export const ticketStatuses: readonly string[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
export const ticketForbidden = () => new HttpError(403, 'FORBIDDEN', 'Access denied');
export const ticketMissing = () => new HttpError(404, 'NOT_FOUND', 'Ticket not found');
const budget = () => new HttpError(503, 'FIRESTORE_TICKET_READ_LIMIT', 'Ticket query exceeds the supported Firestore read budget.');
const conflict = (message: string) => new HttpError(409, 'IDEMPOTENCY_CONFLICT', message);
const validId = (id: string) => /^[A-Za-z0-9_-]{1,200}$/.test(id) && !/^__.*__$/.test(id);
const canRespond = (actor: Awaited<ReturnType<typeof requireFirestoreAccount>>) => hasPermission(actor.role, 'tickets.respond');

type Input = { key: string | null; digest: string; text: string };
type Loaded = { doc: FirestoreDocument; fields: Fields };
type Ticket = Loaded & { id: string; owner: number };

function limitedText(value: Fields[string] | undefined, maxBytes: number) {
  const result = optionalText(value);
  if (utf8.encode(result).length > maxBytes) return corrupt();
  return result;
}
function flag(value: Fields[string] | undefined) { return value && !isNull(value) ? boolean(value) : false; }
function stamp(value: Fields[string] | undefined) {
  if (!value || isNull(value)) return zeroTime;
  const raw = 'timestampValue' in value ? value.timestampValue : readText(value);
  const match = typeof raw === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(raw);
  if (!match || !Number.isFinite(Date.parse(match[1] + 'Z')) || new Date(match[1] + 'Z').toISOString().slice(0, 19) !== match[1]) return corrupt();
  // Firestore omits zero fractions in its result, including on reads after a commit.
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  return `${match[1]}${fraction ? `.${fraction.padEnd(Math.ceil(fraction.length / 3) * 3, '0')}` : ''}Z`;
}
function timeKey(raw: string) {
  const [base, fraction = ''] = raw.slice(0, -1).split('.');
  return `${base}.${fraction.padEnd(9, '0')}`;
}
function statusOf(fields: Fields) {
  const status = readText(fields.status);
  if (!ticketStatuses.includes(status)) return corrupt();
  return status as TicketStatus;
}
function messageView(id: number, fields: Fields) {
  const key = limitedText(fields.client_request_id, 64);
  return { id, sender: limitedText(fields.sender, 5), senderName: limitedText(fields.sender_name, 512),
    text: limitedText(fields.text, 5000), time: stamp(fields.time),
    ...(fields.sender_id && !isNull(fields.sender_id) ? { sender_id: number(fields.sender_id) } : {}),
    ...(key ? { client_request_id: key } : {}) };
}
function ticketView(ticket: Ticket, history: ReturnType<typeof messageView>[]) {
  const { id, owner, fields: f } = ticket, key = limitedText(f.client_request_id, 64);
  return { id, userId: owner, userName: limitedText(f.user_name, 512), userEmail: limitedText(f.user_email, 512),
    userRole: limitedText(f.user_role, 16), topic: limitedText(f.topic, 200), status: statusOf(f),
    unreadByStaff: flag(f.unread_by_staff), unreadByAdmin: flag(f.unread_by_admin), unreadByUser: flag(f.unread_by_user),
    createdAt: stamp(f.created_at), updatedAt: stamp(f.updated_at), messages: history,
    ...(key ? { client_request_id: key } : {}) };
}

export function firestoreTickets(db: Firestore, identity: Identity) {
  const accounts = firestoreAccounts(db);
  const actor = (tx?: string) => requireFirestoreAccount(accounts, identity, tx);
  async function load(collection: string, id: number | string, tx?: string) {
    const doc = await db.get(collection, String(id), tx);
    return doc ? { doc, fields: checked(db, collection, id, doc) } : null;
  }
  function put(collection: string, id: number | string, fields: Fields, previous?: FirestoreDocument): FirestoreWrite {
    if (previous && !previous.updateTime) return corrupt();
    return { update: { name: db.name(collection, String(id)), fields },
      currentDocument: previous ? { updateTime: previous.updateTime! } : { exists: false } };
  }
  function ticketRow(id: string, doc: FirestoreDocument): Ticket {
    if (!validId(id)) return corrupt();
    const fields = checked(db, tickets, id, doc);
    if (readText(fields.id) !== id) return corrupt();
    return { id, owner: number(fields.user_id), fields, doc };
  }
  async function access(user: Awaited<ReturnType<typeof actor>>, id: string, tx?: string) {
    if (!validId(id)) throw ticketMissing();
    const doc = await db.get(tickets, id, tx);
    if (!doc) throw ticketMissing();
    const ticket = ticketRow(id, doc);
    if (ticket.owner !== user.id && !canRespond(user)) throw ticketForbidden();
    return ticket;
  }
  async function history(id: string, tx: string, limit = maxThread) {
    const docs = await db.runQuery(messages, [{ field: 'ticket_id', equal: { stringValue: id } }], Math.min(limit, maxThread) + 1,
      { transaction: tx });
    if (docs.length > limit || docs.length > maxThread) throw budget();
    const seen = new Set<number>();
    return docs.map(doc => {
      const messageId = documentId(db, messages, doc), fields = checked(db, messages, messageId, doc);
      if (readText(fields.ticket_id) !== id || seen.has(messageId)) return corrupt();
      seen.add(messageId);
      return { id: messageId, fields, view: messageView(messageId, fields) };
    }).sort((a, b) => a.id - b.id);
  }
  async function allocateMessage(tx: string) {
    const counter = await load('counters', messages, tx);
    if (!counter && (await db.runQuery(messages, [], 1, { transaction: tx,
      orderBy: [{ field: '__name__', direction: 'ASCENDING' }] })).length) return corrupt();
    const id = (counter ? number(counter.fields.last_id, 0) : 0) + 1;
    if (!Number.isSafeInteger(id) || await load(messages, id, tx)) return corrupt();
    return { id, write: put('counters', messages, { ...counter?.fields, last_id: int(id) }, counter?.doc) };
  }
  function messageFields(id: number, ticket: string, user: Awaited<ReturnType<typeof actor>>, owner: boolean,
    input: Input, now: string): Fields {
    return { id: int(id), ticket_id: text(ticket), sender_id: int(user.id), sender: text(owner ? 'user' : 'staff'),
      sender_name: text(user.name), text: text(input.text), time: time(now),
      client_request_id: input.key === null ? nil : text(input.key), request_digest: input.key === null ? nil : text(input.digest) };
  }
  async function reservation(collection: string, userId: number, key: string | null, tx: string) {
    if (key === null) return null;
    const id = await accountIdentityKey(JSON.stringify([userId, key]));
    const row = await load(collection, id, tx);
    if (row && (number(row.fields.actor_id) !== userId || readText(row.fields.key) !== key)) return corrupt();
    return { id, row, fields: { actor_id: int(userId), key: text(key) } };
  }
  function otherSide(ticket: Ticket, actorId: number): Fields {
    return ticket.owner === actorId ? { unread_by_staff: bool(true), unread_by_admin: bool(true) } : { unread_by_user: bool(true) };
  }

  return {
    async authorize() { await actor(); },
    async authorizeThread(id: string) {
      const user = await actor();
      await access(user, id);
      return canRespond(user);
    },
    list(status: string | null) { return db.transact(async tx => {
      const user = await actor(tx), privileged = canRespond(user);
      if (status && status !== 'all' && !ticketStatuses.includes(status)) return { result: [], writes: [] };
      const wanted = status && status !== 'all' ? status : null;
      // Equality-only filters use default single-field indexes (Firestore can merge
      // owner and status). Sort only after confirming the result is complete.
      const filters = [...(privileged ? [] : [{ field: 'user_id', equal: { integerValue: String(user.id) } }]),
        ...(wanted ? [{ field: 'status', equal: { stringValue: wanted } }] : [])];
      const docs = await db.runQuery(tickets, filters, maxTickets + 1, { transaction: tx,
        ...(filters.length ? {} : { orderBy: [{ field: '__name__', direction: 'ASCENDING' }] }) });
      if (docs.length > maxTickets) throw budget();
      const seen = new Set<string>(), result = [];
      let remaining = maxListMessages;
      for (const doc of docs) {
        const row = ticketRow(doc.name.split('/').at(-1) ?? '', doc);
        if (seen.has(row.id) || (!privileged && row.owner !== user.id) || (wanted && statusOf(row.fields) !== wanted)) return corrupt();
        seen.add(row.id);
        const rows = await history(row.id, tx, remaining);
        remaining -= rows.length;
        result.push(ticketView(row, rows.map(m => m.view)));
      }
      result.sort((a, b) => {
        const x = timeKey(a.updatedAt), y = timeKey(b.updatedAt);
        return x < y ? 1 : x > y ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      return { result, writes: [] };
    }); },
    get(id: string) { return db.transact(async tx => {
      const ticket = await access(await actor(tx), id, tx);
      return { result: ticketView(ticket, (await history(id, tx)).map(m => m.view)), writes: [] };
    }); },
    create(input: Input & { topic: string }) {
      const id = `TK-${crypto.randomUUID()}`;
      return db.transact(async tx => {
        const user = await actor(tx), key = await reservation(createKeys, user.id, input.key, tx);
        if (key?.row) {
          const reserved = readText(key.row.fields.ticket_id);
          if (!validId(reserved)) return corrupt();
          const doc = await db.get(tickets, reserved, tx);
          if (!doc) return corrupt();
          const previous = ticketRow(reserved, doc), digest = readText(key.row.fields.digest);
          if (previous.owner !== user.id || readText(previous.fields.client_request_id) !== input.key ||
            readText(previous.fields.request_digest) !== digest) return corrupt();
          if (digest !== input.digest) throw conflict('Cannot create ticket');
          return { result: ticketView(previous, (await history(reserved, tx)).map(m => m.view)), writes: [] };
        }
        const now = new Date().toISOString();
        const fields: Fields = { id: text(id), user_id: int(user.id), user_name: text(user.name), user_email: text(user.email),
          user_role: text(user.role.toLowerCase()), topic: text(input.topic), status: text('OPEN'),
          unread_by_staff: bool(true), unread_by_admin: bool(true), unread_by_user: bool(false),
          created_at: time(now), updated_at: time(now), client_request_id: input.key === null ? nil : text(input.key),
          request_digest: text(input.digest) };
        const writes = [put(tickets, id, fields)], rows = [];
        if (input.text) {
          const m = await allocateMessage(tx), f = messageFields(m.id, id, user, true, { ...input, key: null }, now);
          writes.push(m.write, put(messages, m.id, f));
          rows.push(messageView(m.id, f));
        }
        if (key) writes.push(put(createKeys, key.id, { ...key.fields, ticket_id: text(id), digest: text(input.digest) }));
        return { result: ticketView(ticketRow(id, { name: db.name(tickets, id), fields }), rows), writes };
      });
    },
    message(id: string, input: Input) { return db.transact(async tx => {
      const user = await actor(tx), ticket = await access(user, id, tx);
      const key = await reservation(messageKeys, user.id, input.key, tx);
      if (key?.row) {
        const fields = key.row.fields, digest = readText(fields.digest), reserved = readText(fields.ticket_id);
        if (!validId(reserved)) return corrupt();
        if (reserved !== id || digest !== input.digest) throw conflict('Cannot save message');
        const messageId = number(fields.message_id), rows = await history(id, tx), previous = rows.find(m => m.id === messageId);
        if (!previous || previous.view.sender_id !== user.id || previous.view.client_request_id !== input.key ||
          readText(previous.fields.request_digest) !== digest) return corrupt();
        return { result: ticketView(ticket, rows.map(m => m.view)), writes: [] };
      }
      const status = statusOf(ticket.fields);
      if (status !== 'OPEN' && status !== 'IN_PROGRESS') throw new HttpError(409, 'TICKET_NOT_OPEN', 'Cannot save message');
      const rows = await history(id, tx);
      if (rows.length >= maxThread) throw budget();
      const m = await allocateMessage(tx), now = new Date().toISOString();
      if (m.id <= (rows.at(-1)?.id ?? 0)) return corrupt();
      const f = messageFields(m.id, id, user, ticket.owner === user.id, input, now);
      const fields = { ...ticket.fields, ...otherSide(ticket, user.id), updated_at: time(now) };
      const writes = [m.write, put(messages, m.id, f), put(tickets, id, fields, ticket.doc)];
      if (key) writes.push(put(messageKeys, key.id, { ...key.fields, ticket_id: text(id), message_id: int(m.id), digest: text(input.digest) }));
      return { result: ticketView({ ...ticket, fields }, [...rows.map(row => row.view), messageView(m.id, f)]), writes };
    }); },
    status(id: string, status: TicketStatus) { return db.transact(async tx => {
      const user = await actor(tx), ticket = await access(user, id, tx);
      if (!canRespond(user) && status !== 'RESOLVED' && status !== 'CLOSED') throw ticketForbidden();
      const rows = await history(id, tx);
      const fields = { ...ticket.fields, ...otherSide(ticket, user.id), status: text(status), updated_at: time(new Date().toISOString()) };
      return { result: ticketView({ ...ticket, fields }, rows.map(m => m.view)), writes: [put(tickets, id, fields, ticket.doc)] };
    }); },
    read(id: string) { return db.transact(async tx => {
      const user = await actor(tx), ticket = await access(user, id, tx);
      const field = ticket.owner === user.id ? 'unread_by_user' : 'unread_by_staff';
      return { result: undefined, writes: [put(tickets, id, { ...ticket.fields, [field]: bool(false) }, ticket.doc)] };
    }); },
  };
}
