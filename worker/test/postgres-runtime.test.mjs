import assert from 'node:assert/strict';
import test from 'node:test';
import { hash, compare } from 'bcryptjs';

test('bcrypt cost 10 remains compatible with Worker runtime using synthetic input', async () => {
  const password = `synthetic-runtime-${process.pid}-${Date.now()}`;
  const started = performance.now();
  const digest = await hash(password, 10);
  const elapsed = performance.now() - started;
  assert.match(digest, /^\$2[aby]\$10\$/);
  assert.equal(await compare(password, digest), true);
  assert.equal(await compare(`${password}-wrong`, digest), false);
  // Keep the measurement visible to CI without asserting a provider-specific CPU budget.
  console.log(`bcrypt_cost_10_ms=${elapsed.toFixed(1)}`);
});
