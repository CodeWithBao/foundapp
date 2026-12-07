import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { handleFirestoreTickets } from '../src/controllers/firestore-tickets.ts';
import { HttpError } from '../src/http.ts';
import { createFirestore } from '../src/repositories/firestore.ts';
import { accountIdentityKey, firestoreAccounts } from '../src/repositories/firestore-accounts.ts';

const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const enabled = /^127\.0\.0\.1:\d{1,5}$/.test(host);
const base = '/api/v1/tickets';
const tickets = 'support_tickets', messages = 'support_ticket_messages';
const str = stringValue => ({ stringValue });
const int = value => ({ integerValue: String(value) });
const time = timestampValue => ({ timestampValue });
const detail = id => `${base}/${encodeURIComponent(id)}`;
const flags = row => [row.unreadByStaff, row.unreadByAdmin, row.unreadByUser];
const error = (status, code) => e => e instanceof HttpError && e.status === status && e.code === code;

function route(db, identify, method, path, body, key) {
  const url = new URL(path, 'https://tickets.example.test');
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key !== undefined) headers['Idempotency-Key'] = key;
  return handleFirestoreTickets(new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    url.pathname, db, identify);
}
async function payload(pending, status = 200, message = 'Ticket retrieved') {
  const response = await pending;
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('vary'), 'Authorization');
  const json = await response.json();
  assert.equal(json.success, true);
  assert.equal(json.message, message);
  return json.data;
}
const created = pending => payload(pending, 201, 'Ticket created');

async function fixture() {
  const config = { projectId: `demo-tickets-${crypto.randomUUID().slice(0, 12)}`, emulator: `http://${host}` };
  let beforeBegin, failCommit = false;
  const raw = createFirestore(config);
  const db = createFirestore(config, async (url, options) => {
    if (beforeBegin && url.endsWith(':beginTransaction')) {
      const callback = beforeBegin;
      beforeBegin = undefined;
      await callback();
    }
    if (failCommit && url.endsWith(':commit') && JSON.parse(options.body).writes.length) {
      failCommit = false;
      return Response.json({ error: { status: 'INTERNAL', message: 'private diagnostic' } }, { status: 500 });
    }
    return fetch(url, options);
  });
  const change = (collection, id, patch) => raw.transact(async tx => {
    const previous = await raw.get(collection, String(id), tx);
    assert.ok(previous);
    return { result: null, writes: [{ update: { ...previous, fields: { ...previous.fields, ...patch } },
      currentDocument: { updateTime: previous.updateTime } }] };
  });
  const seed = (collection, rows) => raw.transact(async () => ({ result: null, writes: rows.map(([id, fields]) => ({
    update: { name: raw.name(collection, String(id)), fields }, currentDocument: { exists: false },
  })) }));
  const users = {};
  for (const [name, role] of [['Owner', 'USER'], ['Other', 'USER'], ['Staff', 'STAFF'], ['Admin', 'ADMIN']]) {
    const identity = { uid: `ticket-${name}`, email: `${name.toLowerCase()}@example.test`, emailVerified: true,
      authenticatedAt: 100, provider: 'password' };
    const { account } = await firestoreAccounts(raw).enroll(identity.uid, identity.email, () => ({ name, phone: '', studentId: '', provider: 'LOCAL' }));
    if (role !== 'USER') await change('users', account.id, { role: str(role) });
    users[name] = account.id;
    users[`${name}Identity`] = identity;
  }
  const call = (method, path = base, user = 'Owner', body, key) => route(db,
    async () => users[`${user}Identity`], method, path, body, key);
  return { call, raw, users, change, seed, beforeTransaction: fn => { beforeBegin = fn; }, failCommit: () => { failCommit = true; } };
}

test('unmatched Ticket routes do not authenticate; matching routes require identity', async () => {
  const unexpected = () => assert.fail('unmatched route authenticated');
  for (const [method, path] of [['PATCH', base], ['GET', `${base}/x/messages`], ['PUT', `${base}/x/unknown`], ['GET', `${base}-extra`]]) {
    assert.equal(await route(null, unexpected, method, path), undefined);
  }
  const denied = async () => { throw new HttpError(401, 'INVALID_SESSION', 'Unauthorized'); };
  await assert.rejects(route(null, denied, 'GET', base), error(401, 'INVALID_SESSION'));
});

test('Ticket Firestore contract: snapshots, filtering, roles, status, and unread state', { skip: !enabled }, async () => {
  const { call, raw, users, change } = await fixture();
  const owner = await created(call('POST', base, 'Owner', {
    topic: '  Need help  ', initialMessage: ' First\nline ', userId: users.Staff, status: 'CLOSED',
  }));
  const path = detail(owner.id);
  assert.match(owner.id, /^TK-[0-9a-f-]{36}$/);
  assert.deepEqual([owner.userId, owner.userName, owner.userEmail, owner.userRole, owner.topic, owner.status],
    [users.Owner, 'Owner', 'owner@example.test', 'user', 'Need help', 'OPEN']);
  assert.deepEqual(owner.messages, [{ id: 1, sender: 'user', senderName: 'Owner', sender_id: users.Owner, text: 'First\nline', time: owner.createdAt }]);
  assert.deepEqual(flags(owner), [true, true, false]);
  assert.equal(owner.updatedAt, owner.createdAt);
  assert.deepEqual(await payload(call('GET', path)), owner);
  assert.deepEqual((await created(call('POST', base, 'Other', { topic: 'Private', initialMessage: ' ' }))).messages, []);
  const admin = await created(call('POST', base, 'Admin', { topic: 'Admin owns a case' }));
  const ownStaff = await created(call('POST', base, 'Staff', { topic: 'Staff as owner' }));
  await change(tickets, owner.id, { updated_at: time('2099-01-01T00:00:00.100Z') });
  await change(tickets, admin.id, { updated_at: time('2099-01-01T00:00:00Z') });
  await change('users', users.Owner, { name: str('Changed name') });
  assert.equal((await payload(call('GET', path))).userName, 'Owner');
  assert.deepEqual((await payload(call('GET', `${base}?status=all`, 'Staff'), 200, 'Tickets retrieved')).slice(0, 2).map(x => x.id), [owner.id, admin.id]);
  assert.deepEqual((await payload(call('GET', `${base}?status=OPEN`, 'Admin'), 200, 'Tickets retrieved')).map(x => x.id), [admin.id]);
  assert.deepEqual(await payload(call('GET', `${base}?status=unknown`, 'Staff'), 200, 'Tickets retrieved'), []);
  await assert.rejects(call('GET', path, 'Admin'), error(403, 'FORBIDDEN'));
  await assert.rejects(call('POST', `${path}/messages`, 'Other', { text: '' }), error(403, 'FORBIDDEN'));
  await assert.rejects(call('GET', `${base}/missing`), error(404, 'NOT_FOUND'));
  await assert.rejects(call('GET', `${base}/%2F`), error(404, 'NOT_FOUND'));
  await assert.rejects(call('GET', `${base}/%ZZ`), error(404, 'NOT_FOUND'));
  const ack = await call('PUT', `${path}/read`, 'Staff');
  assert.deepEqual(await ack.json(), { success: true, message: 'Ticket read' });
  const read = await payload(call('GET', path));
  assert.equal(read.updatedAt, '2099-01-01T00:00:00.100Z');
  assert.deepEqual(flags(read), [false, true, false]);
  await assert.rejects(call('PUT', `${path}/status`, 'Owner', { status: 'IN_PROGRESS' }), error(403, 'FORBIDDEN'));
  await assert.rejects(call('PUT', `${path}/status`, 'Staff', { status: 'nope' }), error(400, 'INVALID_REQUEST'));
  const inProgress = await payload(call('PUT', `${path}/status`, 'Staff', { status: 'IN_PROGRESS' }));
  assert.deepEqual(flags(inProgress), [false, true, true]);
  const staffReply = await payload(call('POST', `${path}/messages`, 'Staff', { text: 'Staff response' }));
  const ownerReply = await payload(call('POST', `${path}/messages`, 'Owner', { text: 'Owner response' }));
  assert.deepEqual(ownerReply.messages.slice(1).map(m => [m.id, m.sender, m.senderName]),
    [[staffReply.messages[1].id, 'staff', 'Staff'], [3, 'user', 'Changed name']]);
  assert.deepEqual(flags(ownerReply), [true, true, true]);
  await call('PUT', `${path}/read`, 'Owner');
  const resolved = await payload(call('PUT', `${path}/status`, 'Owner', { status: 'RESOLVED' }));
  assert.deepEqual(flags(resolved), [true, true, false]);
  await assert.rejects(call('POST', `${path}/messages`, 'Staff', { text: 'Too late' }), error(409, 'TICKET_NOT_OPEN'));
  assert.equal((await payload(call('PUT', `${path}/status`, 'Staff', { status: 'OPEN' }))).status, 'OPEN');
  const selfReply = await payload(call('POST', `${detail(ownStaff.id)}/messages`, 'Staff', { text: 'Self reply' }));
  assert.equal(selfReply.messages[0].sender, 'user');
  assert.deepEqual(flags(selfReply), [true, true, false]);
  assert.equal((await raw.listPage('notifications', 10)).documents.length, 0);
});

test('Ticket Firestore contract: byte limits, atomic idempotency, revocation, and rollback', { skip: !enabled }, async () => {
  const { call, raw, users, change, beforeTransaction, failCommit } = await fixture();
  for (const body of [{ topic: '\u0085' }, { topic: 'é'.repeat(101) }, { topic: 'ok', initialMessage: 'é'.repeat(2501) }]) {
    await assert.rejects(call('POST', base, 'Owner', body), error(400, 'INVALID_REQUEST'));
  }
  await assert.rejects(call('POST', base, 'Owner', { topic: 'ok', extra: 'x'.repeat(33000) }), error(413, 'REQUEST_TOO_LARGE'));
  await assert.rejects(call('POST', base, 'Owner', { topic: 'ok', client_request_id: 'body' }, 'header'), error(400, 'INVALID_IDEMPOTENCY_KEY'));
  const body = { topic: ' Help ', initialMessage: ' <first>&\u2028line ', client_request_id: 'create.1' };
  const make = () => created(call('POST', base, 'Owner', body, 'create.1'));
  const [first, duplicate] = await Promise.all([make(), make()]);
  assert.deepEqual(first, duplicate);
  assert.equal(first.messages.length, 1);
  assert.equal(first.request_digest, undefined);
  const digest = createHash('sha256').update(String.raw`["Help","\u003cfirst\u003e\u0026\u2028line"]`).digest('hex');
  assert.deepEqual((await raw.get(tickets, first.id)).fields.request_digest, str(digest));
  const createKey = await accountIdentityKey(JSON.stringify([users.Owner, 'create.1']));
  assert.deepEqual((await raw.get('support_ticket_create_keys', createKey)).fields.ticket_id, str(first.id));
  await assert.rejects(call('POST', base, 'Owner', { ...body, topic: 'changed' }), error(409, 'IDEMPOTENCY_CONFLICT'));
  assert.notEqual((await created(call('POST', base, 'Other', body))).id, first.id);
  const second = await created(call('POST', base, 'Owner', { topic: 'Second' }));
  const path = detail(first.id);
  const reply = (text, destination = path, user = 'Owner') => call('POST', `${destination}/messages`, user, { text }, 'reply:1');
  const [sent, replay] = await Promise.all([payload(reply('Reply')), payload(reply(' Reply '))]);
  assert.deepEqual(sent, replay);
  assert.equal(sent.messages.at(-1).client_request_id, 'reply:1');
  await assert.rejects(reply('changed'), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(reply('Reply', detail(second.id)), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(reply('Reply', path, 'Other'), error(403, 'FORBIDDEN'));
  await call('PUT', `${path}/status`, 'Owner', { status: 'CLOSED' });
  await call('PUT', `${path}/read`, 'Staff');
  const closed = await payload(call('GET', path));
  assert.deepEqual(await payload(reply('Reply')), closed);
  assert.deepEqual(await make(), closed);

  beforeTransaction(() => change('users', users.Staff, { role: str('ADMIN') }));
  await assert.rejects(call('PUT', `${path}/status`, 'Staff', { status: 'OPEN' }), error(403, 'FORBIDDEN'));
  beforeTransaction(() => change('users', users.Owner, { auth_revoked_at: int(100) }));
  await assert.rejects(reply('Reply'), error(401, 'INVALID_SESSION'));
  await change('users', users.Owner, { auth_revoked_at: int(0) });
  const reservationId = await accountIdentityKey(JSON.stringify([users.Owner, 'no-commit']));
  failCommit();
  await assert.rejects(call('POST', base, 'Owner', { topic: 'Rollback', initialMessage: 'Never saved' }, 'no-commit'),
    e => error(500, 'TICKET_OPERATION_FAILED')(e) && e.message === 'Cannot create ticket');
  assert.equal(await raw.get('support_ticket_create_keys', reservationId), null);
  assert.equal((await raw.listPage(tickets, 10)).documents.length, 3);
  assert.equal((await raw.listPage(messages, 10)).documents.length, 3);
  assert.deepEqual((await raw.get('counters', messages)).fields.last_id, int(3));
});

test('Ticket Firestore queries fail closed at the list and thread limits', { skip: !enabled }, async () => {
  const { call, raw, seed } = await fixture();
  const first = await created(call('POST', base, 'Owner', { topic: 'Long thread' }));
  const path = detail(first.id);
  const rows = Array.from({ length: 50 }, (_, n) => [n + 1, {
    id: int(n + 1), ticket_id: str(first.id), sender: str('user'), text: str('value'),
  }]);
  await seed(messages, rows);
  assert.deepEqual((await payload(call('GET', path))).messages.map(m => m.id), rows.map(([id]) => id));
  await assert.rejects(call('POST', `${path}/messages`, 'Owner', { text: 'No room' }), error(503, 'FIRESTORE_TICKET_READ_LIMIT'));
  assert.equal(await raw.get('counters', messages), null);
  const second = await created(call('POST', base, 'Owner', { topic: 'Another long thread' }));
  const third = await created(call('POST', base, 'Owner', { topic: 'Short thread' }));
  await seed(messages, rows.map(([id, fields]) => [id + 51, { ...fields, id: int(id + 51), ticket_id: str(second.id) }]));
  const inbox = await payload(call('GET', base), 200, 'Tickets retrieved');
  assert.equal(inbox.reduce((total, ticket) => total + ticket.messages.length, 0), 100);
  await seed(messages, [[102, { id: int(102), ticket_id: str(third.id), text: str('overflow') }]]);
  await assert.rejects(call('GET', base), error(503, 'FIRESTORE_TICKET_READ_LIMIT'));
  assert.equal((await payload(call('GET', detail(third.id)))).messages.length, 1);
  await seed(messages, [[51, { id: int(51), ticket_id: str(first.id), text: str('overflow') }]]);
  await assert.rejects(call('GET', path), error(503, 'FIRESTORE_TICKET_READ_LIMIT'));
  await assert.rejects(call('GET', base), error(503, 'FIRESTORE_TICKET_READ_LIMIT'));
  await seed(tickets, Array.from({ length: 26 }, (_, n) => [`TK-other-${n}`, { id: str(`TK-other-${n}`), user_id: int(2), status: str('OPEN') }]));
  await assert.rejects(call('GET', `${base}?status=OPEN`, 'Other'), error(503, 'FIRESTORE_TICKET_READ_LIMIT'));
  await assert.rejects(call('GET', base, 'Staff'), error(503, 'FIRESTORE_TICKET_READ_LIMIT'));
});
