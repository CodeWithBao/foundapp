import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createController, ensureDocker } from './failover.mjs';
import { privateFile } from './secret-store.mjs';

export function requireNode(version = process.versions.node) {
  if (Number(version.split('.')[0]) < 24) throw new Error('UniFind requires Node.js24 LTS or newer. Install Node.js24 yourself, then retry; no software is installed automatically.');
}
export function defaultHome(mode, platform = process.platform, env = process.env) {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), mode === 'failover-staging' ? 'UniFindFailover/staging' : 'UniFindLocal');
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'unifind', mode);
}
export function parseArgs(argv) {
  const options = { action: argv[0] || 'status', mode: 'full-local' };
  if (!['setup', 'build', 'start', 'stop', 'status', 'keep', 'help', '--help'].includes(options.action)) throw new Error('Expected setup|build|start|stop|status');
  const valued = new Set(['mode', 'home', 'port', 'bind', 'platforms', 'config']);
  const flags = new Set(['allow-lan', 'multiarch', 'secrets-stdin']);
  const seen = new Set();
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || seen.has(key) || (!valued.has(key) && !flags.has(key))) throw new Error('Unknown or duplicate CLI option');
    seen.add(key);
    if (flags.has(key)) options[key] = true;
    else { if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Missing option value'); options[key] = argv[++i]; }
  }
  if (!['full-local', 'failover-staging'].includes(options.mode)) throw new Error('Production is blocked; mode must be full-local or failover-staging');
  if (options.action === 'keep' && options.mode !== 'failover-staging') throw new Error('Keeper is failover-staging only');
  if (options.port !== undefined) { if (!/^\d+$/.test(options.port) || +options.port < 1024 || +options.port > 65535) throw new Error('Port must be1024..65535'); options.port = +options.port; }
  if (options.platforms) { options.platforms = options.platforms.split(','); if (options.platforms.some(p => !['linux/amd64', 'linux/arm64'].includes(p))) throw new Error('Only linux/amd64 and linux/arm64 container targets supported'); }
  options.home = path.resolve(options.home || defaultHome(options.mode));
  return options;
}
export async function main(argv = process.argv.slice(2), { output = console.log, localLoader = () => import('./full-local.mjs'), controllerFactory = createController, dockerReady = () => ensureDocker({ startDesktop: true }), readStdin = async () => { let text = ''; for await (const chunk of process.stdin) { text += chunk; if (text.length > 65536) throw new Error('Secret input too large'); } return text; } } = {}) {
  requireNode(); const args = parseArgs(argv);
  if (['help', '--help'].includes(args.action)) { output('UniFind Node24 CLI: setup|build|start|stop|status --mode full-local|failover-staging [--home <outside-repo-private-directory>]\nSetup full-local: [--port 5173 --bind 127.0.0.1 --allow-lan]\nBuild: [--platforms linux/amd64[,linux/arm64] --multiarch]\nSetup failover: [--config <public-config.json>] [--secrets-stdin (Windows only)]\nProduction is blocked. No global installation, policy changes or database deletion.'); return 0; }
  let result;
  if (args.mode === 'full-local') {
    if (args.config || args['secrets-stdin'] || args.action === 'keep') throw new Error('Failover-only options cannot be used for full-local');
    const module = await localLoader();
    const fn = module[`${args.action}FullLocal`]; if (typeof fn !== 'function') throw new Error('Full-local module contract unavailable');
    const options = { home: args.home };
    if (args.action === 'setup') Object.assign(options, { port: args.port ?? 5173, bind: args.bind ?? '127.0.0.1', allowLan: !!args['allow-lan'] });
    if (args.action === 'build') Object.assign(options, { platforms: args.platforms ?? ['linux/amd64'], multiarch: !!args.multiarch });
    if (['setup', 'build', 'start'].includes(args.action)) await dockerReady();
    result = await fn(options);
  } else {
    if (args.port || args.bind || args['allow-lan'] || args.multiarch) throw new Error('Full-local-only option used for failover');
    const controller = controllerFactory({ home: args.home });
    const options = {};
    if (args.config || args['secrets-stdin']) {
      if (args.action !== 'setup') throw new Error('Provisioning input allowed only for setup');
      if (args.config) { await privateFile(path.resolve(args.config)); options.config = JSON.parse(await fs.readFile(path.resolve(args.config), 'utf8')); }
      if (args['secrets-stdin']) options.secrets = JSON.parse(await readStdin());
    }
    if (args.platforms) options.platforms = args.platforms;
    result = await controller[args.action](options);
  }
  if (result !== undefined) output(JSON.stringify(result, null, 2));
  return result?.state === 'Unknown' ? 2 : 0;
}
// Pure import: only direct invocation can run subprocesses/network or read profiles.
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => { process.exitCode = code; }).catch(() => { console.error('UniFind operation failed safely. Check Node24, private profile permissions, explicit enrollment expiry, immutable build and local Docker. No READY or safe-stop confirmation is implied. Run with help for usage; raw errors suppressed to protect credentials.'); process.exitCode = 1; });
}
