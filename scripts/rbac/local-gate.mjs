import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdir, writeFile, open } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// Creates a NEW loopback-only database. Never reads project .env or existing DBs.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const run = String(Date.now())
const output = resolve(root, 'test-results', 'admin-rbac', run)
await mkdir(output, { recursive: true })
const name = `unifind-rbac-test-${run}`
const password = randomBytes(32).toString('hex')
const jwtSecret = randomBytes(48).toString('hex')
function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, { cwd: root, encoding: 'utf8', ...options })
  if (result.status !== 0) throw new Error(`${executable} failed: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}
// Never attach this gate to another process already serving these ports.
for (const port of [8080, 8081]) {
  await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', () => reject(new Error(`Port ${port} is occupied; stop only the intended local test process first`)))
    probe.listen(port, '127.0.0.1', () => probe.close(resolve))
  })
}
command('docker', ['image', 'inspect', 'postgres:16-alpine'])
command('docker', ['run', '-d', '--name', name, '--label', 'unifind.purpose=rbac-isolated-test', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_DB=rbac_test', '-e', 'POSTGRES_USER=rbac_test', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:16-alpine'])
const portOutput = command('docker', ['port', name, '5432/tcp'])
const port = portOutput.match(/127\.0\.0\.1:(\d+)/)?.[1]
if (!port) throw new Error('Test database must be published to loopback only')
for (let i = 0; i < 60; i++) {
  const probe = spawnSync('docker', ['exec', name, 'pg_isready', '-U', 'rbac_test', '-d', 'rbac_test'], { encoding: 'utf8' })
  if (probe.status === 0) break
  if (i === 59) throw new Error('Isolated PostgreSQL did not become ready')
  await new Promise(r => setTimeout(r, 500))
}
const databaseURL = `postgres://rbac_test:${password}@127.0.0.1:${port}/rbac_test?sslmode=disable`
const env = { ...process.env, DATABASE_URL: databaseURL, DB_DRIVER: 'postgres', JWT_SECRET: jwtSecret, GIN_MODE: 'debug', HA_MODE: 'true', DB_AUTO_MIGRATE: 'true', DB_SEED: 'false', DEV_SEED_DEMO_DATA: 'false', ALLOW_SQLITE_FALLBACK: 'false', PROXY_SECURITY_ENABLED: 'false', GOOGLE_CLIENT_ID: '', RESET_SMTP_HOST: '', RESET_SMTP_PORT: '', RESET_SMTP_USER: '', RESET_SMTP_PASSWORD: '', RESET_SMTP_FROM: '', RESET_PUBLIC_URL: '' }
const executable = resolve(output, process.platform === 'win32' ? 'rbac-server.exe' : 'rbac-server')
command('go', ['build', '-o', executable, './cmd/server'], { cwd: resolve(root, 'backend'), env })
command('go', ['test', './internal/admin', './internal/database', '-count=1'], { cwd: resolve(root, 'backend'), env: { ...env, RBAC_TEST_POSTGRES_DSN: databaseURL } })
const processes = []
for (const [label, portNumber] of [['a', 8080], ['b', 8081]]) {
  const log = await open(resolve(output, `server-${label}.log`), 'a')
  const child = spawn(executable, [], { cwd: output, env: { ...env, PORT: String(portNumber), DB_AUTO_MIGRATE: label === 'a' ? 'true' : 'false' }, stdio: ['ignore', log.fd, log.fd], windowsHide: true })
  await log.close()
  processes.push({ label, port: portNumber, pid: child.pid, child })
  let ready = false
  for (let i = 0; i < 90; i++) {
    if (child.exitCode !== null) throw new Error(`Server ${label} exited; see local log`)
    try { const r = await fetch(`http://127.0.0.1:${portNumber}/ready`); if (r.ok) { ready = true; break } } catch {}
    await new Promise(r => setTimeout(r, 500))
  }
  if (!ready) throw new Error(`Server ${label} not ready; see local log`)
  if (label === 'a') command('go', ['run', './cmd/rbac-fixtures'], { cwd: resolve(root, 'backend'), env })
}
// This file is local-only and ignored. It contains only ephemeral test credentials.
await writeFile(resolve(output, 'runtime.json'), JSON.stringify({ container: name, databaseURL, jwtSecret, servers: processes.map(({ child, ...item }) => item) }, null, 2))
await writeFile(resolve(root, '.local-5173', 'rbac-current.json'), JSON.stringify({ output, container: name, servers: processes.map(({ child, ...item }) => item) }, null, 2))
console.log(`Isolated account gate ready. Local fixture login: rbac-admin@test.invalid / Rbac-local-test!2026`)
console.log(`Artifacts: ${output}`)
console.log(`Container retained (no database deletion): ${name}`)
console.log('Both application backends use the same new PostgreSQL database. Press Ctrl+C to stop these application processes.')
process.on('SIGINT', () => { for (const p of processes) p.child.kill(); process.exit(0) })
process.on('SIGTERM', () => { for (const p of processes) p.child.kill(); process.exit(0) })
await new Promise(() => {})
