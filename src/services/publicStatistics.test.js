import test from 'node:test';
import assert from 'node:assert/strict';
import { getPresenceId, normalizePublicStatistics, PRESENCE_KEY, STATISTICS_INTERVAL, PRESENCE_INTERVAL } from './publicStatistics.js';

test('statistics preserve real zeroes and reject missing, negative or malformed counts', () => {
  const response = { active_sessions: 0, total_posts: 42, updated_at: '2026-12-08T00:00:00Z', window_seconds: 90 };
  assert.deepEqual(normalizePublicStatistics(response), { online: 0, posts: 42, updatedAt: response.updated_at, windowSeconds: 90 });
  for (const value of [null, {}, {...response, total_posts: -1}, {...response, active_sessions: '2'}, {...response, updated_at: 'invalid'}]) assert.throws(() => normalizePublicStatistics(value));
  assert.equal(STATISTICS_INTERVAL, 10000);
  assert.ok(PRESENCE_INTERVAL < response.window_seconds * 1000);
});

test('anonymous browser identity is reused across tabs sharing storage', () => {
  const values = new Map();
  const storage = { getItem: k => values.get(k), setItem: (k,v) => values.set(k,v) };
  const id = 'a'.repeat(32);
  assert.equal(getPresenceId(storage, () => id), id);
  assert.equal(getPresenceId(storage, () => 'b'.repeat(32)), id);
  assert.equal(values.get(PRESENCE_KEY), id);
});

test('invalid stored identity and disabled browser storage are handled safely', () => {
  const storage = { getItem: () => 'bad', setItem: () => { throw new Error('blocked'); } };
  assert.equal(getPresenceId(storage, () => 'c'.repeat(32)), 'c'.repeat(32));
  assert.throws(() => getPresenceId(storage, () => 'bad'));
});
