import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePostgresChatbot } from '../src/controllers/postgres-chatbot.ts';

async function json(response) {
  return response.json();
}

function messageRequest(ip, body = { message: 'Tôi làm mất thẻ sinh viên.' }) {
  return new Request('https://api.example.test/api/v1/chatbot/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify(body),
  });
}

test('PostgreSQL chatbot exposes safe status and configured model', async () => {
  const response = await handlePostgresChatbot(
    new Request('https://api.example.test/api/v1/chatbot/status'),
    '/api/v1/chatbot/status',
    { GEMINI_API_KEY: 'not-used-in-response', GEMINI_MODEL: 'gemini-2.5-flash' },
  );
  assert.equal(response.status, 200);
  const body = await json(response);
  assert.deepEqual(body.data, { configured: true, provider: 'gemini', model: 'gemini-2.5-flash' });
  assert.equal(JSON.stringify(body).includes('not-used-in-response'), false);
});

test('PostgreSQL chatbot falls back safely without a Gemini binding', async () => {
  const response = await handlePostgresChatbot(
    messageRequest(`chatbot-fallback-${Date.now()}`),
    '/api/v1/chatbot/message',
    {},
  );
  assert.equal(response.status, 200);
  const body = await json(response);
  assert.equal(body.success, true);
  assert.match(body.data.reply, /báo mất|đăng tin/);
  assert.equal(body.data.is_guardrail, false);
  assert.equal(body.data.source, 'fallback');
});

test('PostgreSQL chatbot rejects malformed input with the API error contract', async () => {
  const response = await handlePostgresChatbot(
    messageRequest(`chatbot-invalid-${Date.now()}`, { message: '' }),
    '/api/v1/chatbot/message',
    {},
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await json(response), {
    success: false,
    error: 'INVALID_REQUEST',
    message: 'Dữ liệu gửi lên không hợp lệ.',
  });
});

test('PostgreSQL chatbot enforces the per-key request limit', async () => {
  const ip = `chatbot-quota-${Date.now()}`;
  for (let index = 0; index < 20; index++) {
    const response = await handlePostgresChatbot(messageRequest(ip), '/api/v1/chatbot/message', {});
    assert.equal(response.status, 200);
  }
  const response = await handlePostgresChatbot(messageRequest(ip), '/api/v1/chatbot/message', {});
  assert.equal(response.status, 429);
  assert.deepEqual(await json(response), {
    success: false,
    error: 'RATE_LIMITED',
    message: 'Bạn gửi yêu cầu quá nhanh.',
  });
});

test('PostgreSQL chatbot returns a Gemini answer instead of fallback when provider responds', async t => {
  const call = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.headers['x-goog-api-key'], 'synthetic-test-key');
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Bạn hãy đăng tin báo mất thẻ sinh viên.' }] } }] });
  });
  const response = await handlePostgresChatbot(messageRequest('gemini-test'), '/api/v1/chatbot/message', { GEMINI_API_KEY: 'synthetic-test-key' });
  assert.equal(response.status, 200);
  const body = await json(response);
  assert.equal(body.data.source, 'gemini');
  assert.match(body.data.reply, /thẻ sinh viên/);
  assert.equal(call.mock.callCount(), 1);
});
