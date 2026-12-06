import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync,
  readSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AUTH_BUCKETS, CHECKS, D1_BUDGETS, SCOPE, SQL } from './inventory.mjs';

const MAX_BYTES = 128 * 1024;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const contract = sha256(JSON.stringify([SQL, CHECKS, SCOPE]));

// Display only deliberately authored messages. In particular, psql stderr can
// echo offending source values, and exceptions may include filenames or input.
export class SafeError extends Error {}
export const PSQL_ARGS = Object.freeze([
  '-X', '--no-password', '--quiet', '--no-align', '--tuples-only', '--set=ON_ERROR_STOP=1', '--file=-',
]);

export function localConfig(env) {
  const host = env.MIGRATION_PG_HOST;
  const port = env.MIGRATION_PG_PORT;
  const database = env.MIGRATION_PG_DATABASE;
  const user = env.MIGRATION_PG_USER;
  const password = env.MIGRATION_PG_PASSWORD;
  const plainName = (name) => typeof name === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/.test(name);
  if (!['127.0.0.1', '::1'].includes(host) || typeof port !== 'string' || !/^[1-9][0-9]{0,4}$/.test(port)
      || Number(port) > 65535 || !plainName(database) || !plainName(user)
      || (password !== undefined && (typeof password !== 'string' || password.includes('\0')))) {
    throw new SafeError('Set explicit MIGRATION_PG_HOST (127.0.0.1 or ::1), MIGRATION_PG_PORT, MIGRATION_PG_DATABASE and MIGRATION_PG_USER for an isolated local restore.');
  }
  return {
    ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(password === undefined ? {} : { PGPASSWORD: password }),
    PGHOST: host, PGHOSTADDR: host, PGPORT: port, PGDATABASE: database, PGUSER: user,
    PGCONNECT_TIMEOUT: '5', PGAPPNAME: 'unifind_migration_inventory', PGCLIENTENCODING: 'UTF8',
    PGPASSFILE: process.platform === 'win32' ? 'NUL' : '/dev/null',
    PGSSLMODE: 'disable', PGGSSENCMODE: 'disable',
    PGOPTIONS: '-c default_transaction_read_only=on',
  };
}

const localAbsolute = (file) => typeof file === 'string' && (process.platform === 'win32'
  ? /^[A-Za-z]:[\\/]/.test(file) : file.startsWith('/') && !file.startsWith('//'));

export function approvedPsql(name) {
  const basenamePattern = process.platform === 'win32' ? /^psql\.exe$/i : /^psql$/;
  try {
    if (!localAbsolute(name) || !basenamePattern.test(path.basename(name))) throw new Error();
    const file = realpathSync(name);
    if (!localAbsolute(file) || !basenamePattern.test(path.basename(file)) || !lstatSync(file).isFile()) throw new Error();
    return file;
  } catch {
    throw new SafeError('Pass --psql with the absolute path to an approved, installed local psql executable.');
  }
}

const expectedKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const countText = (value) => typeof value === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(value);

function validateMetrics(metrics) {
  const invalid = () => new SafeError('Invalid aggregate inventory metrics; no results accepted.');
  if (!expectedKeys(metrics, CHECKS.map(({ key }) => key))) throw invalid();
  const ordered = Object.fromEntries(CHECKS.map(({ key, columns }) => {
    const row = metrics[key];
    if (!expectedKeys(row, columns) || !columns.every((column) => countText(row[column]))) throw invalid();
    return [key, Object.fromEntries(columns.map((column) => [column, row[column]]))];
  }));
  const auth = AUTH_BUCKETS.reduce((sum, bucket) => sum + BigInt(ordered['auth.users'][bucket]), 0n);
  const blobs = ordered['blobs.uploaded_images'];
  if (auth !== BigInt(ordered['tables.users'].rows)
      || BigInt(blobs.nonnull_payloads) + BigInt(blobs.null_payloads) !== BigInt(ordered['tables.uploaded_images'].rows)) throw invalid();
  return ordered;
}

export function parsePsqlOutput(stdout) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > MAX_BYTES) {
    throw new SafeError('Invalid aggregate inventory output; no results accepted.');
  }
  if (stdout.trim() === '["schema_unavailable"]') {
    throw new SafeError('The source does not have all 21 expected public app tables as ordinary, non-inherited tables. No inventory generated.');
  }
  const lines = stdout.trim().split(/\r?\n/);
  if (lines.length !== CHECKS.length) throw new SafeError('Incomplete aggregate inventory output; no results accepted.');
  const rows = lines.map((line, i) => {
    const { key, columns } = CHECKS[i];
    let row;
    try { row = JSON.parse(line); } catch { /* never surface input or error detail */ }
    if (!Array.isArray(row) || row.length !== columns.length + 1 || row[0] !== key
        || !row.slice(1).every(countText)) throw new SafeError('Invalid aggregate inventory output; no results accepted.');
    return [key, Object.fromEntries(columns.map((column, j) => [column, row[j + 1]]))];
  });
  return validateMetrics(Object.fromEntries(rows));
}

export function readInventory(psql, env, launch = spawnSync) {
  const childEnv = localConfig(env);
  const executable = approvedPsql(psql);
  const result = launch(executable, [...PSQL_ARGS], {
    input: SQL, env: childEnv, cwd: path.dirname(executable), encoding: 'utf8', shell: false, windowsHide: true,
    timeout: 600_000, killSignal: 'SIGKILL', maxBuffer: MAX_BYTES, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0 || result.signal) {
    throw new SafeError('Local PostgreSQL inventory failed or timed out. Check the local server, permissions, expected schema/columns and query budgets. No results accepted; psql diagnostics suppressed.');
  }
  return parsePsqlOutput(result.stdout);
}

export function reportInventory(input) {
  const metrics = validateMetrics(input);
  const findings = [];
  for (const { key, findingColumns } of CHECKS) {
    const row = metrics[key];
    for (const column of findingColumns) if (row[column] !== '0') findings.push(`${key}.${column}`);
    if (key.startsWith('foreign_keys.')) {
      if (row.validated === '0' && row.not_validated === '0') findings.push(`${key}.no_matching_fk`);
      if (row.not_validated !== '0') findings.push(`${key}.not_validated`);
    }
  }
  const rawBytes = BigInt(metrics['blobs.uploaded_images'].total_payload_bytes);
  const capacity = {
    raw_blob_bytes_at_or_above_free_database_budget_if_inlined: rawBytes >= BigInt(D1_BUDGETS.free_database_bytes),
    raw_blob_bytes_at_or_above_paid_database_budget_if_inlined: rawBytes >= BigInt(D1_BUDGETS.paid_database_bytes),
  };
  for (const [key, reached] of Object.entries(capacity)) if (reached) findings.push(`capacity.${key}`);
  return {
    mode: 'postgres_source_dry_run',
    status: findings.length ? 'review_required' : 'no_findings_in_checked_scope',
    scope: SCOPE, capacity, findings, metrics,
  };
}

const checkpointPayload = (metrics) => ({ version: 1, contract, metrics: validateMetrics(metrics) });

// Publish only a complete file, never overwrite. The digest detects corruption
// but provides no authentication against someone able to replace the file.
export function writeCheckpoint(file, metrics) {
  const payload = checkpointPayload(metrics);
  const data = `${JSON.stringify({ ...payload, checksum: sha256(JSON.stringify(payload)) }, null, 2)}\n`;
  let staging;
  try {
    const requested = path.resolve(file);
    if (!localAbsolute(requested)) throw new Error();
    const directory = realpathSync(path.dirname(requested));
    if (!localAbsolute(directory)) throw new Error();
    const destination = path.join(directory, path.basename(requested));
    staging = mkdtempSync(path.join(directory, '.inventory-'));
    const temporary = path.join(staging, 'checkpoint');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, data);
      if (process.platform !== 'win32') chmodSync(temporary, 0o400);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    linkSync(temporary, destination);
  } catch {
    throw new SafeError('Cannot publish checkpoint. Use a new filename in a trusted local directory on a filesystem that supports hard links.');
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}

export function readCheckpoint(file) {
  try {
    const requested = path.resolve(file);
    if (!localAbsolute(requested) || !lstatSync(requested).isFile()) throw new Error();
    const resolved = realpathSync(requested);
    if (!localAbsolute(resolved)) throw new Error();
    const fd = openSync(resolved, 'r');
    let input;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) throw new Error();
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const n = readSync(fd, bytes, length, bytes.length - length, null);
        if (!n) break;
        length += n;
      }
      if (length !== stat.size) throw new Error();
      input = bytes.toString('utf8', 0, length);
    } finally { closeSync(fd); }
    const value = JSON.parse(input);
    if (!expectedKeys(value, ['version', 'contract', 'metrics', 'checksum']) || value.version !== 1 || value.contract !== contract) throw new Error();
    const payload = checkpointPayload(value.metrics);
    if (value.checksum !== sha256(JSON.stringify(payload))) throw new Error();
    return payload.metrics;
  } catch {
    throw new SafeError('Checkpoint could not be read or failed its aggregate contract/checksum validation.');
  }
}

export function reconcile(before, after) {
  const changes = [];
  const previous = validateMetrics(before);
  const current = validateMetrics(after);
  for (const { key, columns } of CHECKS) for (const column of columns) {
    if (previous[key][column] !== current[key][column]) {
      changes.push({ metric: `${key}.${column}`, before: previous[key][column], after: current[key][column] });
    }
  }
  return {
    mode: 'source_aggregate_checkpoint_reconciliation',
    status: changes.length ? 'aggregate_differences' : 'aggregates_match',
    limits: 'Compares source aggregate metrics only, including PostgreSQL relation sizes. Matching metrics do not establish row equality, target parity, or cutover readiness.',
    changes,
  };
}

const usage = `Usage:
  node scripts/migration/dry-run.mjs sql
  node scripts/migration/dry-run.mjs inventory --confirm-local-nonproduction --psql <absolute-path> [--checkpoint <new-file>]
  node scripts/migration/dry-run.mjs reconcile --before <checkpoint> --after <checkpoint>

sql prints the read-only psql stdin script without opening a connection.
Only run inventory against an isolated, restored local PostgreSQL copy. Do not
use a production replica, port forward, tunnel, proxy, or the application DSN.
Use a restricted SELECT role. Set MIGRATION_PG_HOST (127.0.0.1 or ::1),
MIGRATION_PG_PORT, MIGRATION_PG_DATABASE, MIGRATION_PG_USER and, if needed,
MIGRATION_PG_PASSWORD via your shell's secure secret mechanism, not CLI arguments.

Checkpoints contain aggregate counts only. Keep them, and the approved psql
executable, in trusted local directories. Exit 2 is an inventory finding or a
checkpoint difference; exit 1 means no valid result.

Offline tests: node --test scripts/migration/dry-run.test.mjs
`;

function options(args, allowed, flags = []) {
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (!allowed.includes(name) || values.has(name)) throw new SafeError('Invalid arguments. Use --help for usage.');
    const value = flags.includes(name) ? true : args[++i];
    if (!value || (typeof value === 'string' && value.startsWith('--'))) throw new SafeError('Missing argument value. Use --help for usage.');
    values.set(name, value);
  }
  return values;
}

function main([command, ...args]) {
  if ((!command || command === '--help') && !args.length) {
    process.stdout.write(usage);
  } else if (command === 'sql' && !args.length) {
    process.stdout.write(SQL);
  } else if (command === 'inventory') {
    const opts = options(args, ['--confirm-local-nonproduction', '--psql', '--checkpoint'], ['--confirm-local-nonproduction']);
    if (!opts.has('--confirm-local-nonproduction')) throw new SafeError('Explicit --confirm-local-nonproduction is required.');
    const report = reportInventory(readInventory(opts.get('--psql'), process.env));
    if (opts.has('--checkpoint')) writeCheckpoint(opts.get('--checkpoint'), report.metrics);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.findings.length) process.exitCode = 2;
  } else if (command === 'reconcile') {
    const opts = options(args, ['--before', '--after']);
    if (opts.size !== 2) throw new SafeError('Reconciliation requires both --before and --after.');
    const result = reconcile(readCheckpoint(opts.get('--before')), readCheckpoint(opts.get('--after')));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.changes.length) process.exitCode = 2;
  } else {
    throw new SafeError('Invalid command. Use --help for usage.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`${error instanceof SafeError ? error.message : 'Inventory command failed; details suppressed.'}\n`);
    process.exitCode = 1;
  }
}
