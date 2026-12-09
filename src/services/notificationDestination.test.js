import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationDestination, notificationType } from './notificationDestination.js';

test('chat notifications deep-link to the exact conversation regardless of type casing', () => {
  assert.equal(notificationDestination({ type: 'CHAT_MESSAGE', related_id: 42 }), '/messages?conversation=42');
  assert.equal(notificationDestination({ type: 'chat_message', relatedId: '7' }), '/messages?conversation=7');
  assert.equal(notificationDestination({ type: 'CHAT_MESSAGE', relatedId: null }), '/messages');
  assert.equal(notificationType({ type: ' chat_message ' }), 'CHAT_MESSAGE');
});

test('user activity notifications open the matching product area', () => {
  assert.equal(notificationDestination({ type: 'CLAIM_UPDATED', relatedId: 9 }), '/my-claims');
  assert.equal(notificationDestination({ type: 'HANDOVER_COMPLETED', relatedId: 9 }), '/my-claims');
  assert.equal(notificationDestination({ type: 'ITEM_MATCHED', relatedId: 12 }), '/matches');
  assert.equal(notificationDestination({ type: 'REPORT_UPDATED', relatedId: 12 }), '/my-posts');
  assert.equal(notificationDestination({ type: 'SYSTEM', relatedId: 12 }), '/items/12');
  assert.equal(notificationDestination({ type: 'SYSTEM', relatedId: 0 }), null);
});

test('staff and admin notifications open role-appropriate destinations', () => {
  assert.equal(notificationDestination({ type: 'CLAIM_CREATED', relatedId: 9 }, 'STAFF'), '/staff/claims/9');
  assert.equal(notificationDestination({ type: 'TICKET_REPLY' }, 'ADMIN'), '/staff/tickets');
  assert.equal(notificationDestination({ type: 'REPORT_UPDATED' }, 'ADMIN'), '/admin/reports');
  assert.equal(notificationDestination({ type: 'USER_CREATED' }, 'ADMIN'), '/admin/users');
});
