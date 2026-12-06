import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');

test('Compose full-local config publishes frontend only, explicit schema job, immutable IDs and limits', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'uf-compose-test-'));
  try {
    const envFile = path.join(tmp, 'empty.env');
    await writeFile(envFile, '');
    const secrets = path.join(tmp, 'secrets');
    await mkdir(secrets);
    for (const name of ['database_url', 'postgres_password', 'jwt_secret', 'proxy_secret']) await writeFile(path.join(secrets, name), 'localtest-placeholder');
    const env = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', UF_PROJECT: 'unifind-local-packaging-test', UF_POSTGRES_IMAGE: `sha256:${'1'.repeat(64)}`, UF_BACKEND_IMAGE: `sha256:${'2'.repeat(64)}`, UF_FRONTEND_IMAGE: `sha256:${'3'.repeat(64)}`, UF_DATABASE_ID: `localtest-${'4'.repeat(32)}`, UF_BUILD_ID: '5'.repeat(64), UF_WEB_ORIGIN: 'http://127.0.0.1:5173', UF_BIND: '127.0.0.1', UF_PORT: '5173', UF_SECRET_DIR: secrets.replaceAll('\\', '/') };
    for (const key of ['COMPOSE_FILE', 'COMPOSE_PROJECT_NAME', 'DOCKER_HOST', 'DOCKER_CONTEXT']) delete env[key];
    const { stdout } = await exec('docker', ['compose', '--env-file', envFile, '-f', path.join(root, 'docker-compose.full-local.yml'), 'config', '--format', 'json'], { env, windowsHide: true });
    const config = JSON.parse(stdout);
    assert.deepEqual(Object.keys(config.services).sort(), ['backend', 'postgres', 'schema-init', 'web']);
    assert.equal(config.services.web.ports.length, 1);
    assert.equal(config.services.web.ports[0].host_ip, '127.0.0.1');
    assert.equal(String(config.services.web.ports[0].published), '5173');
    for (const name of ['backend', 'postgres', 'schema-init']) assert.ok(!config.services[name].ports?.length, name);
    assert.equal(config.services.backend.environment.DB_AUTO_MIGRATE, 'false');
    assert.equal(config.services.backend.environment.DB_SEED, 'false');
    assert.equal(config.services.backend.environment.ALLOW_SQLITE_FALLBACK, 'false');
    assert.equal(config.services.backend.environment.APP_ENV, 'localtest');
    assert.deepEqual(config.services['schema-init'].entrypoint, ['/app/ha-schema']);
    assert.ok(config.services['schema-init'].command.includes('--apply'));
    assert.ok(config.services['schema-init'].command.includes('localtest'));
    assert.equal(config.services.backend.depends_on['schema-init'].condition, 'service_completed_successfully');
    assert.equal(config.networks.database.internal, true);
    for (const [name, s] of Object.entries(config.services)) {
      assert.match(s.image, /^sha256:[0-9a-f]{64}$/);
      assert.equal(s.labels['org.unifind.portable.mode'], 'full-local');
      assert.equal(s.labels['org.unifind.portable.project'], env.UF_PROJECT);
      assert.ok(s.cpus > 0 && s.mem_limit > 0 && s.pids_limit > 0, name);
      assert.equal(s.logging.options['max-size'], '5m');
      assert.equal(s.logging.options['max-file'], '3');
      if (name !== 'schema-init') assert.ok(s.healthcheck?.test?.length, name);
      for (const key of ['DATABASE_URL', 'JWT_SECRET', 'ORIGIN_PROXY_SECRET']) assert.equal(s.environment?.[key], undefined, key);
    }
    const frontend = await readFile(path.join(root, 'infra/portable/frontend.Dockerfile'), 'utf8');
    assert.match(frontend, /FROM --platform=\$BUILDPLATFORM node:24-alpine/);
    assert.ok(!/VITE[^\n]*(?:SECRET|PASSWORD|TOKEN)/.test(frontend));
    const nginx = await readFile(path.join(root, 'infra/portable/nginx.conf.template'), 'utf8');
    assert.match(nginx, /X-Origin-Secret "__ORIGIN_SECRET__"/);
    const backend = await readFile(path.join(root, 'infra/failover/backend.Dockerfile'), 'utf8');
    assert.match(backend, /GOOS=\$TARGETOS GOARCH=\$TARGETARCH/);
    assert.match(backend, /ENTRYPOINT \["\/app\/entrypoint.sh"\]/);
    const failover = await readFile(path.join(root, 'docker-compose.failover.yml'), 'utf8');
    assert.ok(!/^  postgres:/m.test(failover));
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('Nginx read-only runtime temp paths, trusted hop headers, query-free logs and noindex are explicit', async () => {
  const template = await readFile(path.join(root, 'infra/portable/nginx.conf.template'), 'utf8');
  for (const [directive, directory] of [['client_body_temp_path', 'client_temp'], ['proxy_temp_path', 'proxy_temp'], ['fastcgi_temp_path', 'fastcgi_temp'], ['uwsgi_temp_path', 'uwsgi_temp'], ['scgi_temp_path', 'scgi_temp']]) {
    assert.ok(template.includes(`${directive} /tmp/${directory};`), directive);
  }
  assert.ok(template.includes('proxy_set_header X-UniFind-Client-IP $remote_addr;'));
  assert.ok(template.includes('proxy_set_header X-Request-ID $request_id;'));
  assert.ok(!template.includes('$http_x_unifind_client_ip') && !template.includes('$http_x_request_id'));
  assert.match(template, /log_format local_safe '[^']*\$uri[^']*';/);
  const log = template.match(/log_format local_safe '([^']*)';/)[1];
  for (const forbidden of ['$request_uri', '$request ', '$args', '$query_string', '$http_authorization', '$http_cookie', '$http_referer']) assert.ok(!log.includes(forbidden), forbidden);
  assert.ok(template.includes('access_log /dev/stdout local_safe;'));
  // Repeat at API location because its Cache-Control add_header resets inheritance.
  assert.equal(template.split('add_header X-Robots-Tag "noindex, nofollow, noarchive" always;').length - 1, 2);
});

test('isolated Nginx smoke with read-only root, no host ports and synthetic secret', { skip: !process.env.UNIFIND_NGINX_SMOKE_IMAGE }, async () => {
  const image = process.env.UNIFIND_NGINX_SMOKE_IMAGE;
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'uf-nginx-smoke-'));
  const name = `unifind-nginx-smoke-${randomBytes(8).toString('hex')}`;
  const env = { ...process.env };
  delete env.DOCKER_HOST; delete env.DOCKER_CONTEXT;
  try {
    const context = JSON.parse((await exec('docker', ['context', 'inspect'], { env, windowsHide: true })).stdout);
    assert.match(context[0]?.Endpoints?.docker?.Host || '', /^(unix:\/\/\/|npipe:\/\/)/, 'smoke requires local Docker only');
    const secret = path.join(tmp, 'proxy_secret');
    await writeFile(secret, `${'a'.repeat(64)}\n`, { mode: 0o444 });
    const command = [
      'set -eu',
      '/bin/sh /app/frontend-entrypoint.sh & pid=$!',
      'trap \'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true\' EXIT',
      'ready=false; for i in $(seq 1 50); do if wget -q -O /dev/null http://127.0.0.1:8080/; then ready=true; break; fi; sleep 0.2; done',
      '[ "$ready" = true ]',
      'nginx -t -c /tmp/nginx.conf',
      'for dir in client_temp proxy_temp fastcgi_temp uwsgi_temp scgi_temp; do test -d "/tmp/$dir"; done',
      'wget -S -O /tmp/page "http://127.0.0.1:8080/?private_smoke_query=must-not-log" 2>/tmp/headers',
      'grep -qi "X-Robots-Tag: noindex, nofollow, noarchive" /tmp/headers',
      'grep -q \'id="root"\' /tmp/page',
      'printf "nginx-readonly-smoke-ok\\n"',
    ].join('; ');
    const args = ['run', '--rm', '--name', name, '--label', 'org.unifind.portable.mode=packaging-smoke', '--label', `org.unifind.portable.test=${name}`, '--network', 'none', '--add-host', 'backend:127.0.0.1', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--pids-limit', '64', '--memory', '128m', '--cpus', '0.5', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m,uid=10001,gid=10001', '--mount', `type=bind,source=${path.join(root, 'infra/portable/nginx.conf.template')},target=/etc/unifind/nginx.conf.template,readonly`, '--mount', `type=bind,source=${path.join(root, 'infra/portable/frontend-entrypoint.sh')},target=/app/frontend-entrypoint.sh,readonly`, '--mount', `type=bind,source=${secret},target=/run/secrets/proxy_secret,readonly`, '--entrypoint', '/bin/sh', image, '-ec', command];
    const { stdout, stderr } = await exec('docker', args, { env, timeout: 60000, windowsHide: true });
    assert.match(stdout, /nginx-readonly-smoke-ok/);
    assert.ok(!stdout.includes('must-not-log') && !stderr.includes('must-not-log'), 'query leaked to container logs');
  } finally {
    // Only this random, explicitly-created packaging smoke container can be removed.
    // --rm normally already removed it; no app project/network/volume is touched.
    try {
      const [container] = JSON.parse((await exec('docker', ['inspect', name], { env, windowsHide: true })).stdout);
      const labels = container.Config?.Labels || {};
      if (labels['org.unifind.portable.mode'] === 'packaging-smoke' && labels['org.unifind.portable.test'] === name) await exec('docker', ['rm', '-f', container.Id], { env, windowsHide: true });
    } catch { /* already removed, or leave an unverified object untouched */ }
    await rm(tmp, { recursive: true, force: true });
  }
});
