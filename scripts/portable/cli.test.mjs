import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, requireNode, main } from './unifind.mjs';
import { validateConfig, validateReady, validateAck, reconcileStatus, quickOrigin, cleanDockerEnv, ensureDocker, assertEnrollment, drainDelay, UNCERTAIN_DRAIN_MS } from './failover.mjs';
import { outsideRepo, validateSecrets, windowsAdapter, REPO } from './secret-store.mjs';
import { canonicalRegistration, canonicalLease } from '../../functions/_lib/ha-protocol.js';
const c = { Mode: 'staging', SourceKeyType: 'staging', BuildId: 'abcdef1234', DatabaseId: 'unifind-staging-source-001', DeviceId: 'device1', TokenExpiresAt: '2099-01-01T00:00:00Z', ControlUrl: 'https://control.example.test', CorsOrigins: 'https://web.example.test', TunnelImage: `cloudflare/cloudflared@sha256:${'a'.repeat(64)}`, TunnelMode: 'quick' };
const s = { DatabaseUrl: 'postgresql://test:synthetic@db.example.test/test?sslmode=verify-full', JwtSecret: 'j'.repeat(32), ProxySecret: 'p'.repeat(32), DeviceToken: 'synthetic-enrollment' };
const now = Date.parse('2026-11-17T00:00:00Z'), at = n => new Date(now + n).toISOString();
const state = { instance_id: '12345678-1234-1234-1234-123456789abc', origin: 'https://abc.trycloudflare.com', lease_id: 'lease-one', generation: 3 };
const status = { environment: 'staging', observed_at: at(0), secondary: { state:'Online', db:'Connected', tunnel:'Connected', build:c.BuildId, registered: true, instance_id: state.instance_id, lease_id: state.lease_id, generation: 3, lease_expires_at: at(90000) } };
test('Node prerequisite and strict production/option rejection', () => {
  assert.throws(() => requireNode('22.0.0'), /Node.js24/); requireNode('24.1.0');
  for (const args of [['start','--mode','production'],['start','--mode','full-local','--mode','failover-staging'],['status','--wat'],['build','--platforms','windows/amd64']]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(['start']).mode, 'full-local');
});
test('full-local exact API delegated without duplicated implementation', async () => {
  for (const action of ['setup','build','start','stop','status']) {
    let called;
    const module = { [`${action}FullLocal`]: async options => { called = options; return { state: 'TestOnly' }; } };
    await main([action,'--mode','full-local','--home', path.join(path.dirname(REPO),'synthetic-private-home')], { localLoader: async () => module, dockerReady: async () => {}, output: () => {} });
    assert.ok(called.home); if (action === 'setup') assert.deepEqual({ ...called, home: '' }, { home: '', port:5173, bind:'127.0.0.1', allowLan:false });
    if (action === 'build') assert.deepEqual(called.platforms, ['linux/amd64']);
  }
});
test('full-local explicit setup/build/start await injected Docker readiness before delegation only', async () => {
  for (const action of ['setup','build','start','stop','status','help','--help']) {
    const calls = [];
    await main([action,'--mode','full-local'], {
      output: () => {},
      dockerReady: async () => { calls.push('docker-ready'); },
      localLoader: async () => ({ [`${action}FullLocal`]: async () => { calls.push('delegate'); } }),
    });
    assert.deepEqual(calls, ['setup','build','start'].includes(action) ? ['docker-ready','delegate'] : ['help','--help'].includes(action) ? [] : ['delegate']);
  }
});
test('full-local Docker readiness failure blocks lifecycle delegation', async () => {
  let delegated = false;
  await assert.rejects(main(['start','--mode','full-local'], {
    output: () => {},
    dockerReady: async () => { throw new Error('Synthetic daemon unavailable'); },
    localLoader: async () => ({ startFullLocal: async () => { delegated = true; } }),
  }), /Synthetic daemon unavailable/);
  assert.equal(delegated, false);
});
test('failover controller retains its own Docker readiness policy', async () => {
  for (const action of ['setup','build','start','stop','status']) {
    let delegated = false;
    await main([action,'--mode','failover-staging'], {
      output: () => {},
      dockerReady: async () => { throw new Error('Full-local readiness must not run for failover'); },
      controllerFactory: () => ({ [action]: async () => { delegated = true; } }),
    });
    assert.equal(delegated, true);
  }
});
test('import exports are inert (no profile or Docker is accessed)', async () => {
  const module = await import(`./unifind.mjs?pure=${Date.now()}`); assert.equal(typeof module.main, 'function');
});
test('config compatibility and explicit staging-only classification', () => {
  assert.equal(validateConfig({ ...c, SourceKeyType: undefined }).SourceKeyType, 'staging');
  for (const patch of [{ Mode:'production' }, { SourceKeyType:'production' }, { ControlUrl:'http://remote.test' }, { TunnelImage:'cloudflared:latest' }, { DatabaseId:'short' }, { CorsOrigins:'https://web.example.test\nBAD=x' }]) assert.throws(() => validateConfig({ ...c, ...patch }));
  assertEnrollment(c, now); assert.throws(() => assertEnrollment({ ...c, TokenExpiresAt: at(-1) }, now));
});
test('external secrets require TLS and source remains outside repository', () => {
  assert.equal(validateSecrets(s), s);
  for (const url of ['postgresql://db/test?sslmode=require','postgresql://db/test?sslmode=verify-full&sslmode=disable']) assert.throws(() => validateSecrets({ ...s, DatabaseUrl:url }));
  assert.throws(() => outsideRepo(REPO)); assert.throws(() => outsideRepo(path.join(REPO, 'private')));
});
test('actual backend health binds source, auth, build and all protocol domains', () => {
  const r = { status:'ok', db:'ok', schema:'ok', source_id:c.DatabaseId, build:c.BuildId, auth_fingerprint:createHmac('sha256',s.JwtSecret).update(`unifind-ha-auth-v1\n${c.DatabaseId}\nHS256\nrbac-v1`).digest('hex'), account_policy:'rbac-v1', api_contract:'unifind-v1', schema_contract:'unifind-schema-ha-v1', ha_protocol:'unifind-ha-v1' };
  assert.equal(validateReady(c,s,r).build, r.build);
  for (const key of Object.keys(r)) assert.throws(() => validateReady(c,s,{ ...r,[key]:'wrong' }));
});
test('canonical domain keys come from shared protocol (registration/renew/revoke)', () => {
  const b = { environment:'staging',device_id:'device1',instance_id:state.instance_id,nonce:'a'.repeat(32),origin:state.origin,build:c.BuildId,database_id:c.DatabaseId,auth_fingerprint:'b'.repeat(64),account_policy:'rbac-v1',api_contract:'unifind-v1',schema_contract:'unifind-schema-ha-v1',lease_id:state.lease_id,generation:3 };
  assert.ok(canonicalRegistration(b).startsWith('unifind-register-v1\nstaging\ndevice1\n'));
  assert.ok(canonicalLease('renew',b).startsWith('unifind-renew-v1\n')); assert.notEqual(canonicalLease('renew',b),canonicalLease('revoke',b));
});
test('timeout reconciliation accepts only exact owned instance and generation', () => {
  const unknown = { ...state, lease_id:'', generation:0 };
  assert.equal(reconcileStatus(c,unknown,status,now).generation,3);
  for (const patch of [{ state:'Starting' },{ db:'Error' },{ tunnel:'Disconnected' },{ build:'wrong' },{ instance_id:'other' },{ generation:4 },{ lease_id:'different' },{ registered:false },{ lease_expires_at:at(-1) }]) assert.throws(() => reconcileStatus(c,state,{ ...status,secondary:{ ...status.secondary,...patch } },now));
  assert.throws(() => reconcileStatus(c,state,{ ...status,observed_at:at(-31000) },now));
});
test('READY ack requires finite server clock, TTL90 and exact generation', () => {
  const ack={ state:'READY',lease_id:state.lease_id,generation:3,server_time:at(0),expires_at:at(90000) };
  validateAck(ack,state,now);
  for (const patch of [{ generation:4 },{ server_time:undefined },{ expires_at:'bad' },{ expires_at:at(96000) },{ state:'Starting' }]) assert.throws(() => validateAck({ ...ack,...patch },state,now));
});
test('stop demands owned generation ACK and full65s drain, uncertainty185s', () => {
  const ack={state:'DRAINING',generation:3,revoked_at:at(0),drain_until:at(65000)};
  assert.equal(drainDelay(ack,state,now),65000); assert.equal(UNCERTAIN_DRAIN_MS,185000);
  for(const patch of [{generation:2},{state:'READY'},{drain_until:at(64000)},{revoked_at:'bad'},{drain_until:at(200000)}]) assert.throws(()=>drainDelay({...ack,...patch},state,now));
});
test('Quick Tunnel URL originates from captured actual logs only', () => {
  assert.equal(quickOrigin('message https://old.trycloudflare.com\nhttps://new.trycloudflare.com |'), 'https://new.trycloudflare.com');
  assert.throws(() => quickOrigin('https://evil.example.test')); assert.throws(() => quickOrigin('no URL'));
});
test('local Docker contexts only, all endpoint overrides rejected', async () => {
  for (const name of ['DOCKER_HOST','DOCKER_CONTEXT','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH']) assert.throws(() => cleanDockerEnv({ [name]:'remote' }));
  assert.deepEqual(cleanDockerEnv({ PATH:'test',FAILOVER_MODE:'production',COMPOSE_FILE:'bad' }), { PATH:'test' });
  for (const endpoint of ['tcp://127.0.0.1:2375','ssh://remote','tcp://remote:2376']) await assert.rejects(ensureDocker({ env:{}, platform:'linux',run:async()=>endpoint }), /local/);
  const calls=[];
  const run=async(cmd,args)=>{ calls.push([cmd,args]); return args[0]==='context'?'unix:///var/run/docker.sock':'linux'; };
  await ensureDocker({ env:{},platform:'linux',run }); assert.equal(calls.length,2);
  await ensureDocker({ env:{},platform:'win32',run:async(cmd,args)=>args[0]==='context'?'npipe:////./pipe/dockerDesktopLinuxEngine':'linux' });
  await assert.rejects(ensureDocker({ env:{},platform:'linux',startDesktop:true,run:async(cmd,args)=>{ if(args[0]==='context') return 'unix:///var/run/docker.sock'; throw Error('offline'); } }), /no sudo/);
});
test('DPAPI adapter secrets travel only through captured input; no policy bypass', async () => {
  let call;
  await windowsAdapter('write','C:/synthetic-home',s,async(...args)=>{call=args;return '';});
  assert.equal(call[0],'powershell.exe'); assert.ok(!call[1].join(' ').includes(s.DeviceToken)); assert.ok(!call[1].includes('-ExecutionPolicy'));
  assert.equal(JSON.parse(call[2].input).secrets.DeviceToken,s.DeviceToken);
});
test('all launchers pin mode and avoid ExecutionPolicy bypass / shell interpolation', async () => {
  for (const scope of ['Server','Local']) for (const name of ['Bat','Tat','KiemTra']) for (const ext of ['bat','ps1','sh','command']) {
    const text=await fs.readFile(path.join(REPO,`${name}-UniFind-${scope}.${ext}`),'utf8');
    assert.ok(text.includes(scope==='Server'?'failover-staging':'full-local'));
    assert.doesNotMatch(text,/ExecutionPolicy|\bsudo\b/);
  }
});
