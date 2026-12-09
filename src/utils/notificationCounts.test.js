import test from 'node:test';
import assert from 'node:assert/strict';
import { countUnreadNotifications } from './notificationCounts.js';

test('notification badge reflects the authenticated API result', () => {
  assert.equal(countUnreadNotifications([]), 0);
  assert.equal(countUnreadNotifications([
    { id: 1, read: false },
    { id: 2, read: true },
    { id: 3, read: false },
  ]), 2);
  assert.equal(countUnreadNotifications(null), 0);
});
