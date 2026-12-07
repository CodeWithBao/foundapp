import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../../functions/api/[[path]].js';

test('Google POST uses private service binding and preserves credential body without forwarding origin secret', async () => {
  let count = 0;
  const request = new Request('https://example.test/api/v1/auth/google', { method: 'POST', headers: {'content-type':'application/json','X-Origin-Secret':'untrusted'}, body: JSON.stringify({credential:'synthetic'}) });
  const response = await onRequest({request, params:{path:['v1','auth','google']}, env:{BACKEND_ORIGIN:'https://legacy.example.test', UNIFIND_API:{fetch:async req=>{
    count++;
    assert.equal(new URL(req.url).pathname,'/api/v1/auth/google');
    assert.equal(req.method,'POST');
    assert.equal(req.headers.get('X-Origin-Secret'),null);
    assert.deepEqual(await req.json(),{credential:'synthetic'});
    return Response.json({success:true});
  }}}});
  assert.equal(response.status,200);
  assert.equal(count,1);
});

test('binding failure never falls back to legacy backend or leaks provider errors', async () => {
  const response = await onRequest({request:new Request('https://example.test/api/health'),params:{path:['health']},env:{BACKEND_ORIGIN:'https://legacy.example.test',UNIFIND_API:{fetch:async()=>{throw new Error('sensitive synthetic error')}}}});
  assert.equal(response.status,502);
  assert.doesNotMatch(await response.text(),/sensitive/);
});

test('missing backend configuration fails closed', async () => {
  const response = await onRequest({request:new Request('https://example.test/api/health'),params:{path:['health']},env:{}});
  assert.equal(response.status,503);
});
