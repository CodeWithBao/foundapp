import { createHash } from 'node:crypto';
import { CHECKS, SCOPE, SQL, TABLES, inventorySQL } from './inventory.mjs';

export const sha256 = (input) => createHash('sha256').update(input).digest('hex');
export const quote = (id) => `"${id}"`; // only constant identifiers from this module
export const CHUNK_BYTES = 1_048_576;
export const MAX_MEDIA_BYTES = 10 * CHUNK_BYTES;

// Ordered allowlists: unannotated fields are UTF-8 text; ! means REQUIRED.
// Other types: id = positive Worker-safe integer, int = signed safe integer,
// bool = 0/1, utc = UTC ISO-8601 to Worker millisecond precision (truncate),
// real = finite double, json = compact legacy evidence array of strings or null.
// The first field is the PK except media_chunks, whose key uses the first two.
const specs = {
  service_identities: 'key! value!',
  users: 'id:id! name! email! firebase_uid:unlinked google_sub role! status! phone student_id avatar avatar_url auth_provider auth_revoked_at:no_revocation! created_at:utc updated_at:utc deleted_at:utc deleted_by:id delete_reason last_login_at:utc last_active_at:utc tracking_started_at:utc',
  password_reset_tokens: 'id:id! user_id:id! session_version:int! created_at:utc expires_at:utc! consumed_at:utc',
  categories: 'id:id! name! slug! description icon is_active:bool',
  locations: 'id:id! name! code! description building map_key image_url photos is_active:bool',
  items: 'id:id! client_request_id title! type! category_id:id! location_id:id! date time description color brand distinct_features image_fingerprint current_storage_location custody_status status views:int user_id:id! is_locked:bool is_hidden:bool created_at:utc updated_at:utc deleted_at:utc',
  item_images: 'id:id! item_id:id! image_url! is_primary:bool sort_order:int',
  saved_items: 'id:id! user_uid:id! item_id:id! created_at:utc!',
  claims: 'id:id! client_request_id request_digest item_id:id! claimant_id:id! reason! secret_details status review_note reviewed_by:id created_at:utc updated_at:utc deleted_at:utc',
  claim_evidences: 'id:id! claim_id:id! image_url! description',
  handover_records: 'id:id! client_request_id request_digest claim_id:id! item_id:id! recipient_id:id! recipient_name! recipient_student_id staff_id:id! handover_date:utc handover_location notes created_at:utc evidence_image evidence_images:json',
  matches: 'id:id! lost_item_id:id! found_item_id:id! score:real! matched_at:utc',
  reports: 'id:id! post_id:id! reporter_id:id! reason! description status admin_note handled_by:id handled_at:utc created_at:utc updated_at:utc deleted_at:utc',
  notifications: 'id:id! user_id:id! title! message! type related_id:int is_read:bool created_at:utc updated_at:utc',
  audit_logs: 'id:id! user_id:id user_name action! entity! entity_id:int description ip_address created_at:utc',
  support_tickets: 'id! client_request_id request_digest user_id:id! user_name user_email user_role topic status! unread_by_staff:bool unread_by_admin:bool unread_by_user:bool created_at:utc updated_at:utc',
  support_ticket_messages: 'id:id! sender_id:id client_request_id request_digest ticket_id! sender sender_name text! time:utc',
  chat_conversations: 'id:id! item_id:id! participant_a:id! participant_b:id! blocked_by_a:bool blocked_by_b:bool archived_by_a:bool archived_by_b:bool deleted_by_a_at:utc deleted_by_b_at:utc pinned_by_a:bool pinned_by_b:bool manual_unread_by_a:bool manual_unread_by_b:bool last_message_at:utc created_at:utc updated_at:utc',
  chat_messages: 'id:id! conversation_id:id! sender_id:id! client_message_id reply_to_id:id forward_source_id:id recalled_at:utc text image_url read_at:utc created_at:utc updated_at:utc',
  chat_reports: 'id:id! conversation_id:id! reporter_id:id! reason! created_at:utc',
  uploaded_images: 'id! user_id:id! client_request_id request_digest content_type! file_name! size:int! sha256:media_hash! created_at:utc purpose:legacy_media!',
  media_chunks: 'media_id! chunk_index:int! data:blob!',
};

const derived = { unlinked: 'NULL', no_revocation: '0', media_hash: 'sha256(uploaded_images.data)', legacy_media: 'general (not promoted to avatar)', blob: 'sliced uploaded_images.data' };
export const MAPPING = Object.freeze(Object.entries(specs).map(([table, spec]) => Object.freeze({
  source: table === 'media_chunks' ? null : table,
  target: table,
  key: Object.freeze(table === 'media_chunks' ? ['media_id', 'chunk_index'] : [spec.split(/[:! ]/)[0]]),
  columns: Object.freeze(spec.split(' ').map((token) => {
    const required = token.endsWith('!');
    const [name, type = 'text'] = (required ? token.slice(0, -1) : token).split(':');
    return Object.freeze({ name, type, required, source: derived[type] ? null : name, ...(derived[type] ? { derive: derived[type] } : {}) });
  })),
})));
export const SOURCE_MAP = Object.freeze(MAPPING.filter(({ source }) => source));
if (Object.keys(TABLES).sort().join() !== SOURCE_MAP.map(({ source }) => source).sort().join()) {
  throw new Error('Source inventory and transfer mapping disagree. Review the mapping before use.');
}

export const POLICY = Object.freeze({
  source_only: Object.freeze({
    'users.password_hash': 'not projected; credentials stay in PostgreSQL',
    'users.session_version': 'not projected; legacy sessions cannot authenticate to Worker',
    'password_reset_tokens.token_hash': 'not projected; transfer preserves reset history only',
    'uploaded_images.data': 'original bytes hashed and stored as contiguous 1 MiB-or-smaller BLOBs in media_chunks',
  }),
  target_only: 'Only mapped tables are importable. Operational tables (0004+, SQLite/Wrangler metadata) are never populated by transfer.',
  identities: 'Preserve numeric IDs, email and legacy Google subject as stored. Leave firebase_uid NULL and auth_revoked_at 0. No provider linking or credential migration.',
  values: 'Preserve NULL, empty strings, IDs, soft-delete state and URL text. Convert PostgreSQL booleans to 0/1, timestamps to millisecond UTC ISO 8601, evidence arrays to compact JSON. Reject unsafe integers.',
  order: 'Tables in mapping order, numeric keys ascending and text keys in UTF-8 byte order; media chunks immediately follow each upload in ascending index.',
});

export const projected = ({ columns }) => columns.filter(({ source }) => source);
function projection({ name, type }) {
  const col = quote(name);
  if (type === 'utc') return `CASE WHEN ${col} IS NULL THEN NULL WHEN NOT isfinite(${col}) OR extract(year FROM ${col}) NOT BETWEEN 1 AND 9999 THEN 'unsupported timestamp' ELSE to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`;
  if (type === 'bool') return `CASE ${col} WHEN TRUE THEN 'true' WHEN FALSE THEN 'false' END`;
  return `${col}::text`;
}
export const SOURCE_QUERIES = Object.freeze(SOURCE_MAP.map((map) => {
  const cols = projected(map).map(projection);
  // Reject oversize media without materializing it in a psql output row. Encode
  // removes bytea output-mode dependence; PostgreSQL's base64 LF wrapping is removed.
  if (map.source === 'uploaded_images') {
    cols.push(`CASE WHEN octet_length(data) BETWEEN 1 AND ${MAX_MEDIA_BYTES} THEN replace(encode(data, 'base64'), chr(10), '') END`);
  }
  const key = quote(map.key[0]);
  const order = map.columns[0].type === 'text' ? `convert_to(${key}, 'UTF8')` : key;
  return `SELECT json_build_array('row', '${map.source}', json_build_array(${cols.join(', ')}))\nFROM ONLY public.${quote(map.source)} ORDER BY ${order};`;
}));

const projections = ["SET LOCAL TimeZone = 'UTC';", '\\set FETCH_COUNT 32',
  ...SOURCE_QUERIES.slice(0, -1), '\\set FETCH_COUNT 2', SOURCE_QUERIES.at(-1), '\\set FETCH_COUNT 0'].join('\n');
export const TRANSFER_SQL = `${inventorySQL(projections)}SELECT json_build_array('transfer_complete');\n`;
export const CONTRACT = sha256(JSON.stringify([MAPPING, POLICY, CHUNK_BYTES, MAX_MEDIA_BYTES, SQL, CHECKS, SCOPE, TRANSFER_SQL]));
