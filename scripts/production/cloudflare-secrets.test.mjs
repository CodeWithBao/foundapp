import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { REQUIRED_PRODUCTION_SECRETS, PRODUCTION_WORKER_NAME, validateWorkerSecretMetadata } from './cloudflare-secrets.mjs';

const validMetadata = REQUIRED_PRODUCTION_SECRETS.map(name => ({ name, type: 'secret_text' }));

test('accepts required secret_text bindings on the exact Production Worker', () => {
  assert.deepEqual(validateWorkerSecretMetadata(validMetadata), {
    workerName: PRODUCTION_WORKER_NAME,
    required: REQUIRED_PRODUCTION_SECRETS,
  });
});

test('rejects missing JWT_SECRET metadata', () => {
  assert.throws(() => validateWorkerSecretMetadata([{ name: 'GEMINI_API_KEY', type: 'secret_text' }]), /JWT_SECRET/);
});

test('rejects a non-secret binding type', () => {
  assert.throws(() => validateWorkerSecretMetadata([
    { name: 'JWT_SECRET', type: 'plain_text' },
    { name: 'GEMINI_API_KEY', type: 'secret_text' },
  ]), /wrong type/);
});

test('rejects an unexpected Worker name', () => {
  assert.throws(() => validateWorkerSecretMetadata(validMetadata, 'unifind-api-preview'), /Worker name/);
});

test('rejects unavailable metadata', () => {
  assert.throws(() => validateWorkerSecretMetadata(null), /unavailable/);
});

test('Production config requires runtime secrets without putting values in vars', async () => {
  const config = await readFile(new URL('../../worker/wrangler.production.jsonc', import.meta.url), 'utf8');
  assert.match(config, /"required":\s*\["JWT_SECRET",\s*"GEMINI_API_KEY",\s*"RESEND_API_KEY",\s*"PASSWORD_RESET_FROM_EMAIL"\]/);
  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    assert.doesNotMatch(config, new RegExp(`${name}\\s*:`));
  }
});

test('deployment workflow verifies metadata and preserves managed Production secrets', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/deploy-production.yml', import.meta.url), 'utf8');
  assert.match(workflow, /wrangler secret list --config worker\/wrangler\.production\.jsonc/);
  assert.match(workflow, /wrangler deploy[\s\S]*--keep-vars/);
  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    assert.doesNotMatch(workflow, new RegExp(`secret put ${name}`));
  }
  assert.doesNotMatch(workflow, /UNIFIND_PRODUCTION_JWT_SECRET/);
  assert.doesNotMatch(workflow, /UNIFIND_PRODUCTION_GEMINI_API_KEY/);
  assert.doesNotMatch(workflow, /^\s*GEMINI_API_KEY\s*:/m);
  assert.doesNotMatch(workflow, /wrangler secret (?:put|delete|bulk)\b/);
  assert.match(workflow, /Deploy exact-SHA PostgreSQL Worker[\s\S]*?Reverify existing Production Worker secret bindings after deployment[\s\S]*?Deploy the validated artifact once/);
  assert.match(workflow, /Verify live Gemini response \(not fallback\)/);
});
