import { HttpError } from '../http.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import type { Identity } from '../security/firebase.ts';
import { accountIdentityKey, firestoreAccounts } from './firestore-accounts.ts';
import { notificationCreateWrite } from './firestore-account-data.ts';
import { bool, boolean, checked, corrupt, documentId, int, isNull, nil, number, optionalText, readText, text, time,
  type Fields, type Firestore } from './firestore-claim-views.ts';
import type { FirestoreDocument, FirestoreWrite } from './firestore.ts';

// This schema is not compatible with a raw legacy import. Import must rebuild the pair
// and request reservations, seed every counter, and convert forwards to verified references.
const conversations = 'chat_conversations', messages = 'chat_messages';
const legacyMaxHistory = 100, maxPendingUnread = 100, maxInbox = 5;
export const defaultChatPageSize = 30, maxChatPageSize = 50;
const maxForwardDepth = 4, maxExternalReferenceReads = 12;
// Keep bounded message queries below the Firestore REST 2 MiB response cap.
export const maxChatImageBytes = 8_192;
const bytes = (value: string) => new TextEncoder().encode(value).length;
export function safeChatImage(value: string) {
  if (/^data:/i.test(value)) return /^data:image\/(?:jpeg|png|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/]+={0,2}$/i.test(value);
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try { return ['http:', 'https:'].includes(new URL(value, 'https://local.invalid/').protocol); } catch { return false; }
}
const missing = () => new HttpError(404, 'NOT_FOUND', 'Không tìm thấy dữ liệu cuộc trò chuyện.');
const forbidden = () => new HttpError(403, 'CHAT_FORBIDDEN', 'Bạn không có quyền truy cập cuộc trò chuyện này.');
const invalid = () => new HttpError(400, 'INVALID_CHAT', 'Cuộc trò chuyện không hợp lệ.');
const budget = () => new HttpError(503, 'FIRESTORE_CHAT_READ_LIMIT', 'Cuộc trò chuyện vượt quá giới hạn đọc hỗ trợ.');
const conflict = () => new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key was already used with a different payload');
type SendInput = { key: string | null; text: string; image: string; reply: number | null };
type ForwardInput = { key: string | null; sourceId: number; messageId: number };
const stamp = (v: Fields[string]) => {
  if (v && 'timestampValue' in v && typeof v.timestampValue === 'string') return v.timestampValue;
  return readText(v);
};
const nullableId = (v: Fields[string]) => isNull(v) ? null : number(v);
const nullableTime = (v: Fields[string]) => isNull(v) ? null : stamp(v);
const own = (side: 'a' | 'b', field: string) => `${field}_by_${side}`;
const integer = (value: number) => ({ integerValue: String(value) });
const cursor = (chatId: number, seq: number) => `v1.${chatId}.${seq}`;
export function chatBefore(value: string, chatId: number) {
  const match = /^v1\.([1-9]\d{0,15})\.([1-9]\d{0,15})$/.exec(value);
  const seq = Number(match?.[2]);
  if (!match || match[1] !== String(chatId) || !Number.isSafeInteger(seq)) throw invalid();
  return seq;
}

export function firestoreChats(db: Firestore, identity: Identity) {
  const accounts = firestoreAccounts(db);
  async function load(collection: string, id: string | number, tx: string) {
    const doc = await db.get(collection, String(id), tx);
    return doc ? { doc, fields: checked(db, collection, id, doc) } : null;
  }
  function put(collection: string, id: string | number, fields: Fields, doc?: FirestoreDocument): FirestoreWrite {
    if (doc && !doc.updateTime) return corrupt();
    return { update: { name: db.name(collection, String(id)), fields },
      currentDocument: doc ? { updateTime: doc.updateTime! } : { exists: false } };
  }
  async function allocate(collection: string, tx: string) {
    const previous = await load('counters', collection, tx);
    // A missing counter in a nonempty collection is an unsafe import, never reuse IDs.
    if (!previous && (await db.runQuery(collection, [], 1, { transaction: tx,
      orderBy: [{ field: '__name__', direction: 'ASCENDING' }] })).length) return corrupt();
    const id = (previous ? number(previous.fields.last_id, 0) : 0) + 1;
    if (!Number.isSafeInteger(id) || await load(collection, id, tx)) return corrupt();
    return { id, write: put('counters', collection, { ...previous?.fields, last_id: int(id) }, previous?.doc) };
  }
  async function actor(tx: string) { return requireFirestoreAccount(accounts, identity, tx); }
  type Row = NonNullable<Awaited<ReturnType<typeof load>>>;
  function chatRow(row: Row, id: number) {
    const a = number(row.fields.participant_a), b = number(row.fields.participant_b);
    if (a >= b) return corrupt();
    return { ...row, id, a, b };
  }
  function authorize(c: ReturnType<typeof chatRow>, userId: number) {
    if (userId !== c.a && userId !== c.b) throw forbidden();
    return { ...c, side: (userId === c.a ? 'a' : 'b') as 'a' | 'b' };
  }
  async function conversation(id: number, userId: number, tx: string) {
    const row = await load(conversations, id, tx);
    if (!row) throw missing();
    return authorize(chatRow(row, id), userId);
  }
  type Conversation = Awaited<ReturnType<typeof conversation>>;
  function cutoff(c: Conversation) { return number(c.fields[own(c.side, 'deleted_seq')], 0); }
  function messageRow(c: ReturnType<typeof chatRow>, id: number, row: Row) {
    const { fields } = row, sender = number(fields.sender_id), seq = number(fields.seq);
    if (number(fields.conversation_id) !== c.id || (sender !== c.a && sender !== c.b) || seq > number(c.fields.last_seq, 0)) return corrupt();
    return { ...row, id, sender, seq };
  }
  type Message = ReturnType<typeof messageRow>;
  function visibleEnd(c: Conversation) {
    const end = number(c.fields.last_seq, 0);
    if (cutoff(c) > end) return corrupt();
    return end;
  }
  async function history(c: Conversation, tx: string, limit: number, before?: number) {
    const deleted = cutoff(c), end = visibleEnd(c);
    if (end <= deleted || (before !== undefined && before <= deleted + 1)) return [];
    const docs = await db.runQuery(messages, [
      { field: 'conversation_id', equal: integer(c.id) },
      { field: 'seq', op: 'GREATER_THAN', value: integer(deleted) },
      ...(before === undefined ? [] : [{ field: 'seq', op: 'LESS_THAN' as const, value: integer(before) }]),
    ], limit, { transaction: tx, orderBy: [{ field: 'seq', direction: 'DESCENDING' }] });
    // seq is allocated without gaps in the same transaction as message creation.
    // Reject corrupt imports instead of allowing a repeat/loop or silently hiding a gap.
    const high = before === undefined ? end : Math.min(end, before - 1);
    if (docs.length !== Math.min(limit, high - deleted)) return corrupt();
    return docs.map((doc, offset) => {
      const id = documentId(db, messages, doc), fields = checked(db, messages, id, doc);
      const row = messageRow(c, id, { doc, fields });
      if (row.seq !== high - offset) return corrupt();
      return row;
    });
  }
  const readByRecipient = (m: Message) => !isNull(m.fields.read_at);
  async function pendingUnread(c: Conversation, tx: string, count: number, through?: number) {
    const end = visibleEnd(c), other = c.side === 'a' ? c.b : c.a, deleted = cutoff(c);
    if (!count || (through !== undefined && through <= deleted)) return [];
    if (count > maxPendingUnread) throw budget();
    const partial = through !== undefined && through < end;
    const docs = await db.runQuery(messages, [
      { field: 'conversation_id', equal: integer(c.id) }, { field: 'sender_id', equal: integer(other) },
      { field: 'read_at', isNull: true }, { field: 'seq', op: 'GREATER_THAN', value: integer(deleted) },
      ...(partial ? [{ field: 'seq', op: 'LESS_THAN_OR_EQUAL' as const, value: integer(through) }] : []),
    ], count + 1, { transaction: tx, orderBy: [{ field: 'seq', direction: 'DESCENDING' }] });
    if (docs.length > count || (!partial && docs.length !== count)) return corrupt();
    let previous = partial ? through + 1 : Infinity;
    return docs.map(doc => {
      const id = documentId(db, messages, doc), fields = checked(db, messages, id, doc);
      const row = messageRow(c, id, { doc, fields });
      if (row.seq <= deleted || row.seq >= previous || row.sender !== other || readByRecipient(row)) return corrupt();
      previous = row.seq;
      return row;
    });
  }
  async function counts(c: Conversation, tx: string) {
    const end = number(c.fields.last_seq, 0);
    const sides = ['a', 'b'] as const;
    if (sides.every(side => c.fields[own(side, 'unread_count')] !== undefined)) {
      const out = { a: number(c.fields.unread_count_by_a, 0), b: number(c.fields.unread_count_by_b, 0) };
      if (sides.some(side => out[side] > end - number(c.fields[own(side, 'deleted_seq')], 0))) return corrupt();
      return out;
    }
    // Old Firestore writers enforced 100 total messages; only those rows can
    // be upgraded without seeded counters, and this fallback is still bounded.
    if (sides.some(side => c.fields[own(side, 'unread_count')] !== undefined) || end > legacyMaxHistory) return corrupt();
    const rows = await history({ ...c, fields: { ...c.fields, [own(c.side, 'deleted_seq')]: integer(0) } }, tx, legacyMaxHistory);
    const out = { a: 0, b: 0 };
    for (const row of rows) {
      const side = row.sender === c.a ? 'b' : 'a';
      if (row.seq > number(c.fields[own(side, 'deleted_seq')], 0) && !readByRecipient(row)) out[side]++;
    }
    return out;
  }
  function countFields(counts: { a: number; b: number }): Fields {
    return { unread_count_by_a: int(counts.a), unread_count_by_b: int(counts.b) };
  }
  function forwardReference(f: Fields) {
    // Pre-forward Firestore messages may omit both fields. A partial link fails closed.
    const id = f.forward_source_id === undefined ? null : nullableId(f.forward_source_id);
    const chatId = f.forward_source_conversation_id === undefined ? null : nullableId(f.forward_source_conversation_id);
    if (id === null && chatId === null) return null;
    if (id === null || chatId === null) return corrupt();
    return { id, chatId };
  }
  function resolver(tx: string) {
    const refs = new Map<string, Promise<Row | null>>(), users = new Map<number, ReturnType<typeof load>>();
    let externalReads = 0;
    function reference(collection: string, id: number) {
      const key = `${collection}/${id}`;
      let pending = refs.get(key);
      if (!pending) {
        if (++externalReads > maxExternalReferenceReads) throw budget();
        pending = load(collection, id, tx);
        refs.set(key, pending);
      }
      return pending;
    }
    return {
      remember(c: Conversation, rows: Message[] = []) {
        refs.set(`${conversations}/${c.id}`, Promise.resolve(c));
        for (const row of rows) refs.set(`${messages}/${row.id}`, Promise.resolve(row));
      },
      sender(id: number) {
        let pending = users.get(id);
        if (!pending) { pending = load('users', id, tx); users.set(id, pending); }
        return pending;
      },
      async content(message: Message, strict = false) {
        let current = message;
        for (let depth = 0; ; depth++) {
          const recalled = nullableTime(current.fields.recalled_at);
          if (recalled !== null) {
            if (!recalled || !Number.isFinite(Date.parse(recalled))) return corrupt();
            return { text: '', image: '', recalled, depth };
          }
          const ref = forwardReference(current.fields);
          if (!ref) {
            const text = readText(current.fields.text), image = readText(current.fields.image_url);
            const safeImage = !image || safeChatImage(image);
            if ((strict || depth) && ((!text && !image) || text.includes('\0') || [...text].length > 2000 || bytes(image) > maxChatImageBytes || !safeImage)) return corrupt();
            return { text, image: safeImage ? image : '', recalled, depth };
          }
          // IDs are globally monotonic, so a valid link always points backwards, never to a cycle.
          if (depth >= maxForwardDepth || ref.id >= current.id) return corrupt();
          const [parentChat, parentMessage] = await Promise.all([reference(conversations, ref.chatId), reference(messages, ref.id)]);
          if (!parentChat || !parentMessage) return corrupt();
          const source = chatRow(parentChat, ref.chatId);
          // A recipient need not belong to the original thread; every sharing edge's sender must.
          if (current.sender !== source.a && current.sender !== source.b) return corrupt();
          current = messageRow(source, ref.id, parentMessage);
        }
      },
    };
  }
  type Resolver = ReturnType<typeof resolver>;
  async function messageView(m: Message, resolve: Resolver) {
    const f = m.fields, forwarded = forwardReference(f) !== null;
    const [user, content] = await Promise.all([resolve.sender(m.sender), resolve.content(m)]);
    return { id: m.id, conversation_id: number(f.conversation_id), sender_id: m.sender, seq: m.seq,
      client_message_id: isNull(f.client_message_id) ? null : readText(f.client_message_id),
      reply_to_id: nullableId(f.reply_to_id), forwarded, recalled_at: content.recalled,
      sender_name: user && isNull(user.fields.deleted_at) ? optionalText(user.fields.name) : '',
      sender_avatar: user && isNull(user.fields.deleted_at) ? optionalText(user.fields.avatar_url) || optionalText(user.fields.avatar) : '',
      text: content.text, image: content.image,
      read: readByRecipient(m), created_at: stamp(f.created_at) };
  }
  async function view(c: Conversation, rows: Message[], tx: string, pageSize?: number, resolve = resolver(tx), before?: number) {
    resolve.remember(c, rows);
    const unread = await counts(c, tx);
    const item = await load('items', number(c.fields.item_id), tx);
    const itemFields = item && isNull(item.fields.deleted_at) ? item.fields : null;
    const locationId = itemFields && itemFields.location_id && !isNull(itemFields.location_id) ? number(itemFields.location_id) : null;
    const location = locationId === null ? null : await load('locations', locationId, tx);
    let itemImage = '';
    if (itemFields?.images && !isNull(itemFields.images)) {
      const value = itemFields.images;
      if (!('arrayValue' in value) || !value.arrayValue || !Array.isArray(value.arrayValue.values ?? [])) return corrupt();
      const images = value.arrayValue.values ?? [];
      if (images.length > 8) return corrupt();
      const mapped = images.map(image => {
        if (!('mapValue' in image) || !image.mapValue?.fields) return corrupt();
        const f = image.mapValue.fields;
        if (number(f.item_id) !== number(c.fields.item_id)) return corrupt();
        return { id: number(f.id), url: readText(f.image_url) };
      }).sort((a, b) => a.id - b.id);
      itemImage = mapped[0]?.url ?? '';
    }
    const otherId = c.side === 'a' ? c.b : c.a;
    const recipient = await load('users', otherId, tx);
    const u = recipient && isNull(recipient.fields.deleted_at) ? recipient.fields : null;
    const projected: Awaited<ReturnType<typeof messageView>>[] = [];
    if (pageSize !== undefined) {
      // Resolve newest to oldest. A valid page with many unrelated forwards may
      // exhaust the reference budget; shorten it without skipping that message.
      for (const m of rows.slice(0, pageSize)) {
        try { projected.push(await messageView(m, resolve)); }
        catch (error) {
          if (!projected.length || !(error instanceof HttpError) || error.code !== 'FIRESTORE_CHAT_READ_LIMIT') throw error;
          break;
        }
      }
    }
    const last = rows[0], preview = before !== undefined ? null
      : projected[0] ?? (last ? await messageView(last, resolve) : null);
    const nextBefore = projected.length && projected.length < rows.length ? cursor(c.id, projected.at(-1)!.seq) : null;
    return { id: c.id, item_id: number(c.fields.item_id), item_title: itemFields ? optionalText(itemFields.title) : '',
      item_image: itemImage, item_type: itemFields ? optionalText(itemFields.type) : '', item_status: itemFields ? optionalText(itemFields.status) : '',
      item_location: location ? optionalText(location.fields.name) : '', recipient: { id: u ? otherId : 0, name: u ? optionalText(u.name) : '',
        avatar: u ? optionalText(u.avatar_url) || optionalText(u.avatar) : '', role: u ? optionalText(u.role) : '' },
      blocked: boolean(c.fields.blocked_by_a) || boolean(c.fields.blocked_by_b), blocked_by_me: boolean(c.fields[own(c.side, 'blocked')]),
      archived: boolean(c.fields[own(c.side, 'archived')]), pinned: boolean(c.fields[own(c.side, 'pinned')]),
      manual_unread: boolean(c.fields[own(c.side, 'manual_unread')]), unread_count: unread[c.side],
      last_message_at: stamp(c.fields.last_message_at), created_at: stamp(c.fields.created_at), updated_at: stamp(c.fields.updated_at),
      ...(preview ? { last_message: preview } : {}),
      ...(pageSize !== undefined ? { next_before: nextBefore, deleted_through_seq: cutoff(c) } : {}),
      ...(projected.length ? { messages: projected.reverse() } : {}) };
  }
  async function publish(c: Conversation, user: Awaited<ReturnType<typeof actor>>, tx: string,
    input: SendInput | (ForwardInput & { source: Conversation })) {
    const { id } = c, key = input.key, forwarding = 'source' in input;
    const resolve = resolver(tx);
    resolve.remember(c);
    if (forwarding) resolve.remember(input.source);
    const keyId = key === null ? null : await accountIdentityKey(JSON.stringify([id, user.id, key]));
    const digest = key === null ? null : await accountIdentityKey(JSON.stringify(forwarding
      ? ['forward', input.sourceId, input.messageId] : [input.text, input.image, input.reply]));
    const reservation = keyId ? await load('chat_message_keys', keyId, tx) : null;
    if (reservation) {
      if (number(reservation.fields.conversation_id) !== id || number(reservation.fields.sender_id) !== user.id || readText(reservation.fields.key) !== key) return corrupt();
      const messageId = number(reservation.fields.message_id), existing = await load(messages, messageId, tx);
      if (!existing || number(existing.fields.sender_id) !== user.id || readText(existing.fields.client_message_id) !== key) return corrupt();
      const row = messageRow(c, messageId, existing);
      if (row.seq <= cutoff(c)) throw missing();
      if (readText(reservation.fields.digest) !== digest) throw conflict();
      const ref = forwardReference(row.fields);
      if (forwarding ? ref?.id !== input.messageId || ref?.chatId !== input.sourceId : ref !== null) return corrupt();
      return { result: await messageView(row, resolve), writes: [] };
    }
    if (boolean(c.fields.blocked_by_a) || boolean(c.fields.blocked_by_b)) throw new HttpError(409, 'CHAT_BLOCKED', 'Cuộc trò chuyện đang bị chặn.');
    const item = await load('items', number(c.fields.item_id), tx);
    if (!item || !isNull(item.fields.deleted_at) || ['RETURNED', 'CLOSED'].includes(readText(item.fields.status)))
      throw new HttpError(409, 'CHAT_READ_ONLY', 'Cuộc trò chuyện chỉ có thể xem.');
    const unread = await counts(c, tx), recipientSide = c.side === 'a' ? 'b' : 'a';
    // A read updates only pending visible messages and must fit in one commit.
    if (unread[recipientSide] >= maxPendingUnread) throw budget();
    unread[recipientSide]++;
    const reference = forwarding ? input.messageId : input.reply, referenceChat = forwarding ? input.source : c;
    if (reference !== null) {
      const row = await load(messages, reference, tx);
      if (!row || number(row.fields.conversation_id) !== referenceChat.id) throw invalid();
      const original = messageRow(referenceChat, reference, row);
      if (original.seq <= cutoff(referenceChat)) throw invalid();
      resolve.remember(referenceChat, [original]);
      const originalContent = await resolve.content(original, forwarding);
      if (originalContent.recalled !== null || (forwarding && originalContent.depth >= maxForwardDepth)) throw invalid();
    }
    const rate = await load('chat_rate_limits', user.id, tx), nowMs = Date.now(), window = Math.floor(nowMs / 60000);
    const previousWindow = rate ? number(rate.fields.window, 0) : window;
    const count = rate && previousWindow === window ? number(rate.fields.count, 0) : 0;
    if (count >= 60) throw new HttpError(429, 'RATE_LIMITED', 'Bạn gửi yêu cầu quá nhanh. Vui lòng thử lại sau.');
    const allocation = await allocate(messages, tx), seq = number(c.fields.last_seq, 0) + 1;
    if (!Number.isSafeInteger(seq) || (forwarding && input.messageId >= allocation.id)) return corrupt();
    const now = new Date(nowMs).toISOString();
    const fields: Fields = { id: int(allocation.id), conversation_id: int(id), sender_id: int(user.id), seq: int(seq),
      client_message_id: key === null ? nil : text(key), reply_to_id: !forwarding && input.reply !== null ? int(input.reply) : nil,
      forward_source_id: forwarding ? int(input.messageId) : nil, forward_source_conversation_id: forwarding ? int(input.sourceId) : nil,
      text: text(forwarding ? '' : input.text), image_url: text(forwarding ? '' : input.image),
      recalled_at: nil, read_at: nil, created_at: time(now), updated_at: time(now) };
    const writes: FirestoreWrite[] = [allocation.write, put(messages, allocation.id, fields),
      put(conversations, id, { ...c.fields, ...countFields(unread), last_seq: int(seq), last_message_at: time(now), updated_at: time(now) }, c.doc),
      put('chat_rate_limits', user.id, { window: int(window), count: int(count + 1) }, rate?.doc),
      notificationCreateWrite(db, `chat_${allocation.id}`, { userId: user.id === c.a ? c.b : c.a,
        title: `Tin nhắn mới từ ${user.name}`.slice(0, 256), message: 'Bạn có tin nhắn mới', type: 'chat_message', relatedId: number(c.fields.item_id), createdAt: now })];
    if (keyId && key !== null && digest !== null) writes.push(put('chat_message_keys', keyId, { conversation_id: int(id), sender_id: int(user.id), key: text(key),
      message_id: int(allocation.id), digest: text(digest) }));
    return { result: await messageView({ id: allocation.id, doc: { name: db.name(messages, String(allocation.id)), fields }, fields, sender: user.id, seq }, resolve), writes };
  }
  return {
    detail(id: number, limit: number, before?: number) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx);
      return { result: await view(c, await history(c, tx, limit + 1, before), tx, limit, undefined, before), writes: [] };
    }); },
    inbox() { return db.transact(async tx => {
      const user = await actor(tx), resolve = resolver(tx);
      const groups = await Promise.all(['participant_a', 'participant_b'].map(field => db.runQuery(conversations,
        [{ field, equal: int(user.id) as { integerValue: string } }], maxInbox + 1, { transaction: tx })));
      if (groups[0].length + groups[1].length > maxInbox) throw budget();
      const entries = [];
      for (const doc of groups.flat()) {
        const id = documentId(db, conversations, doc);
        const c = authorize(chatRow({ doc, fields: checked(db, conversations, id, doc) }, id), user.id), rows = await history(c, tx, 1);
        resolve.remember(c, rows);
        if (rows.length) entries.push({ c, rows });
      }
      const result = [];
      for (const { c, rows } of entries) result.push(await view(c, rows, tx, undefined, resolve));
      result.sort((a, b) => b.last_message_at.localeCompare(a.last_message_at) || b.id - a.id);
      return { result, writes: [] };
    }); },
    create(itemId: number, recipientId: number) { return db.transact(async tx => {
      const user = await actor(tx);
      if (user.id === recipientId) throw invalid();
      const a = Math.min(user.id, recipientId), b = Math.max(user.id, recipientId);
      const item = await load('items', itemId, tx), recipient = await load('users', recipientId, tx);
      if (!item || !isNull(item.fields.deleted_at) || !recipient || !isNull(recipient.fields.deleted_at)) throw missing();
      const owner = number(item.fields.user_id);
      if (owner !== a && owner !== b) throw forbidden();
      const pairId = `${itemId}_${a}_${b}`, pair = await load('chat_pairs', pairId, tx);
      if (pair) {
        if (number(pair.fields.item_id) !== itemId || number(pair.fields.participant_a) !== a || number(pair.fields.participant_b) !== b) return corrupt();
        const c = await conversation(number(pair.fields.conversation_id), user.id, tx);
        if (number(c.fields.item_id) !== itemId || c.a !== a || c.b !== b) return corrupt();
        return { result: await view(c, await history(c, tx, defaultChatPageSize + 1), tx, defaultChatPageSize), writes: [] };
      }
      const slots: FirestoreWrite[] = [];
      for (const participant of [a, b]) {
        const slot = await load('chat_inbox_slots', participant, tx);
        const count = slot ? number(slot.fields.count, 0) : 0;
        if (count >= maxInbox) throw budget();
        slots.push(put('chat_inbox_slots', participant, { count: int(count + 1) }, slot?.doc));
      }
      if (boolean(item.fields.is_hidden) && owner !== user.id) throw forbidden();
      const allocation = await allocate(conversations, tx), now = new Date().toISOString();
      const fields: Fields = { id: int(allocation.id), item_id: int(itemId), participant_a: int(a), participant_b: int(b),
        last_seq: int(0), deleted_seq_by_a: int(0), deleted_seq_by_b: int(0),
        ...countFields({ a: 0, b: 0 }), blocked_by_a: bool(false), blocked_by_b: bool(false),
        archived_by_a: bool(false), archived_by_b: bool(false), pinned_by_a: bool(false), pinned_by_b: bool(false),
        manual_unread_by_a: bool(false), manual_unread_by_b: bool(false), created_at: time(now), updated_at: time(now), last_message_at: time(now) };
      const doc = { name: db.name(conversations, String(allocation.id)), fields };
      const c = { doc, fields, id: allocation.id, a, b, side: (user.id === a ? 'a' : 'b') as 'a' | 'b' };
      return { result: await view(c, [], tx, defaultChatPageSize), writes: [allocation.write, ...slots, put(conversations, allocation.id, fields),
        put('chat_pairs', pairId, { item_id: int(itemId), participant_a: int(a), participant_b: int(b), conversation_id: int(allocation.id) })] };
    }); },
    send(id: number, input: SendInput) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx);
      return publish(c, user, tx, input);
    }); },
    forward(id: number, input: ForwardInput) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx);
      const source = input.sourceId === id ? c : await conversation(input.sourceId, user.id, tx);
      return publish(c, user, tx, { ...input, source });
    }); },
    flag(id: number, flag: 'blocked' | 'archived' | 'pinned' | 'manual_unread', value: boolean) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx), now = new Date().toISOString();
      return { result: null, writes: [put(conversations, id, { ...c.fields, [own(c.side, flag)]: bool(value), updated_at: time(now) }, c.doc)] };
    }); },
    read(id: number, through?: number) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx), unread = await counts(c, tx);
      const rows = await pendingUnread(c, tx, unread[c.side], through), now = new Date().toISOString();
      const writes = rows.map(m => put(messages, m.id, { ...m.fields, read_at: time(now), updated_at: time(now) }, m.doc));
      unread[c.side] -= rows.length;
      if (rows.length || boolean(c.fields[own(c.side, 'manual_unread')])) writes.push(put(conversations, id,
        { ...c.fields, ...countFields(unread), [own(c.side, 'manual_unread')]: bool(false), updated_at: time(now) }, c.doc));
      return { result: { unread_count: unread[c.side] }, writes };
    }); },
    delete(id: number) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx), unread = await counts(c, tx), now = new Date().toISOString();
      unread[c.side] = 0;
      return { result: null, writes: [put(conversations, id, { ...c.fields, ...countFields(unread), [own(c.side, 'deleted_seq')]: integer(visibleEnd(c)),
        [own(c.side, 'archived')]: bool(false), [own(c.side, 'manual_unread')]: bool(false), updated_at: time(now) }, c.doc)] };
    }); },
    recall(id: number, messageId: number) { return db.transact(async tx => {
      const user = await actor(tx), c = await conversation(id, user.id, tx), m = await load(messages, messageId, tx);
      if (!m) throw missing();
      if (number(m.fields.conversation_id) !== id || number(m.fields.sender_id) !== user.id) throw forbidden();
      messageRow(c, messageId, m);
      // Descendants never store the payload. Reads check each ancestor under the same snapshot.
      if (!isNull(m.fields.recalled_at)) return { result: null, writes: [] };
      const now = new Date().toISOString();
      return { result: null, writes: [put(messages, messageId, { ...m.fields, text: text(''), image_url: text(''), recalled_at: time(now), updated_at: time(now) }, m.doc)] };
    }); },
    report(id: number, reason: string) { return db.transact(async tx => {
      const user = await actor(tx); await conversation(id, user.id, tx);
      const allocation = await allocate('chat_reports', tx), now = new Date().toISOString();
      const fields = { id: int(allocation.id), conversation_id: int(id), reporter_id: int(user.id), reason: text(reason), created_at: time(now) };
      return { result: { id: allocation.id, conversation_id: id, reporter_id: user.id, reason, created_at: now },
        writes: [allocation.write, put('chat_reports', allocation.id, fields)] };
    }); },
  };
}
