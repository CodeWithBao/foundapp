import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateRelease, validateArtifact, validateAttestation, validateCloudflareProject } from './release.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foundapp-release-'));
  await writeFile(path.join(root, 'index.html'), '<!doctype html>');
  await generateRelease(root, SHA, '2026-01-01T00:00:00.000Z');
  return root;
}

test('generates and validates exact-SHA release metadata and sorted digests', async () => {
  const root = await fixture();
  try {
    const result = await validateArtifact(root, SHA);
    assert.equal(result.release.source_sha, SHA);
    assert.match(result.manifest_sha256, /^[0-9a-f]{64}$/);
    const lines = (await readFile(path.join(root, 'SHA256SUMS'), 'utf8')).trim().split('\n');
    assert.deepEqual(lines.map((line) => line.slice(66)), [...lines.map((line) => line.slice(66))].sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects changed files, extra files, wrong SHA, and symbolic links', async () => {
  const root = await fixture();
  try {
    await writeFile(path.join(root, 'index.html'), 'tampered');
    await assert.rejects(validateArtifact(root, SHA), /digest mismatch/);
    await generateRelease(root, SHA);
    await writeFile(path.join(root, 'extra.txt'), 'extra');
    await assert.rejects(validateArtifact(root, SHA), /entry count/);
    await assert.rejects(validateArtifact(root, `1${SHA.slice(1)}`), /provenance/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('validates only the configured direct-upload Cloudflare production target', () => {
  const account = '0123456789abcdef0123456789abcdef';
  const directUpload = { id: 'unifind-dntu', name: 'unifind-dntu', subdomain: 'unifind-dntu.pages.dev', production_branch: 'main', source: null };
  assert.equal(validateCloudflareProject(directUpload, account), true);
  assert.equal(validateCloudflareProject({ ...directUpload, source: undefined }, account), true);
  assert.throws(() => validateCloudflareProject({ ...directUpload, name: 'other' }, account), /target/);
  assert.throws(() => validateCloudflareProject({ ...directUpload, production_branch: 'preview' }, account), /target/);
  assert.throws(() => validateCloudflareProject(directUpload, ''), /account ID/);
});

test('rejects realistic Cloudflare Git integration source shapes', () => {
  const account = '0123456789abcdef0123456789abcdef';
  const base = { name: 'unifind-dntu', production_branch: 'main' };
  const github = { type: 'github', config: { owner: 'CodeWithBao', repo_name: 'foundapp', production_branch: 'main', pr_comments_enabled: true } };
  const gitlab = { type: 'gitlab', config: { owner: 'team', repo_name: 'foundapp', production_branch: 'main' } };
  assert.throws(() => validateCloudflareProject({ ...base, source: github }, account), /Git integration/);
  assert.throws(() => validateCloudflareProject({ ...base, source: gitlab }, account), /Git integration/);
  assert.throws(() => validateCloudflareProject({ ...base, source: {} }, account), /direct upload/);
});

test('accepts a healthy LKG attestation and rejects ambiguity', () => {
  const value = { schema: 1, repository: 'CodeWithBao/foundapp', source_sha: SHA, deployment_id: '12345678-1234-1234-1234-123456789abc', project: 'unifind-dntu', branch: 'main', status: 'healthy', verified_at: '2026-01-01T00:00:00Z', manifest_sha256: 'a'.repeat(64) };
  assert.equal(validateAttestation(value, { sourceSha: SHA, repository: value.repository }).source_sha, SHA);
  assert.throws(() => validateAttestation({ ...value, status: 'failed' }), /healthy/);
  assert.throws(() => validateAttestation({ ...value, source_sha: `1${SHA.slice(1)}` }, { sourceSha: SHA }), /requested LKG/);
  assert.throws(() => validateAttestation({ ...value, branch: 'preview' }), /production/);
});
