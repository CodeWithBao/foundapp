import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../src/http.ts';
import { privateChatImage } from '../src/controllers/postgres-chats.ts';

const tinyPng = 'data:image/png;base64,iVBORw0KGgo=';

test('private PostgreSQL chat images accept supported content with matching magic bytes', () => {
  assert.equal(privateChatImage(tinyPng), tinyPng);
  assert.equal(privateChatImage(''), '');
});

test('private PostgreSQL chat images reject public URLs and spoofed content', () => {
  for (const value of ['https://tracker.example/image.png', 'data:image/png;base64,ZmFrZQ==', 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==']) {
    assert.throws(() => privateChatImage(value), error => error instanceof HttpError && error.status === 415);
  }
});

test('private PostgreSQL chat images reject decoded payloads over the server limit', () => {
  const oversized = `data:image/png;base64,${Buffer.alloc(1_400_001).toString('base64')}`;
  assert.throws(() => privateChatImage(oversized), error => error instanceof HttpError && error.status === 413);
});
