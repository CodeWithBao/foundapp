import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parsePsqlOutput, writeCheckpoint } from './dry-run.mjs';
import { CHECKS } from './inventory.mjs';
import { firebaseUidForLegacyId, planFirebaseImport, simulateFirebaseImport } from './firebase-import.mjs';

const PROJECT = 'uni-test-offline';
// Syntax-only bcrypt fixtures; neither is sourced from an actual account.
const HASH = '$2b$12$' + 'A'.repeat(21) + '.' + 'X'.repeat(30) + 'u';
const HASH_2A = '$2a$10$' + 'B'.repeat(21) + 'O' + 'Y'.repeat(30) + 'G';
const LOCAL_EMAIL = 'private-local@example.test';
const GOOGLE_EMAIL = 'private-google@example.test';
const GOOGLE_SUB = '000123456789987654321';
const local = (overrides = {}) => ({ id: 101, email: LOCAL_EMAIL, auth_provider: 'LOCAL',
  password_hash: HASH, google_sub: null, status: 'ACTIVE', deleted_at: null, ...overrides });
const google = (overrides = {}) => ({ id: '102', email: GOOGLE_EMAIL, auth_provider: 'GOOGLE',
  password_hash: null, google_sub: GOOGLE_SUB, status: 'ACTIVE', deleted_at: null, ...overrides });
const existing = (uid, email = null, providerData = []) => ({ uid, email, providerData });
const linkedGoogle = (uid, email = null) => ({ providerId: 'google.com', uid, email });
const snapshot = (accounts = [], overrides = {}) => ({ projectId: PROJECT, tenantId: null, complete: true,
  totalAccounts: accounts.length, accounts, ...overrides });

function checkpoint(t, rows, auth, duplicates = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'firebase-import-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'verified-counts.json');
  const metrics = {
    ...duplicates,
    'tables.users': { rows },
    'auth.users': auth,
  };
  const stdout = CHECKS.map(({ key, columns }) => JSON.stringify([key, ...columns.map((field) =>
    String(metrics[key]?.[field] ?? 0))])).join('\n');
  writeCheckpoint(output, parsePsqlOutput(stdout));
  return output;
}

const inputs = (sourceCheckpointPath, legacyAccounts, targetInventory = snapshot()) => ({
  sourceCheckpointPath, legacyAccounts, projectId: PROJECT, targetInventory,
});
const checkRedaction = (output, extra = []) => {
  for (const value of [HASH, HASH_2A, LOCAL_EMAIL, GOOGLE_EMAIL, GOOGLE_SUB, PROJECT, 'legacy-101', ...extra]) {
    assert.equal(output.includes(value), false, 'public output must not contain account data');
  }
};
const nothingCreated = { created: 0, bcryptCredentialsPreserved: 0, googleProviderUidsPreserved: 0, disabled: 0 };

test('UID mapping is stable across canonical input types without rounding or altering the application ID', () => {
  for (const id of [101, '101', 101n]) assert.equal(firebaseUidForLegacyId(id), 'legacy-101');
  assert.equal(firebaseUidForLegacyId(Number.MAX_SAFE_INTEGER), 'legacy-9007199254740991');
  for (const id of ['9007199254740992', 9007199254740993n, 9007199254740992, '0101', '101\n', ' 101', '1e2', 0, -1, 1.5, {}, true, null]) {
    assert.throws(() => firebaseUidForLegacyId(id), /Invalid legacy account ID/);
  }
});

test('a verified clean inventory plans and simulates exact bcrypt and opaque Google UID preservation', (t) => {
  const source = [local({ email: ` ${LOCAL_EMAIL.toUpperCase()} ` }), google(),
    local({ id: 103, email: 'archived@example.test', password_hash: HASH_2A, deleted_at: '2020-01-01T00:00:00Z' }),
    google({ id: 104, email: 'restricted@example.test', google_sub: '0000', status: 'BANNED' }),
    local({ id: 105, email: 'inactive@example.test', status: 'INACTIVE' })].map(Object.freeze);
  Object.freeze(source);
  const verified = checkpoint(t, source.length, { local_bcrypt_candidate: 3, google_subject_candidate: 2, not_active: 2, archived: 1 });
  const target = snapshot([
    existing('anon-existing'),
    existing('existing-other-provider', 'different@example.test', [{ providerId: 'oidc.example', uid: GOOGLE_SUB, email: 'DIFFERENT@example.test' }]),
  ]);
  const input = inputs(verified, source, target);
  const plan = planFirebaseImport(input);
  assert.equal(plan.status, 'no_findings_in_checked_scope');
  assert.equal(plan.counts.sourceCheckpointMetricMismatches, 0);
  assert.deepEqual(plan.counts.candidates, { bcrypt: 3, google: 2, disabled: 3 });
  assert.equal(plan.counts.existingFirebaseAccounts, 2);
  const simulation = simulateFirebaseImport(input);
  assert.deepEqual(simulation, { ...plan, simulation: { created: 5, bcryptCredentialsPreserved: 3, googleProviderUidsPreserved: 2, disabled: 3 } });
  checkRedaction(JSON.stringify([plan, simulation, simulateFirebaseImport(input)]));
  assert.equal(target.accounts.length, 2, 'simulation does not mutate its target input');
  checkRedaction(JSON.stringify(simulation), ['archived@example.test', 'restricted@example.test', 'inactive@example.test']);
});

test('UID, normalized primary or provider email, and namespaced Google UID each independently block the entire simulation', (t) => {
  const verified = checkpoint(t, 2, { local_bcrypt_candidate: 1, google_subject_candidate: 1 });
  const source = [local(), google()];
  const cases = [
    [existing('legacy-101'), { uid: 1, email: 0, googleProviderUid: 0 }],
    [existing('other-uid', `  ${LOCAL_EMAIL.toUpperCase()}  `), { uid: 0, email: 1, googleProviderUid: 0 }],
    [existing('other-uid', null, [{ providerId: 'oidc.alias', uid: 'alias-private', email: LOCAL_EMAIL }]),
      { uid: 0, email: 1, googleProviderUid: 0 }],
    [existing('other-uid', 'unrelated@example.test', [linkedGoogle(GOOGLE_SUB)]), { uid: 0, email: 0, googleProviderUid: 1 }],
    [existing('legacy-102', GOOGLE_EMAIL, [linkedGoogle(GOOGLE_SUB, GOOGLE_EMAIL)]), { uid: 1, email: 1, googleProviderUid: 1 }],
  ];
  for (const [row, collisions] of cases) {
    const result = simulateFirebaseImport(inputs(verified, source, snapshot([row])));
    assert.equal(result.status, 'review_required');
    assert.deepEqual(result.counts.collisions.targetClashes, collisions);
    assert.equal(result.counts.collisions.rowsWithTargetClash, 1);
    assert.deepEqual(result.simulation, nothingCreated);
    checkRedaction(JSON.stringify(result), ['legacy-102', 'alias-private', 'other-uid']);
  }
});

test('duplicate legacy and target identity groups are counted, including existing accounts with no source match', (t) => {
  const pair = { groups: 1, affected_rows: 2, excess_rows: 1 };
  const source = [google({ id: 101, email: ` ${GOOGLE_EMAIL.toUpperCase()} ` }), google(),
    local({ email: GOOGLE_EMAIL }), google({ id: 103, email: GOOGLE_EMAIL, google_sub: 'other-sub' })];
  const normalized = { groups: 1, affected_rows: 4, excess_rows: 3 };
  const rawEmail = { groups: 1, affected_rows: 3, excess_rows: 2 };
  const overlap = { groups: 1, affected_rows: 4, groups_with_local_and_google_providers: 1, groups_with_distinct_google_subjects: 1 };
  const verified = checkpoint(t, 4, { google_subject_candidate: 3, local_bcrypt_candidate: 1 }, {
    'duplicates.users.primary_key': pair, 'duplicates.users.email': rawEmail, 'duplicates.users.normalized_email': normalized,
    'duplicates.users.google_sub': pair, 'auth.email_provider_overlap': overlap,
  });
  const sourceResult = simulateFirebaseImport(inputs(verified, source));
  assert.equal(sourceResult.status, 'review_required');
  assert.equal(sourceResult.counts.sourceCheckpointMetricMismatches, 0);
  assert.deepEqual(sourceResult.counts.collisions.sourceDuplicates, { primary_key: pair,
    email: rawEmail, normalized_email: normalized, google_sub: pair });
  assert.deepEqual(sourceResult.counts.collisions.sourceEmailProviderOverlap, overlap);
  assert.deepEqual(sourceResult.simulation, nothingCreated);
  const target = snapshot([
    existing('dup-target', 'target@example.test', [linkedGoogle('target-only')]),
    existing('dup-target', 'TARGET@example.test', [linkedGoogle('target-only')]),
  ]);
  const targetResult = simulateFirebaseImport(inputs(checkpoint(t, 1, { local_bcrypt_candidate: 1 }), [local()], target));
  assert.deepEqual(targetResult.counts.collisions.targetDuplicates, { uid: pair, email: pair, googleProviderUid: pair });
  assert.equal(targetResult.counts.collisions.rowsWithTargetClash, 0);
  assert.equal(targetResult.status, 'review_required');
  assert.deepEqual(targetResult.simulation, nothingCreated);
  checkRedaction(JSON.stringify([sourceResult, targetResult]), ['dup-target', 'target@example.test', 'target-only', 'other-sub']);
});

test('unsupported credentials, invalid identity metadata and malformed account projections are never imported', (t) => {
  const source = [
    local({ id: 201, email: '202@example.test', password_hash: HASH.slice(0, -1) + 'z' }),
    local({ id: 202, email: '203@example.test', password_hash: null }),
    local({ id: 203, email: '204@example.test', google_sub: 'wrong-provider-sub' }),
    google({ id: 204, email: '205@example.test', password_hash: HASH }),
    google({ id: 205, email: '206@example.test', google_sub: 'bad sub' }),
    local({ id: 206, email: '207@example.test', auth_provider: 'UNRECOGNIZED' }),
    local({ id: 0, email: '', status: null }),
    { ...local({ id: 207 }), deleted_at: '' },
  ];
  const verified = checkpoint(t, 8, { local_unsupported_password: 1, local_missing_password: 1, local_with_google_subject: 1,
    google_with_password: 1, google_missing_or_malformed_subject: 1, unknown_provider: 1, local_bcrypt_candidate: 2,
    not_active: 1, blank_email: 1 });
  const result = simulateFirebaseImport(inputs(verified, source, snapshot([{ uid: 'incomplete', email: null }])));
  assert.equal(result.status, 'review_required');
  assert.deepEqual(result.counts.invalidLegacy, { malformedRows: 1, invalidIds: 1, invalidEmails: 1, invalidGoogleUids: 1, invalidStatuses: 1 });
  assert.equal(result.counts.invalidExistingFirebaseRows, 1);
  for (const bucket of ['local_unsupported_password', 'local_missing_password', 'local_with_google_subject',
    'google_with_password', 'google_missing_or_malformed_subject', 'unknown_provider']) assert.equal(result.counts.sourceAuth[bucket], 1);
  assert.deepEqual(result.simulation, nothingCreated);
  checkRedaction(JSON.stringify(result), ['wrong-provider-sub', 'bad sub', 'incomplete']);
});

test('incomplete inventory, wrong project or tenant, and count disagreement are rejected without diagnostics', (t) => {
  const verified = checkpoint(t, 1, { local_bcrypt_candidate: 1 });
  const candidates = [snapshot([], { complete: false }), snapshot([], { totalAccounts: 1 }),
    snapshot([], { projectId: 'wrong-project' }), snapshot([], { tenantId: 'wrong-tenant' }), undefined];
  for (const targetInventory of candidates) {
    const input = { ...inputs(verified, [local()]), targetInventory };
    assert.throws(() => simulateFirebaseImport(input), (error) => {
      checkRedaction(String(error), ['wrong-project', 'wrong-tenant']);
      return /complete, project-matched, non-tenant/.test(error.message);
    });
  }
  const input = inputs(verified, [local()]);
  const inputWithGetter = Object.defineProperty(input, 'legacyAccounts', { get: () => { throw new Error(HASH); } });
  assert.throws(() => planFirebaseImport(inputWithGetter), (error) => {
    checkRedaction(String(error));
    return /explicit source checkpoint/.test(error.message);
  });
});

test('a verified checkpoint is required and aggregate mismatches block even when total row counts match', (t) => {
  const verified = checkpoint(t, 1, { local_bcrypt_candidate: 1 });
  const result = simulateFirebaseImport(inputs(verified, [google()]));
  assert.equal(result.status, 'review_required');
  assert.equal(result.counts.sourceCheckpointMetricMismatches, 2);
  assert.deepEqual(result.simulation, nothingCreated);
  const noRows = planFirebaseImport(inputs(verified, []));
  assert.equal(noRows.status, 'review_required');
  assert.equal(noRows.counts.sourceCheckpointMetricMismatches, 2);
  const file = path.join(path.dirname(verified), 'tampered.json');
  const tampered = JSON.parse(readFileSync(verified, 'utf8'));
  tampered.metrics['tables.users'].rows = '2';
  tampered.metrics['auth.users'].local_bcrypt_candidate = '2';
  writeFileSync(file, JSON.stringify(tampered));
  for (const path of [file, `${verified}-missing`]) {
    assert.throws(() => planFirebaseImport(inputs(path, [local()])), (error) => {
      checkRedaction(String(error), [path]);
      return /details suppressed/.test(error.message);
    });
  }
});
