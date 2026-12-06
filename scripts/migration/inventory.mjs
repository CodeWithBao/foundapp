// Source contract: backend/internal/database.AutoMigrate, models and explicit
// account FKs. These are PostgreSQL names, not renamed target tables.
export const TABLES = Object.freeze({
  service_identities: 'ServiceIdentity',
  users: 'User',
  password_reset_tokens: 'PasswordResetToken',
  categories: 'Category',
  locations: 'Location',
  items: 'Item',
  item_images: 'ItemImage',
  saved_items: 'SavedItem',
  uploaded_images: 'UploadedImage',
  claims: 'Claim',
  claim_evidences: 'ClaimEvidence',
  handover_records: 'HandoverRecord',
  notifications: 'Notification',
  audit_logs: 'AuditLog',
  matches: 'Match',
  reports: 'Report',
  support_tickets: 'SupportTicket',
  support_ticket_messages: 'SupportTicketMessage',
  chat_conversations: 'ChatConversation',
  chat_messages: 'ChatMessage',
  chat_reports: 'ChatReport',
});

export const D1_BUDGETS = Object.freeze({
  string_blob_or_row_bytes: 2_000_000,
  free_database_bytes: 500_000_000,
  paid_database_bytes: 10_000_000_000,
});

export const SCOPE = Object.freeze({
  source_schema: 'public',
  tables: TABLES,
  d1_user_fields_not_assessed: Object.freeze(['firebase_uid', 'auth_revoked_at']),
  d1_reference_budgets: D1_BUDGETS,
  limits: Object.freeze([
    'Exact aggregate row scans of the listed source tables, including soft-deleted rows, in one read-only snapshot. Relation sizes are physical observations.',
    'Checks listed keys, references and expected FK definitions/validation flags only; does not audit other schema, trigger enforcement, polymorphic IDs, business rules, or URL/media links.',
    'BLOB checks measure uploaded_images.data only; PostgreSQL physical storage and raw BLOB bytes are not D1 database or encoded row sizing.',
    'Normalized email and Google subject checks find source-side collision candidates only. Bcrypt classification is syntax only, not password verification or Firebase import validation.',
    'No Firebase, D1 or object storage reads/writes; no UID mapping, provider linking, session revocation mapping or cutover validation.',
  ]),
});

const ident = (value) => `"${value}"`;
const str = (value) => `'${value}'`;
const relation = (table) => `public.${ident(table)}`;
const only = (table) => `ONLY ${relation(table)}`;
const emailKey = `lower(regexp_replace(email, '^[[:space:]]+|[[:space:]]+$', '', 'g'))`;

// Every primary key plus declared secondary unique keys and normalized auth
// collisions. All grouped values stay inside the server.
const extraKeys = [
  ['users', 'email', ['email']],
  ['users', 'normalized_email', [emailKey], `${emailKey} <> ''`],
  ['users', 'google_sub', ['google_sub']],
  ['password_reset_tokens', 'token_hash', ['token_hash']],
  ['categories', 'slug', ['slug']],
  ['locations', 'code', ['code']],
  ['items', 'user_client_request', ['user_id', 'client_request_id']],
  ['saved_items', 'user_item', ['user_uid', 'item_id']],
  ['uploaded_images', 'user_client_request', ['user_id', 'client_request_id']],
  ['claims', 'claimant_client_request', ['claimant_id', 'client_request_id']],
  ['claims', 'winning_item', ['item_id'], "status IN ('APPROVED', 'READY_FOR_HANDOVER', 'COMPLETED')"],
  ['handover_records', 'claim', ['claim_id']],
  ['handover_records', 'item', ['item_id']],
  ['handover_records', 'staff_client_request', ['staff_id', 'client_request_id']],
  ['reports', 'post_reporter', ['post_id', 'reporter_id']],
  ['support_tickets', 'user_client_request', ['user_id', 'client_request_id']],
  ['support_ticket_messages', 'sender_client_request', ['sender_id', 'client_request_id']],
  ['chat_conversations', 'item_participants', ['item_id', 'participant_a', 'participant_b']],
  ['chat_messages', 'conversation_sender_client', ['conversation_id', 'sender_id', 'client_message_id']],
];

// [child, child column, parent, policy]. Required logical references are
// scanned even when an FK is missing or NOT VALID; optional NULLs are allowed.
// A string policy is the name of a restrictive account FK, 'logical' means no
// physical FK is expected, and the remaining entries are GORM associations.
const references = [
  ['users', 'deleted_by', 'users', 'fk_account_archive_actor', true],
  ['password_reset_tokens', 'user_id', 'users', 'fk_account_password_reset_tokens'],
  ['items', 'category_id', 'categories'],
  ['items', 'location_id', 'locations'],
  ['items', 'user_id', 'users'],
  ['item_images', 'item_id', 'items'],
  ['saved_items', 'user_uid', 'users'],
  ['saved_items', 'item_id', 'items'],
  ['uploaded_images', 'user_id', 'users', 'fk_account_uploaded_images'],
  ['claims', 'item_id', 'items'],
  ['claims', 'claimant_id', 'users'],
  ['claims', 'reviewed_by', 'users', undefined, true],
  ['claim_evidences', 'claim_id', 'claims'],
  ['handover_records', 'claim_id', 'claims'],
  ['handover_records', 'item_id', 'items'],
  ['handover_records', 'recipient_id', 'users'],
  ['handover_records', 'staff_id', 'users'],
  ['notifications', 'user_id', 'users'],
  ['audit_logs', 'user_id', 'users', 'fk_account_audit_logs'],
  ['matches', 'lost_item_id', 'items'],
  ['matches', 'found_item_id', 'items'],
  ['reports', 'post_id', 'items'],
  ['reports', 'reporter_id', 'users'],
  ['reports', 'handled_by', 'users', undefined, true],
  ['support_tickets', 'user_id', 'users', 'fk_account_support_tickets'],
  ['support_ticket_messages', 'ticket_id', 'support_tickets'],
  ['support_ticket_messages', 'sender_id', 'users', 'fk_account_support_ticket_messages', true],
  ['chat_conversations', 'item_id', 'items'],
  ['chat_conversations', 'participant_a', 'users'],
  ['chat_conversations', 'participant_b', 'users'],
  ['chat_messages', 'conversation_id', 'chat_conversations'],
  ['chat_messages', 'sender_id', 'users'],
  ['chat_messages', 'reply_to_id', 'chat_messages', 'logical', true],
  ['chat_messages', 'forward_source_id', 'chat_messages', 'logical', true],
  ['chat_reports', 'conversation_id', 'chat_conversations', 'logical'],
  ['chat_reports', 'reporter_id', 'users', 'fk_account_chat_reports'],
];

const sqlChecks = [];
const output = (key, columns, source, findingColumns = []) => {
  const expressions = Object.values(columns).map((sql) => `(${sql})::text`);
  sqlChecks.push({ key, columns: Object.keys(columns), findingColumns, sql:
    `SELECT json_build_array(${str(key)}, ${expressions.join(', ')})\n${source};` });
};
const count = (predicate) => `count(*) FILTER (WHERE ${predicate})`;

for (const table of Object.keys(TABLES)) {
  const key = table === 'service_identities' ? 'key' : 'id';
  output(`tables.${table}`, {
    rows: 'count(*)',
    postgres_relation_bytes: `pg_total_relation_size('${relation(table)}'::regclass)`,
    null_primary_key_rows: count(`${ident(key)} IS NULL`),
  }, `FROM ${only(table)}`, ['null_primary_key_rows']);
}

const keys = [
  ...Object.keys(TABLES).map((table) => [table, 'primary_key', [table === 'service_identities' ? 'key' : 'id']]),
  ...extraKeys,
];
for (const [table, label, fields, filter = 'TRUE'] of keys) {
  const group = fields.join(', ');
  const nonnull = fields.map((field) => `(${field}) IS NOT NULL`).join(' AND ');
  output(`duplicates.${table}.${label}`, {
    groups: 'count(*)', affected_rows: 'coalesce(sum(n), 0)', excess_rows: 'coalesce(sum(n - 1), 0)',
  }, `FROM (SELECT count(*) AS n FROM ${only(table)}
  WHERE (${filter}) AND ${nonnull} GROUP BY ${group} HAVING count(*) > 1) AS duplicate_groups`, ['groups']);
}

for (const [table, column, parent, policy, nullable = false] of references) {
  const reference = `src.${ident(column)}`;
  output(`orphans.${table}.${column}`, {
    missing_parent_rows: count(`${reference} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${only(parent)} AS dst WHERE dst.id = ${reference})`),
    null_rows: count(`${reference} IS NULL`),
  }, `FROM ${only(table)} AS src`, nullable ? ['missing_parent_rows'] : ['missing_parent_rows', 'null_rows']);
  if (policy === 'logical') continue;
  const policyPredicate = policy ? `\n  AND fk.conname = ${str(policy)} AND fk.confdeltype = 'r'`
    : table === 'saved_items' ? `\n  AND fk.confupdtype = 'c' AND fk.confdeltype = 'c'` : '';
  output(`foreign_keys.${table}.${column}`, {
    validated: count('fk.convalidated'), not_validated: count('NOT fk.convalidated'),
  }, `FROM pg_constraint AS fk
JOIN pg_attribute AS src ON src.attrelid = fk.conrelid AND fk.conkey = ARRAY[src.attnum] AND NOT src.attisdropped
JOIN pg_attribute AS dst ON dst.attrelid = fk.confrelid AND fk.confkey = ARRAY[dst.attnum] AND NOT dst.attisdropped
WHERE fk.contype = 'f' AND fk.conrelid = '${relation(table)}'::regclass AND fk.confrelid = '${relation(parent)}'::regclass
  AND src.attname = ${str(column)} AND dst.attname = 'id'${policyPredicate}`);
}

output('blobs.uploaded_images', {
  nonnull_payloads: 'count(payload_bytes)',
  null_payloads: count('payload_bytes IS NULL'),
  empty_payloads: count('payload_bytes = 0'),
  total_payload_bytes: 'coalesce(sum(payload_bytes::numeric), 0)',
  max_payload_bytes: 'coalesce(max(payload_bytes), 0)',
  missing_or_mismatched_declared_sizes: count('payload_bytes IS DISTINCT FROM size OR size IS NULL'),
  at_or_above_d1_value_row_budget: count(`payload_bytes >= ${D1_BUDGETS.string_blob_or_row_bytes}`),
}, `FROM (SELECT octet_length(data) AS payload_bytes, size FROM ${only('uploaded_images')}) AS blobs`,
['null_payloads', 'empty_payloads', 'missing_or_mismatched_declared_sizes', 'at_or_above_d1_value_row_budget']);

// No hash/subject/email leaves PostgreSQL. Do not link users based on email or
// treat these buckets as a Firebase import manifest. Archived/disabled counts
// are orthogonal to the mutually exclusive source credential categories.
export const AUTH_BUCKETS = Object.freeze([
  'local_bcrypt_candidate', 'local_missing_password', 'local_unsupported_password', 'local_with_google_subject',
  'google_subject_candidate', 'google_missing_or_malformed_subject', 'google_with_password', 'unknown_provider',
]);
output('auth.users', {
  ...Object.fromEntries(AUTH_BUCKETS.map((bucket) => [bucket, count(`bucket = ${str(bucket)}`)])),
  archived: count('deleted_at IS NOT NULL'),
  not_active: count("status IS DISTINCT FROM 'ACTIVE'"),
  blank_email: count(`${emailKey} IS NULL OR ${emailKey} = ''`),
}, `FROM (
  SELECT email, status, deleted_at, CASE
    WHEN auth_provider = 'LOCAL' THEN CASE
      WHEN coalesce(google_sub, '') <> '' THEN 'local_with_google_subject'
      WHEN coalesce(password_hash, '') = '' THEN 'local_missing_password'
      WHEN octet_length(password_hash) = 60
        AND password_hash COLLATE "C" ~ '^[$]2[aby][$](0[4-9]|[12][0-9]|3[01])[$][./A-Za-z0-9]{21}[.Oeu][./A-Za-z0-9]{30}[.CGKOSWaeimquy26]$'
        THEN 'local_bcrypt_candidate'
      ELSE 'local_unsupported_password' END
    WHEN auth_provider = 'GOOGLE' THEN CASE
      WHEN coalesce(password_hash, '') <> '' THEN 'google_with_password'
      WHEN google_sub IS NULL OR google_sub = '' OR google_sub ~ '[[:space:][:cntrl:]]' THEN 'google_missing_or_malformed_subject'
      ELSE 'google_subject_candidate' END
    ELSE 'unknown_provider' END AS bucket
  FROM ${only('users')}
) AS auth`, [...AUTH_BUCKETS.filter((bucket) => !bucket.endsWith('_candidate')), 'blank_email']);

output('auth.email_provider_overlap', {
  groups: 'count(*)', affected_rows: 'coalesce(sum(n), 0)',
  groups_with_local_and_google_providers: count('has_local AND has_google'),
  groups_with_distinct_google_subjects: count('google_subjects > 1'),
}, `FROM (
  SELECT count(*) AS n, count(DISTINCT nullif(google_sub, '')) AS google_subjects,
    bool_or(auth_provider = 'LOCAL') AS has_local, bool_or(auth_provider = 'GOOGLE') AS has_google
  FROM ${only('users')} WHERE ${emailKey} <> ''
  GROUP BY ${emailKey}
  HAVING count(*) > 1 AND bool_or(auth_provider = 'GOOGLE' OR coalesce(google_sub, '') <> '')
) AS collisions`, ['groups']);

export const CHECKS = Object.freeze(sqlChecks.map(({ key, columns, findingColumns }) =>
  Object.freeze({ key, columns: Object.freeze(columns), findingColumns: Object.freeze(findingColumns) })));

// psql stdin script (no interpolation of operator input). Ignore startup files
// when running it. Treat any schema preflight failure as no inventory, not zero.
export function inventorySQL(afterChecks = '') {
  return String.raw`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

WITH expected(name) AS (VALUES ${Object.keys(TABLES).map((table) => `(${str(table)})`).join(', ')})
SELECT (count(*) = 0) AS inventory_schema_ok
FROM expected
LEFT JOIN pg_namespace AS ns ON ns.nspname = 'public'
LEFT JOIN pg_class AS c ON c.relnamespace = ns.oid AND c.relname = expected.name
WHERE c.oid IS NULL OR c.relkind <> 'r' OR c.relispartition
  OR EXISTS (SELECT 1 FROM pg_inherits AS i WHERE i.inhparent = c.oid OR i.inhrelid = c.oid)
\gset
\if :inventory_schema_ok
LOCK TABLE ${Object.keys(TABLES).map(only).join(', ')} IN ACCESS SHARE MODE;
${sqlChecks.map(({ sql }) => sql).join('\n\n')}${afterChecks ? `\n\n${afterChecks}` : ''}
\else
SELECT json_build_array('schema_unavailable');
\endif
ROLLBACK;
`;
}

export const SQL = inventorySQL();
