import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, writeFile, rm, chmod } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { promisify } from 'node:util';

const calls = [];
let project = '';
let presentVolume = false;
let foreignVolume = false;
let containerValues = [];
function fakeExec(program, args, options, callback) {
  calls.push({ program, args, env: options.env });
  let stdout = '';
  try {
    if (program === 'powershell.exe') { /* platform ACL adapter, no secret args */ }
    else if (program !== 'docker') throw new Error('Unexpected command');
    else if (args[0] === 'context') stdout = JSON.stringify([{ Endpoints: { docker: { Host: 'unix:///var/run/docker.sock' } } }]);
    else if (args[0] === 'version') stdout = JSON.stringify({ Os: 'linux', Arch: 'amd64' });
    else if (args[0] === 'compose') stdout = 'Docker Compose version v2.40.0';
    else if (args[0] === 'volume' && args[1] === 'ls') stdout = presentVolume ? `${project}-test-db` : '';
    else if (args[0] === 'volume' && args[1] === 'inspect') stdout = JSON.stringify([{ Labels: { 'org.unifind.portable.mode': 'full-local', 'org.unifind.portable.project': foreignVolume ? 'foreign' : project } }]);
    else if (args[0] === 'network' && args[1] === 'ls') stdout = '';
    else if (args[0] === 'ps') stdout = containerValues.map(c => c.Id).join('\n');
    else if (args[0] === 'inspect') stdout = JSON.stringify(containerValues);
    else if (args[0] === 'stop') { containerValues = containerValues.map(c => ({ ...c, State: { ...c.State, Running: false, Status: 'exited' } })); }
    else throw new Error(`Unexpected Docker call ${args[0]}`);
    callback(null, stdout, '');
  } catch (error) { callback(error, '', ''); }
}
fakeExec[promisify.custom] = (program, args, options) => new Promise((resolve, reject) => fakeExec(program, args, options, (err, stdout, stderr) => err ? reject(err) : resolve({ stdout, stderr })));
mock.module('node:child_process', { namedExports: { execFile: fakeExec } });
const api = await import('./full-local.mjs');

test('import has no Docker, network, secret or filesystem command side effects', () => {
  assert.equal(calls.length, 0);
  for (const name of ['setupFullLocal', 'buildFullLocal', 'startFullLocal', 'stopFullLocal', 'statusFullLocal']) assert.equal(typeof api[name], 'function');
});

test('full-local setup persists private local-only secrets, refuses replacement, exact labeled stop preserves data', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'uf-local-test-'));
  const home = path.join(tmp, 'private-home');
  const previousEnv = Object.fromEntries(['DATABASE_URL', 'VITE_SECRET', 'COMPOSE_FILE', 'DOCKER_HOST'].map(k => [k, process.env[k]]));
  Object.assign(process.env, { DATABASE_URL: 'postgres://production.invalid', VITE_SECRET: 'do-not-inherit', COMPOSE_FILE: 'production.yml', DOCKER_HOST: 'ssh://production.invalid' });
  try {
    const first = await api.setupFullLocal({ home });
    project = first.project;
    assert.equal(first.port, 5173);
    assert.equal(first.bind, '127.0.0.1');
    assert.equal(first.allowLan, false);
    assert.equal(first.mode, 'full-local');
    assert.match(first.databaseId, /^localtest-[a-f0-9]{32}$/);
    const secret = path.join(home, 'full-local/secrets/postgres_password');
    const password = await readFile(secret, 'utf8');
    assert.match(password.trim(), /^[a-f0-9]{64}$/);
    const dsn = await readFile(path.join(home, 'full-local/secrets/database_url'), 'utf8');
    assert.equal(dsn.trim(), `postgresql://unifind_localtest:${password.trim()}@postgres:5432/unifind_localtest?sslmode=disable`);
    const second = await api.setupFullLocal({ home });
    assert.equal(second.databaseId, first.databaseId);
    assert.equal(await readFile(secret, 'utf8'), password);
    assert.ok(!JSON.stringify(first).includes(password.trim()));
    for (const c of calls) for (const key of Object.keys(previousEnv)) assert.equal(c.env[key], undefined, `${key} leaked to child`);
    await assert.rejects(api.setupFullLocal({ home, bind: '0.0.0.0' }), /allowLan/);
    const lan = await api.setupFullLocal({ home, bind: '0.0.0.0', allowLan: true });
    assert.equal(lan.bind, '0.0.0.0');
    assert.equal(lan.allowLan, true);
    await api.setupFullLocal({ home, bind: '127.0.0.1', allowLan: false });
    presentVolume = true;
    await rename(secret, `${secret}.backup`);
    await assert.rejects(api.setupFullLocal({ home }), /never silently replaced/);
    await assert.rejects(readFile(secret), /ENOENT/);
    await rename(`${secret}.backup`, secret);
    foreignVolume = true;
    await assert.rejects(api.setupFullLocal({ home }), /ownership/);
    foreignVolume = false;
    const labels = { 'org.unifind.portable.mode': 'full-local', 'org.unifind.portable.project': project, 'com.docker.compose.project': project, 'com.docker.compose.service': 'backend' };
    containerValues = [{ Id: 'owned-exact-id', Config: { Labels: labels }, State: { Running: true, Status: 'running', ExitCode: 0 } }];
    await assert.rejects(api.setupFullLocal({ home, port: 5174 }), /Stop this project/);
    const stop = await api.stopFullLocal({ home });
    assert.equal(stop.dataPreserved, true);
    assert.equal(stop.stopped, true);
    const action = calls.find(c => c.program === 'docker' && c.args[0] === 'stop');
    assert.deepEqual(action.args, ['stop', '--time', '20', 'owned-exact-id']);
    assert.ok(!calls.some(c => c.args.includes('down') || c.args.includes('-v') || c.args.includes('prune')));
    assert.equal((await api.statusFullLocal({ home })).ready, false);
    containerValues[0].Config.Labels['org.unifind.portable.project'] = 'foreign';
    await assert.rejects(api.stopFullLocal({ home }), /foreign containers/);
    containerValues = [];
    await assert.rejects(api.buildFullLocal({ home, platforms: ['windows/amd64'] }), /platforms/);
    await assert.rejects(api.buildFullLocal({ home, platforms: ['linux/arm64'] }), /Native load/);
    if (process.platform !== 'win32') {
      await chmod(secret, 0o644);
      await assert.rejects(api.setupFullLocal({ home }), /unsafe/);
      await chmod(secret, 0o600);
    }
  } finally {
    containerValues = []; presentVolume = false; foreignVolume = false;
    for (const [k, v] of Object.entries(previousEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(tmp, { recursive: true, force: true });
  }
});

test('occupied frontend port refuses before building or starting anything, never kills listener', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'uf-port-test-'));
  const listener = net.createServer();
  try {
    await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
    const port = listener.address().port;
    const before = calls.length;
    await assert.rejects(api.startFullLocal({ home: path.join(tmp, 'home'), port }), /occupied\/unavailable/);
    assert.equal(listener.listening, true);
    const actions = calls.slice(before).filter(c => c.program === 'docker');
    assert.ok(!actions.some(c => c.args[0] === 'buildx' || c.args.includes('up') || c.args[0] === 'stop'));
  } finally {
    await new Promise(resolve => listener.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test('home is mandatory, absolute and outside repository; no network required to reject', async () => {
  await assert.rejects(api.setupFullLocal(), /absolute private/);
  await assert.rejects(api.setupFullLocal({ home: './state' }), /absolute private/);
  await assert.rejects(api.setupFullLocal({ home: path.resolve(import.meta.dirname, '../..', 'private-state') }), /outside/);
});
