import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedActors, validateProductionGate } from './guard.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function valid(overrides = {}) {
  return {
    repository: 'CodeWithBao/foundapp',
    ref: 'refs/heads/main',
    workflowSha: SHA,
    candidateSha: SHA,
    confirmation: 'DEPLOY FOUNDAPP PRODUCTION',
    actor: 'CodeWithBao',
    triggeringActor: 'CodeWithBao',
    aiActor: '',
    qualityRuns: [{ name: 'Quality checks', head_sha: SHA, status: 'completed', conclusion: 'success' }],
    checkRuns: [{ name: 'secret-scan', head_sha: SHA, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }],
    ...overrides,
  };
}

function denied(overrides, message) {
  assert.throws(() => validateProductionGate(valid(overrides)), message);
}

test('accepts the owner with exact repository, ref, SHA, confirmation, and checks', () => {
  assert.equal(validateProductionGate(valid()).candidateSha, SHA);
});

test('permits one explicitly configured AI actor for either identity', () => {
  const result = validateProductionGate(valid({
    actor: 'release-bot',
    triggeringActor: 'release-bot',
    aiActor: ' release-bot ',
  }));
  assert.deepEqual(result.actors, ['CodeWithBao', 'release-bot']);
});

test('does not add a blank AI actor', () => {
  assert.deepEqual([...allowedActors('   ')], ['CodeWithBao']);
});

test('rejects the wrong repository or ref', () => {
  denied({ repository: 'CodeWithBao/other' }, /unexpected repository/);
  denied({ ref: 'refs/heads/feature/release' }, /must target main/);
  denied({ ref: 'refs/tags/main' }, /must target main/);
});

test('rejects malformed, uppercase, abbreviated, or mismatched candidate SHAs', () => {
  denied({ candidateSha: 'abc1234' }, /40 lowercase/);
  denied({ candidateSha: SHA.toUpperCase() }, /40 lowercase/);
  denied({ candidateSha: `g${SHA.slice(1)}` }, /40 lowercase/);
  denied({ workflowSha: '1123456789abcdef0123456789abcdef01234567' }, /exactly match/);
});

test('requires the exact confirmation phrase', () => {
  denied({ confirmation: 'deploy foundapp production' }, /confirmation phrase/);
  denied({ confirmation: 'DEPLOY FOUNDAPP PRODUCTION ' }, /confirmation phrase/);
});

test('independently rejects an unauthorized actor and triggering actor', () => {
  denied({ actor: 'intruder' }, /actor intruder is not authorized/);
  denied({ triggeringActor: 'intruder' }, /triggering actor intruder is not authorized/);
});

test('does not authorize an actor merely because another AI actor was configured', () => {
  denied({ actor: 'other-bot', aiActor: 'release-bot' }, /actor other-bot/);
  denied({ triggeringActor: 'other-bot', aiActor: 'release-bot' }, /triggering actor other-bot/);
});

test('requires a completed successful Quality checks run for the exact SHA', () => {
  for (const run of [
    { name: 'Other checks', head_sha: SHA, status: 'completed', conclusion: 'success' },
    { name: 'Quality checks', head_sha: `1${SHA.slice(1)}`, status: 'completed', conclusion: 'success' },
    { name: 'Quality checks', head_sha: SHA, status: 'in_progress', conclusion: null },
    { name: 'Quality checks', head_sha: SHA, status: 'completed', conclusion: 'failure' },
  ]) denied({ qualityRuns: [run] }, /Quality checks/);
  denied({ qualityRuns: [] }, /Quality checks/);
});

test('requires a completed successful GitHub Actions secret-scan check for the exact SHA', () => {
  const base = { name: 'secret-scan', head_sha: SHA, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } };
  for (const run of [
    { ...base, name: 'secret scan' },
    { ...base, head_sha: `1${SHA.slice(1)}` },
    { ...base, status: 'queued' },
    { ...base, conclusion: 'neutral' },
    { ...base, app: { slug: 'external-app' } },
  ]) denied({ checkRuns: [run] }, /Secret scan/);
  denied({ checkRuns: [] }, /Secret scan/);
});

test('ignores unrelated failed runs when exact required runs succeeded', () => {
  const input = valid();
  input.qualityRuns.unshift({ name: 'Quality checks', head_sha: `1${SHA.slice(1)}`, status: 'completed', conclusion: 'failure' });
  input.checkRuns.unshift({ name: 'secret-scan', head_sha: SHA, status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } });
  assert.equal(validateProductionGate(input).candidateSha, SHA);
});
