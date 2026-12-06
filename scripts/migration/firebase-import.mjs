import { readCheckpoint } from './dry-run.mjs';
import { AUTH_BUCKETS } from './inventory.mjs';
import { advanceProjectionManifest, createProjectionManifest, projectionDigest, verifyProjectionManifest } from './projection-manifest.mjs';

const GOOGLE = 'google.com';
const BCRYPT = 'BCRYPT';
const BCRYPT_HASH = /^\$2[aby]\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{21}[.Oeu][./A-Za-z0-9]{30}[.CGKOSWaeimquy26]$/;
const PG_SUBJECT_CONTROLS = /[\p{White_Space}\p{Cc}]/u;
const IDENTITY_CONTROLS = /[\s\p{Cc}\p{Cf}]/u;
const WORKER_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEGACY_FIELDS = ['id', 'email', 'auth_provider', 'password_hash', 'google_sub', 'status', 'deleted_at'];
const KEYS = ['uid', 'email', 'googleProviderUid'];
const STATUSES = ['ACTIVE', 'BANNED', 'INACTIVE'];

class SafeError extends Error {}

function shape(value, required, optional = []) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const entries = Object.getOwnPropertyDescriptors(value);
  return required.every((key) => Object.hasOwn(entries, key)) && Reflect.ownKeys(entries).every((key) =>
    (required.includes(key) || optional.includes(key)) && Object.hasOwn(entries[key], 'value'));
}

const stringOrNull = (value) => value === null || typeof value === 'string';
const emailKey = (email) => email?.trim().toLowerCase() ?? null;
const identifier = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !IDENTITY_CONTROLS.test(value);

function legacyUid(id) {
  const decimal = (typeof id === 'number' || typeof id === 'bigint') ? String(id) : id;
  // D1 uses INTEGER, but Worker/domain identifiers have to round-trip through
  // JavaScript safe integers. Never truncate, round or coerce an arbitrary input.
  if (typeof decimal !== 'string' || !/^[1-9][0-9]{0,15}$/.test(decimal) || !Number.isSafeInteger(Number(decimal)) || String(Number(decimal)) !== decimal) return null;
  return `legacy-${decimal}`;
}

/** Use for users.firebase_uid; the original numeric users.id remains unchanged. */
export function firebaseUidForLegacyId(id) {
  const uid = legacyUid(id);
  if (!uid) throw new SafeError('Invalid legacy account ID; expected a canonical positive safe integer.');
  return uid;
}

function authBucket(row) {
  if (row.auth_provider === 'LOCAL') {
    if (row.google_sub) return 'local_with_google_subject';
    if (!row.password_hash) return 'local_missing_password';
    return row.password_hash.length === 60 && BCRYPT_HASH.test(row.password_hash)
      ? 'local_bcrypt_candidate' : 'local_unsupported_password';
  }
  if (row.auth_provider === 'GOOGLE') {
    if (row.password_hash) return 'google_with_password';
    return !row.google_sub || PG_SUBJECT_CONTROLS.test(row.google_sub)
      ? 'google_missing_or_malformed_subject' : 'google_subject_candidate';
  }
  return 'unknown_provider';
}

const zeroKeys = (keys) => Object.fromEntries(keys.map((key) => [key, 0]));
const indexes = (keys) => Object.fromEntries(keys.map((key) => [key, new Map()]));
function add(index, value) {
  if (value !== null) index.set(value, (index.get(value) ?? 0) + 1);
}
function collisions(index) {
  const summary = { groups: 0, affected_rows: 0, excess_rows: 0 };
  for (const count of index.values()) {
    if (count < 2) continue;
    summary.groups++;
    summary.affected_rows += count;
    summary.excess_rows += count - 1;
  }
  return summary;
}
const summarize = (maps) => Object.fromEntries(Object.entries(maps).map(([key, entries]) => [key, collisions(entries)]));

function scanSource(rows) {
  if (!Array.isArray(rows)) throw new SafeError('A complete private legacy account row set is required.');
  const maps = indexes(['primary_key', 'email', 'normalized_email', 'google_sub']);
  const findings = zeroKeys(['malformedRows', 'invalidIds', 'invalidEmails', 'invalidGoogleUids', 'invalidStatuses']);
  const auth = { ...zeroKeys(AUTH_BUCKETS), archived: 0, not_active: 0, blank_email: 0 };
  const candidates = [];
  const identities = [];
  const emailGroups = new Map();
  let disabled = 0;
  let nullIds = 0;
  for (const row of rows) {
    if (!shape(row, LEGACY_FIELDS) || !['email', 'auth_provider', 'password_hash', 'google_sub', 'status', 'deleted_at']
      .every((key) => stringOrNull(row[key])) || row.deleted_at === '') {
      findings.malformedRows++;
      continue;
    }
    const uid = legacyUid(row.id);
    const email = emailKey(row.email);
    const googleUid = row.google_sub || null;
    const bucket = authBucket(row);
    const isDisabled = row.deleted_at !== null || row.status !== 'ACTIVE';
    auth[bucket]++;
    auth.archived += Number(row.deleted_at !== null);
    auth.not_active += Number(row.status !== 'ACTIVE');
    auth.blank_email += Number(!email);
    nullIds += Number(row.id === null);
    identities.push({ uid, email, googleUid });
    if (email) {
      let group = emailGroups.get(email);
      if (!group) {
        group = { size: 0, local: false, google: false, subjects: new Set() };
        emailGroups.set(email, group);
      }
      group.size++;
      group.local ||= row.auth_provider === 'LOCAL';
      group.google ||= row.auth_provider === 'GOOGLE';
      if (googleUid !== null) group.subjects.add(googleUid);
    }
    add(maps.primary_key, uid);
    add(maps.email, row.email);
    add(maps.normalized_email, email || null);
    add(maps.google_sub, row.google_sub);
    if (!uid) findings.invalidIds++;
    const validEmail = identifier(email, 100) && WORKER_EMAIL.test(email);
    if (!validEmail) findings.invalidEmails++;
    const validGoogleUid = googleUid === null || identifier(googleUid, 255);
    if (!validGoogleUid) findings.invalidGoogleUids++;
    if (!STATUSES.includes(row.status)) findings.invalidStatuses++;
    if (uid && validEmail && validGoogleUid && STATUSES.includes(row.status) && bucket.endsWith('_candidate')) {
      candidates.push({ uid, email, googleUid, disabled: isDisabled, passwordHash: row.password_hash });
      disabled += Number(isDisabled);
    }
  }
  const overlaps = zeroKeys(['groups', 'affected_rows', 'groups_with_local_and_google_providers', 'groups_with_distinct_google_subjects']);
  for (const group of emailGroups.values()) {
    if (group.size < 2 || (!group.google && group.subjects.size === 0)) continue;
    overlaps.groups++;
    overlaps.affected_rows += group.size;
    overlaps.groups_with_local_and_google_providers += Number(group.local && group.google);
    overlaps.groups_with_distinct_google_subjects += Number(group.subjects.size > 1);
  }
  return { maps, auth, overlaps, nullIds, identities, findings, candidates, disabled };
}

function scanTarget(projectId, snapshot) {
  // Completeness/provenance are operator responsibilities; the offline check
  // rejects clearly partial, inconsistent or wrong-project/tenant snapshots.
  if (!shape(snapshot, ['projectId', 'tenantId', 'complete', 'totalAccounts', 'accounts']) ||
      !identifier(projectId, 30) || !/^[a-z][a-z0-9-]{4,29}$/.test(projectId) ||
      snapshot.projectId !== projectId || snapshot.tenantId !== null || snapshot.complete !== true ||
      !Array.isArray(snapshot.accounts) || snapshot.totalAccounts !== snapshot.accounts.length) {
    throw new SafeError('A complete, project-matched, non-tenant Firebase account inventory is required.');
  }
  const maps = indexes(KEYS);
  let malformedRows = 0;
  for (const row of snapshot.accounts) {
    if (!shape(row, ['uid', 'email', 'providerData']) || !identifier(row.uid, 128) ||
        !stringOrNull(row.email) || !Array.isArray(row.providerData)) {
      malformedRows++;
      continue;
    }
    const emails = new Set([emailKey(row.email)]);
    const googleUids = new Set();
    const providers = new Set();
    let valid = true;
    for (const provider of row.providerData) {
      if (!shape(provider, ['providerId', 'uid'], ['email']) ||
          !identifier(provider.providerId, 255) || !identifier(provider.uid, 1024) ||
          (Object.hasOwn(provider, 'email') && !stringOrNull(provider.email)) || providers.has(provider.providerId)) {
        valid = false;
        continue;
      }
      providers.add(provider.providerId);
      if (provider.providerId === GOOGLE) googleUids.add(provider.uid);
      emails.add(emailKey(provider.email ?? null));
    }
    if (!valid || [...emails].some((key) => key !== null && (!identifier(key, 1024) || !/^[^@]+@[^@]+$/.test(key)))) {
      malformedRows++;
    }
    add(maps.uid, row.uid);
    for (const email of emails) add(maps.email, email);
    for (const uid of googleUids) add(maps.googleProviderUid, uid);
  }
  return { maps, malformedRows, accounts: snapshot.accounts.length };
}

function checkpointDifferences(expected, observed) {
  let differences = 0;
  for (const [key, row] of Object.entries(observed)) {
    for (const [field, count] of Object.entries(row)) {
      if (expected[key][field] !== String(count)) differences++;
    }
  }
  return differences;
}

function prepare(input) {
  if (!shape(input, ['sourceCheckpointPath', 'legacyAccounts', 'projectId', 'targetInventory'])) {
    throw new SafeError('An explicit source checkpoint, legacy row set, project and target inventory are required.');
  }
  const expected = readCheckpoint(input.sourceCheckpointPath);
  const source = scanSource(input.legacyAccounts);
  const target = scanTarget(input.projectId, input.targetInventory);
  const sourceDuplicates = summarize(source.maps);
  const targetDuplicates = summarize(target.maps);
  const inventoryMismatches = checkpointDifferences(expected, {
    'tables.users': { rows: input.legacyAccounts.length, null_primary_key_rows: source.nullIds },
    'auth.users': source.auth,
    'auth.email_provider_overlap': source.overlaps,
    ...Object.fromEntries(Object.entries(sourceDuplicates).map(([key, counts]) => [`duplicates.users.${key}`, counts])),
  });
  const targetClashes = zeroKeys(KEYS);
  let rowsWithTargetClash = 0;
  // Check even non-candidate identities; never try to resolve ambiguity by
  // dropping a bad source row and importing one of its potential matches.
  for (const identity of source.identities) {
    const uid = target.maps.uid.has(identity.uid);
    const email = target.maps.email.has(identity.email);
    const google = target.maps.googleProviderUid.has(identity.googleUid);
    targetClashes.uid += Number(uid);
    targetClashes.email += Number(email);
    targetClashes.googleProviderUid += Number(google);
    rowsWithTargetClash += Number(uid || email || google);
  }
  const needsReview = inventoryMismatches || target.malformedRows || rowsWithTargetClash ||
    Object.values(source.findings).some(Boolean) || source.candidates.length !== input.legacyAccounts.length ||
    [...Object.values(sourceDuplicates), ...Object.values(targetDuplicates)].some(({ groups }) => groups > 0);
  const report = {
    mode: 'firebase_import_offline',
    status: needsReview ? 'review_required' : 'no_findings_in_checked_scope',
    counts: {
      legacyAccounts: input.legacyAccounts.length, existingFirebaseAccounts: target.accounts,
      invalidLegacy: source.findings, invalidExistingFirebaseRows: target.malformedRows,
      sourceAuth: source.auth, sourceCheckpointMetricMismatches: inventoryMismatches,
      candidates: { bcrypt: source.candidates.filter(({ googleUid }) => googleUid === null).length,
        google: source.candidates.filter(({ googleUid }) => googleUid !== null).length, disabled: source.disabled },
      collisions: { sourceDuplicates, sourceEmailProviderOverlap: source.overlaps, targetDuplicates, targetClashes, rowsWithTargetClash },
    },
  };
  return { report, candidates: source.candidates, target: target.maps };
}

// The official import endpoint can bypass uniqueness checks and overwrite a
// matching UID. Do not wire this module to it. The stub has no I/O or injection
// point; it simulates create-only checks and never returns records to callers.
function stubCreate(index, record, options) {
  const googleUid = record.providerData?.[0]?.uid ?? null;
  const email = emailKey(record.email);
  if (index.uid.has(record.uid) || index.email.has(email) || index.googleProviderUid.has(googleUid) ||
      (record.passwordHash && (options?.hash.algorithm !== BCRYPT || googleUid)) || (!record.passwordHash && (options || !googleUid))) {
    throw new SafeError('The in-memory Firebase import guard refused the record.');
  }
  add(index.uid, record.uid);
  add(index.email, email);
  add(index.googleProviderUid, googleUid);
  return record.passwordHash ? { ...record, passwordHash: Buffer.from(record.passwordHash) }
    : { ...record, providerData: record.providerData.map((provider) => ({ ...provider })) };
}

function guarded(work) {
  try { return work(); } catch (error) {
    if (error instanceof SafeError) throw error;
    throw new SafeError('Offline Firebase account inventory or simulation failed; details suppressed.');
  }
}

/**
 * Counts only. sourceCheckpointPath refers to the trusted aggregate output of
 * dry-run.mjs. legacyAccounts are private projections of the SAME local restore
 * snapshot, including archived rows (fields in LEGACY_FIELDS; use null for DB
 * NULL). targetInventory is a complete independent offline projection of that
 * project's Firebase accounts, including disabled/anonymous accounts and every
 * linked provider. Neither snapshot authenticity, freshness nor row equality
 * can be proven with aggregate checks. Do not use this as a cutover approval.
 */
export function planFirebaseImport(input) {
  return guarded(() => prepare(input).report);
}

/** Same inputs as the planner; aggregate round-trip checks in memory only. */
export function simulateFirebaseImport(input) {
  return guarded(() => {
    const { report, candidates, target } = prepare(input);
    const simulation = { created: 0, bcryptCredentialsPreserved: 0, googleProviderUidsPreserved: 0, disabled: 0 };
    if (report.status === 'review_required') return { ...report, simulation };
    for (const { uid, email, googleUid, disabled, passwordHash } of candidates) {
      // Preserve the original bcrypt modular-crypt string byte-for-byte, not
      // hex/base64-decoded or rehashed. Never claim email verification or roles.
      const record = { uid, email, disabled, emailVerified: false };
      if (googleUid === null) record.passwordHash = Buffer.from(passwordHash, 'ascii');
      else record.providerData = [{ providerId: GOOGLE, uid: googleUid }];
      let created;
      try {
        created = stubCreate(target, record, googleUid === null ? { hash: { algorithm: BCRYPT } } : undefined);
        const preserved = googleUid === null ? created.passwordHash.toString('ascii') === passwordHash
          : created.providerData.length === 1 && created.providerData[0].providerId === GOOGLE && created.providerData[0].uid === googleUid;
        if (!preserved || created.uid !== uid || created.email !== email || created.disabled !== disabled || created.emailVerified) {
          throw new SafeError('The in-memory Firebase credential round-trip failed.');
        }
        simulation.created++;
        simulation.disabled += Number(disabled);
        simulation[googleUid === null ? 'bcryptCredentialsPreserved' : 'googleProviderUidsPreserved']++;
      } finally {
        record.passwordHash?.fill(0);
        created?.passwordHash?.fill(0);
      }
    }
    return { ...report, simulation };
  });
}

export function createFirebaseImportAdapter(input, { adminClient, emptyPreviewProof, batchSize = 100 } = {}) {
  return guarded(() => {
    if (!adminClient || typeof adminClient.createUser !== 'function' || Object.keys(adminClient).some(key => key !== 'createUser') ||
        !shape(emptyPreviewProof, ['projectId', 'complete', 'totalAccounts', 'inventoryDigest']) || emptyPreviewProof.projectId !== input.projectId ||
        emptyPreviewProof.complete !== true || emptyPreviewProof.totalAccounts !== 0 ||
        emptyPreviewProof.inventoryDigest !== projectionDigest(input.targetInventory) || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
      throw new SafeError('Create-only adapter requires an explicitly injected createUser client and matching empty Preview proof.');
    }
    const prepared = prepare(input);
    if (prepared.report.status !== 'no_findings_in_checked_scope' || prepared.report.counts.existingFirebaseAccounts !== 0) {
      throw new SafeError('Create-only adapter requires a clean plan and empty Preview inventory.');
    }
    const contract = projectionDigest({ version: 1, mode: 'firebase-create-only', projectId: input.projectId });
    let manifest = createProjectionManifest({ projection: 'firebase-accounts-v1', contract,
      source: projectionDigest({ checkpoint: readCheckpoint(input.sourceCheckpointPath), count: prepared.candidates.length }), batchSize,
      totals: { sourceRows: prepared.candidates.length, writtenRows: prepared.candidates.length } });
    return {
      get manifest() { return manifest; },
      async resume(checkpoint = manifest) {
        verifyProjectionManifest(checkpoint);
        if (checkpoint.contract !== contract || checkpoint.digest !== manifest.digest || checkpoint.complete) return checkpoint;
        const start = checkpoint.checkpoint.sourceRows;
        const batch = prepared.candidates.slice(start, start + batchSize);
        for (const candidate of batch) {
          const record = { uid: candidate.uid, email: candidate.email, disabled: candidate.disabled, emailVerified: false };
          if (candidate.googleUid === null) record.passwordHash = Buffer.from(candidate.passwordHash, 'ascii');
          else record.providerData = [{ providerId: GOOGLE, uid: candidate.googleUid }];
          try { await adminClient.createUser(record); } finally { record.passwordHash?.fill(0); }
        }
        manifest = advanceProjectionManifest(checkpoint, { cursor: `account:${start + batch.length}`, sourceRows: batch.length, writtenRows: batch.length });
        return manifest;
      },
    };
  });
}
