import test from 'node:test';
import assert from 'node:assert/strict';
import { getPresenceId, normalizePublicStatistics, normalizeAdminPresence, PRESENCE_KEY, STATISTICS_INTERVAL, PRESENCE_INTERVAL } from './publicStatistics.js';

test('public statistics preserve real zeroes and never expose presence', () => {
  const response = { members: 12, total_posts: 42, returned_posts: 21, active_sessions: 8, updated_at: '2026-12-08T00:00:00Z' };
  assert.deepEqual(normalizePublicStatistics(response), { members: 12, posts: 42, returned: 21, rate: 50, updatedAt: response.updated_at });
  assert.equal(normalizePublicStatistics({...response, total_posts: 0, returned_posts: 0}).rate, null);
  for (const value of [null, {}, {...response, total_posts: -1}, {...response, returned_posts: 43}, {...response, members: '2'}, {...response, updated_at: 'invalid'}]) assert.throws(() => normalizePublicStatistics(value));
  assert.equal(STATISTICS_INTERVAL, 10000);
  assert.ok(PRESENCE_INTERVAL < 90000);
});

test('admin presence preserves zero and rejects invalid counts', () => {
  const value = { active_sessions: 0, window_seconds: 90, updated_at: '2026-12-08T00:00:00Z' };
  assert.deepEqual(normalizeAdminPresence(value), { online: 0, windowSeconds: 90, updatedAt: value.updated_at });
  assert.throws(() => normalizeAdminPresence({...value, active_sessions: -1}));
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
