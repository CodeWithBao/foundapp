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


import { foldVietnamese, itemSearchPlan, searchPublicItems, itemSearchReply } from '../src/services/chatbot-item-search.ts';
test('chatbot item search understands Vietnamese, follow-up context and procedural questions', () => {
  assert.equal(foldVietnamese('Điện THOẠI'), 'dien thoai');
  assert.equal(itemSearchPlan('Tôi làm mất thẻ sinh viên, cần làm gì?'), null);
  assert.equal(itemSearchPlan('tim dien thoai').label, 'điện thoại');
  assert.equal(itemSearchPlan('Có ai nhặt được ví không?').type, 'FOUND');
  const follow = itemSearchPlan('ở thư viện màu đen', ['Tôi làm mất ví']);
  assert.equal(follow.label, 'ví');
  assert.equal(follow.type, 'FOUND');
  assert.equal(follow.location, 'thu vien');
  assert.equal(follow.color, 'den');
  assert.equal(itemSearchPlan('xin chào'), null);
  assert.equal(itemSearchPlan('Vì sao?'), null);
  assert.equal(itemSearchPlan('tìm tàu vũ trụ màu tím', ['Tôi làm mất ví']), null);
});
test('database search limits results and does not expose nonpublic item or identity fields', async () => {
  const plan = itemSearchPlan('tìm ví');
  const db = {query: async (sql, values) => {
    assert.match(sql, /i.deleted_at IS NULL AND i.is_hidden = FALSE/);
    assert.match(sql, /LIMIT 5/);
    assert.match(sql, /i.status IN \('LOST','FOUND'\)/);
    assert.ok(Array.isArray(values[0]));
    return {rows:[{id:7,title:'Ví đen',type:'FOUND',status:'FOUND',location:'Thư viện',category:'Ví',date:'2026-12-08',image_url:'https://example.test/untrusted.jpg',user_id:99,distinct_features:'private'}]};
  }};
  const items = await searchPublicItems(db,plan);
  assert.deepEqual(items[0].images,[]);
  assert.equal('user_id' in items[0],false);
  assert.equal('distinct_features' in items[0],false);
  assert.equal(itemSearchReply(plan,items).source,'database');
  assert.match(itemSearchReply(plan,[]).reply,/Chưa có bài đăng/);
});
test('production chatbot retrieves public items without sending records to Gemini', async t => {
  const provider = t.mock.method(globalThis,'fetch',async()=>{throw new Error('unexpected provider call');});
  const db = {query:async sql => sql.includes('rate_limits') ? {rows:[{hits:1}]} : {rows:[{id:8,title:'Ví nâu',type:'FOUND',status:'FOUND',location:'Thư viện',category:'Ví',date:null,image_url:null}]}};
  const response = await handlePostgresChatbot(messageRequest('db-search',{message:'Tìm ví'}),'/api/v1/chatbot/message',{GEMINI_API_KEY:'synthetic-test-key'},db);
  assert.equal(response.status,200);
  const data=(await response.json()).data;
  assert.equal(data.source,'database');
  assert.equal(data.items[0].id,8);
  assert.equal(provider.mock.callCount(),0);
});
test('database errors do not become fabricated empty search results', async () => {
  const db = {query:async sql => {if(sql.includes('rate_limits')) return {rows:[{hits:1}]};throw new Error('database unavailable');}};
  const response=await handlePostgresChatbot(messageRequest('db-error',{message:'Tìm ví'}),'/api/v1/chatbot/message',{},db);
  assert.equal(response.status,503);
  assert.equal((await response.json()).error,'ITEM_SEARCH_UNAVAILABLE');
});
