// Offline validation only. This file intentionally has no deploy/up action.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { root } from './lab.mjs';
const e = process.env;
if (e.FAILOVER_RELEASE_APPROVED !== 'true' || e.FAILOVER_TUNNEL_ACCESS_VERIFIED !== 'true' || !e.FAILOVER_ACCESS_POLICY_REFERENCE) throw new Error('BLOCKED: release approval and verified named tunnel/Access policy required');
const hostname = e.FAILOVER_TUNNEL_HOSTNAME;
if (!hostname || !/^[a-z0-9.-]+$/.test(hostname) || hostname.endsWith('.trycloudflare.com')) throw new Error('Stable named hostname required; quick tunnels forbidden');
for (const name of ['FAILOVER_BACKEND_IMAGE', 'FAILOVER_TUNNEL_IMAGE']) if (!/@sha256:[a-f0-9]{64}$/.test(e[name] || '')) throw new Error('Immutable reviewed images required');
const dir = path.resolve(e.FAILOVER_LIVE_PRIVATE_DIR || root);
if (dir.toLowerCase() === root.toLowerCase() || dir.toLowerCase().startsWith(root.toLowerCase() + path.sep)) throw new Error('External approved secret directory required');
for (const name of ['database_url', 'jwt_secret', 'proxy_secret', 'tunnel_token']) {
 const f = path.join(dir, name);
 if (!existsSync(f) || !readFileSync(f, 'utf8').trim()) throw new Error('Required external secret missing');
}
const db = readFileSync(path.join(dir, 'database_url'), 'utf8').trim();
const url = new URL(db);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || ['localhost', '127.0.0.1', 'db'].includes(url.hostname) || !['verify-full', 'require'].includes(url.searchParams.get('sslmode'))) throw new Error('Approved central PostgreSQL TLS URL required; no local fallback');
console.log('Offline prerequisites validated only; no deployment performed. Verify named ingress targets http://secondary:8080 and Access service-token allowlist before release.');
