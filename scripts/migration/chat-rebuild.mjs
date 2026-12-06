import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { MAPPING } from './transfer-map.mjs';
import { createProjectionManifest, projectionDigest } from './projection-manifest.mjs';

const help = `Offline synthetic chat reconciliation (no database, network, or writes)
Usage: node chat-rebuild.mjs --fixture <local-json-file>
       node chat-rebuild.mjs --help

Synthetic fixture JSON is an object with exactly these arrays: users, items,
chat_conversations, chat_messages, chat_reports. Rows use transfer-map column
names and JSON values: positive safe integer IDs, booleans, strings, null, and
UTC timestamps YYYY-MM-DDTHH:mm:ss.sssZ. Unknown columns are rejected. Users
contain only id; items contain id and user_id. Chat rows may contain any mapped
chat columns; omit nullable columns. Conversations and messages require
created_at and updated_at. Reports require created_at. The item owner must be a
participant; participant_a must be less than participant_b. Message order is
(created_at, id); references must precede the message. Replies stay in the
conversation; forwarding requires the sender to participate in the source.
Deletion cutoffs hide messages at or before the cutoff. Read timestamps denote
recipient reads. Recalled forwards must also be recalled and carry no content.
Image references must be absolute HTTP(S) URLs, at most 8192 UTF-8 bytes;
embedded data and other schemes are unsupported. No media is fetched.
Only aggregate counters or a generic rejection are printed. Use synthetic data
only; this tool does not inspect production sources or produce import artifacts.
`;
const names = ['users', 'items', 'chat_conversations', 'chat_messages', 'chat_reports'];
const maps = Object.fromEntries(MAPPING.map(m => [m.target, m]));
const fail = () => { throw new Error('Invalid or ambiguous synthetic fixture'); };
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const id = x => Number.isSafeInteger(x) && x > 0;
const timestamp = x => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x) && x.slice(0, 4) !== '0000' && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
const before = (a, b) => a.created_at < b.created_at || (a.created_at === b.created_at && a.id < b.id);
const present = x => x !== undefined && x !== null;

export function reconcile(fixture) {
  if (!object(fixture) || Object.keys(fixture).length !== names.length || names.some(n => !Array.isArray(fixture[n]))) fail();
  const indexes = {};
  for (const name of names) {
    const cols = name === 'users' ? maps.users.columns.filter(c => c.name === 'id') : name === 'items' ? maps.items.columns.filter(c => ['id', 'user_id'].includes(c.name)) : maps[name].columns;
    const allowed = new Map(cols.map(c => [c.name, c]));
    const index = indexes[name] = new Map();
    for (const row of fixture[name]) {
      if (!object(row) || Object.keys(row).some(k => !allowed.has(k))) fail();
      for (const col of cols) {
        const v = row[col.name];
        if (!present(v)) { if (col.required) fail(); continue; }
        if (col.type === 'id' ? !id(v) : col.type === 'bool' ? typeof v !== 'boolean' : col.type === 'utc' ? !timestamp(v) : typeof v !== 'string') fail();
      }
      if (!id(row.id) || index.has(row.id)) fail();
      index.set(row.id, row);
    }
  }
  const users = indexes.users, items = indexes.items, convs = indexes.chat_conversations, messages = indexes.chat_messages;
  for (const item of items.values()) if (!users.has(item.user_id)) fail();
  const pairs = new Set();
  for (const c of convs.values()) {
    const item = items.get(c.item_id);
    if (!item || !users.has(c.participant_a) || !users.has(c.participant_b) || c.participant_a >= c.participant_b || ![c.participant_a, c.participant_b].includes(item.user_id)) fail();
    const pair = `${c.item_id}/${c.participant_a}/${c.participant_b}`;
    if (pairs.has(pair)) fail();
    pairs.add(pair);
    if (!timestamp(c.created_at) || !timestamp(c.updated_at) || c.updated_at < c.created_at) fail();
    for (const t of [c.deleted_by_a_at, c.deleted_by_b_at, c.last_message_at]) if (present(t) && t < c.created_at) fail();
  }
  const clientIds = new Set();
  const totals = { users: users.size, items: items.size, conversations: convs.size, messages: messages.size, reports: indexes.chat_reports.size, replies: 0, forwards: 0, recalled: 0, images: 0, read: 0, unread_recipient_visible: 0, visible_participant_messages: 0, hidden_participant_messages: 0 };
  for (const m of messages.values()) {
    const c = convs.get(m.conversation_id);
    if (!c || ![c.participant_a, c.participant_b].includes(m.sender_id) || !timestamp(m.created_at) || !timestamp(m.updated_at) || m.created_at < c.created_at || m.updated_at < m.created_at) fail();
    for (const t of [m.read_at, m.recalled_at]) if (present(t) && t < m.created_at) fail();
    if (present(m.client_message_id)) {
      if (!m.client_message_id.trim() || m.client_message_id !== m.client_message_id.trim() || Buffer.byteLength(m.client_message_id) > 128) fail();
      const key = JSON.stringify([m.conversation_id, m.sender_id, m.client_message_id]);
      if (clientIds.has(key)) fail();
      clientIds.add(key);
    }
    if (present(m.image_url) && m.image_url !== '') {
      if (Buffer.byteLength(m.image_url) > 8192 || /[\s\u0000-\u001f]/u.test(m.image_url)) fail();
      let url; try { url = new URL(m.image_url); } catch { fail(); }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) fail();
      totals.images++;
    }
    if (present(m.recalled_at) && ((m.text ?? '') !== '' || (m.image_url ?? '') !== '')) fail();
    if (!present(m.recalled_at) && !(m.text ?? '').trim() && !(m.image_url ?? '')) fail();
    for (const [field, counter] of [['reply_to_id', 'replies'], ['forward_source_id', 'forwards']]) {
      if (!present(m[field])) continue;
      const source = messages.get(m[field]);
      if (!source || !before(source, m)) fail();
      const sourceConv = convs.get(source.conversation_id);
      if (!sourceConv || ![sourceConv.participant_a, sourceConv.participant_b].includes(m.sender_id)) fail();
      if (field === 'reply_to_id' && source.conversation_id !== m.conversation_id) fail();
      const cutoff = m.sender_id === sourceConv.participant_a ? sourceConv.deleted_by_a_at : sourceConv.deleted_by_b_at;
      if (present(cutoff) && cutoff <= m.created_at && source.created_at <= cutoff) fail();
      if (field === 'forward_source_id' && present(source.recalled_at)) {
        if (source.recalled_at <= m.created_at || !present(m.recalled_at) || m.recalled_at < source.recalled_at) fail();
      }
      totals[counter]++;
    }
    if (present(m.recalled_at)) totals.recalled++;
    if (present(m.read_at)) totals.read++;
    for (const participant of [c.participant_a, c.participant_b]) {
      const cutoff = participant === c.participant_a ? c.deleted_by_a_at : c.deleted_by_b_at;
      const visible = !present(cutoff) || m.created_at > cutoff;
      totals[visible ? 'visible_participant_messages' : 'hidden_participant_messages']++;
      if (visible && participant !== m.sender_id && !present(m.read_at)) totals.unread_recipient_visible++;
    }
  }
  for (const r of indexes.chat_reports.values()) {
    const c = convs.get(r.conversation_id);
    if (!c || ![c.participant_a, c.participant_b].includes(r.reporter_id) || !r.reason.trim() || !timestamp(r.created_at) || r.created_at < c.created_at) fail();
  }
  return totals;
}

// Produces a deterministic, offline source-to-import plan. The artifact contains
// no credentials and performs no network or database I/O; an executor must verify
// and advance its manifest after each create-only batch.
export function planChatImport(fixture, { sourceDigest, batchSize = 100 } = {}) {
  const counts = reconcile(fixture);
  if (typeof sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(sourceDigest) || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) fail();
  const ordered = name => [...fixture[name]].sort((a, b) => a.id - b.id);
  const rows = names.flatMap(collection => ordered(collection).map(row => ({ collection, id: String(row.id), source: row })));
  const contract = projectionDigest({ version: 1, collections: names, mapping: MAPPING });
  return { kind: 'unifind.chat-import-plan', version: 1, contract, sourceDigest,
    manifest: createProjectionManifest({ projection: 'chat-import-v1', contract, source: sourceDigest, batchSize,
      totals: { sourceRows: rows.length, writtenRows: rows.length } }), rows };
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') { process.stdout.write(help); return; }
  if (args.length !== 2 || args[0] !== '--fixture' || !args[1] || args[1].startsWith('-')) { process.stderr.write('Invalid arguments; use --help.\n'); process.exitCode = 1; return; }
  try {
    const fixture = JSON.parse(await readFile(args[1], 'utf8'));
    process.stdout.write(`${JSON.stringify({ ok: true, counts: reconcile(fixture) })}\n`);
  } catch {
    process.stderr.write('Fixture rejected or unreadable. No changes made.\n');
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
