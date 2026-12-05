import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export function outsideRepo(value) {
  const full = path.resolve(value);
  const relative = path.relative(REPO, full);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Private home must be outside repository');
  return full;
}
export async function rejectLinks(full) {
  let current = path.resolve(full);
  while (true) {
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symbolic links/reparse paths are prohibited'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
}
// All subprocess output is captured; failures never include the command output or stdin.
export function captured(command, args, { input, env = process.env, timeout = 120000, cwd = REPO } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, cwd });
    let out = '', size = 0, done = false;
    const finish = (error, value) => { if (done) return; done = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Captured operation timed out; result unknown')); }, timeout);
    child.stdout.on('data', data => { size += data.length; if (size > 4 * 1024 * 1024) { child.kill(); finish(new Error('Captured output too large')); } else out += data; });
    child.stderr.resume(); child.on('error', () => finish(new Error('Required executable unavailable')));
    child.stdin.on('error', () => {});
    child.on('close', code => finish(code === 0 ? null : new Error('Captured operation failed; details suppressed'), out.trim()));
    child.stdin.end(input ?? '');
  });
}
export async function windowsAdapter(operation, home, secrets, run = captured) {
  // Script is constant, paths/data travel only over captured stdin, never argv or logs.
  const common = path.join(REPO, 'scripts/failover/windows/Common.ps1');
  const script = `$ErrorActionPreference='Stop'; [Console]::InputEncoding=New-Object Text.UTF8Encoding($false); [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false); try { $r=[Console]::In.ReadToEnd()|ConvertFrom-Json; . $r.common; if($r.operation -eq 'private'){ Private-Directory $r.home } elseif($r.operation -eq 'check'){ $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $r.home; foreach($rule in $acl.Access){ if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -ne $sid){ throw 'Private ACL required' } } } elseif($r.operation -eq 'read'){ $c=@{Home=$r.home}; $s=Load-Secrets $c; [Console]::Out.Write(($s|ConvertTo-Json -Compress)) } elseif($r.operation -eq 'write'){ Private-Directory $r.home; Add-Type -AssemblyName System.Security; $p=[Text.Encoding]::UTF8.GetBytes(($r.secrets|ConvertTo-Json -Compress)); try { $b=[Security.Cryptography.ProtectedData]::Protect($p,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [IO.File]::WriteAllBytes((Join-Path $r.home 'secrets.dpapi'),$b) } finally { [Array]::Clear($p,0,$p.Length) } } else { throw 'Invalid adapter operation' } } catch { [Console]::Error.Write('Private store operation failed'); exit 1 }`;
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { input: JSON.stringify({ operation, home, secrets, common }) });
}
export async function privateHome(value, { create = false, platform = process.platform, adapter = windowsAdapter } = {}) {
  const home = outsideRepo(value); await rejectLinks(home);
  if (create) {
    if (platform === 'win32') await adapter('private', home);
    else await fs.mkdir(home, { recursive: true, mode: 0o700 });
  }
  const stat = await fs.lstat(home);
  if (!stat.isDirectory()) throw new Error('Private home is not a directory');
  if (platform === 'win32') await adapter('check', home);
  if (platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700)) throw new Error('Private home must be owned by you with mode 0700');
  return home;
}
export async function privateFile(file, { platform = process.platform } = {}) {
  outsideRepo(file); await rejectLinks(file);
  const stat = await fs.lstat(file);
  if (platform === 'win32') await windowsAdapter('check', file);
  if (!stat.isFile() || stat.nlink !== 1 || (platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600))) throw new Error('Private file must be unlinked, owned by you, mode 0600');
  return file;
}
export async function readPrivateJSON(home, name) { const file = path.join(home, name); await privateFile(file); return JSON.parse(await fs.readFile(file, 'utf8')); }
export async function writePrivateJSON(home, name, value) {
  await privateHome(home); const target = path.join(home, name); await rejectLinks(target);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  try { await fs.writeFile(tmp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 }); await fs.rename(tmp, target); }
  finally { await fs.rm(tmp, { force: true }); }
}
export function validateSecrets(s) {
  for (const key of ['DatabaseUrl', 'JwtSecret', 'ProxySecret', 'DeviceToken']) if (typeof s[key] !== 'string' || !s[key] || /[\r\n\0]/.test(s[key])) throw new Error('Required secret missing or multiline');
  if (s.JwtSecret.length < 32 || s.ProxySecret.length < 32) throw new Error('Shared keys must contain at least 32 characters');
  const db = new URL(s.DatabaseUrl), modes = [...db.searchParams].filter(([k]) => k.toLowerCase() === 'sslmode');
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !db.hostname || db.hash || modes.length !== 1 || modes[0][1] !== 'verify-full') throw new Error('PostgreSQL requires exactly one sslmode=verify-full');
  if (s.TunnelToken !== undefined && (typeof s.TunnelToken !== 'string' || /[\r\n\0]/.test(s.TunnelToken))) throw new Error('Invalid tunnel token');
  return s;
}
export async function loadSecrets(home, { platform = process.platform, adapter = windowsAdapter } = {}) {
  await privateHome(home, { platform, adapter });
  if (platform === 'win32') { await privateFile(path.join(home, 'secrets.dpapi'), { platform }); return validateSecrets(JSON.parse(await adapter('read', home))); }
  return validateSecrets(await readPrivateJSON(home, 'secrets.json'));
}
