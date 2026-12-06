import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
const DEPLOYMENT_ID = /^[0-9a-f-]{16,64}$/i;

export function assertSha(value, label = 'SHA') {
  if (!SHA.test(value ?? '')) throw new Error(`${label} must be a full lowercase commit SHA`);
  return value;
}

async function filesBelow(root, relative = '') {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = path.posix.join(relative.replaceAll('\\', '/'), entry.name);
    if (entry.isSymbolicLink()) throw new Error(`symbolic links are forbidden: ${child}`);
    if (entry.isDirectory()) files.push(...await filesBelow(root, child));
    else if (entry.isFile()) files.push(child);
    else throw new Error(`unsupported artifact entry: ${child}`);
  }
  return files.sort();
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

export async function generateRelease(root, sourceSha, generatedAt = new Date().toISOString()) {
  assertSha(sourceSha, 'source SHA');
  await mkdir(root, { recursive: true });
  const release = { schema: 1, source_sha: sourceSha, generated_at: generatedAt };
  await writeFile(path.join(root, 'release.json'), `${JSON.stringify(release, null, 2)}\n`);
  const names = (await filesBelow(root)).filter((name) => name !== 'SHA256SUMS');
  if (!names.includes('index.html') || !names.includes('release.json')) throw new Error('artifact must contain index.html and release.json');
  const lines = await Promise.all(names.map(async (name) => `${await sha256(path.join(root, name))}  ${name}`));
  await writeFile(path.join(root, 'SHA256SUMS'), `${lines.join('\n')}\n`);
  return release;
}

export async function validateArtifact(root, expectedSha) {
  assertSha(expectedSha, 'expected SHA');
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) throw new Error('artifact path is not a directory');
  const release = JSON.parse(await readFile(path.join(root, 'release.json'), 'utf8'));
  if (release.schema !== 1 || release.source_sha !== expectedSha || typeof release.generated_at !== 'string') {
    throw new Error('release.json provenance does not match the expected SHA');
  }
  const actualNames = await filesBelow(root);
  const sums = (await readFile(path.join(root, 'SHA256SUMS'), 'utf8')).trimEnd().split('\n');
  const expectedNames = actualNames.filter((name) => name !== 'SHA256SUMS');
  if (sums.length !== expectedNames.length) throw new Error('digest manifest entry count does not match artifact');
  for (let i = 0; i < sums.length; i += 1) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(sums[i]);
    if (!match || match[2] !== expectedNames[i]) throw new Error('digest manifest is malformed or unsorted');
    if (match[1] !== await sha256(path.join(root, match[2]))) throw new Error(`digest mismatch for ${match[2]}`);
  }
  return { release, manifest_sha256: await sha256(path.join(root, 'SHA256SUMS')) };
}

export function validateCloudflareProject(project, accountId) {
  if (project?.name !== 'unifind-dntu' || project?.production_branch !== 'main') throw new Error('Cloudflare target is not unifind-dntu/main');
  if (typeof accountId !== 'string' || !/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('Cloudflare account ID variable is missing or malformed');
  if (project.source != null) throw new Error('Cloudflare Pages Git integration or automatic source deployment must be disabled; direct upload requires no source');
  return true;
}

export function validateAttestation(value, expected = {}) {
  if (!value || value.schema !== 1) throw new Error('unsupported release attestation');
  assertSha(value.source_sha, 'attested source SHA');
  if (!DEPLOYMENT_ID.test(value.deployment_id ?? '')) throw new Error('attestation deployment ID is malformed');
  if (value.project !== 'unifind-dntu' || value.branch !== 'main') throw new Error('attestation target is not production');
  if (value.status !== 'healthy' || typeof value.verified_at !== 'string') throw new Error('attestation is not a healthy verified release');
  if (!/^[0-9a-f]{64}$/.test(value.manifest_sha256 ?? '')) throw new Error('attestation manifest digest is malformed');
  if (expected.sourceSha && value.source_sha !== expected.sourceSha) throw new Error('attestation source SHA is not the requested LKG');
  if (expected.repository && value.repository !== expected.repository) throw new Error('attestation repository does not match');
  return value;
}

async function main([command, ...args], env = process.env) {
  if (command === 'generate') return generateRelease(args[0], args[1]);
  if (command === 'validate') return validateArtifact(args[0], args[1]);
  if (command === 'validate-attestation') return validateAttestation(JSON.parse(await readFile(args[0], 'utf8')), { sourceSha: args[1], repository: env.GITHUB_REPOSITORY });
  throw new Error('usage: release.mjs generate|validate|validate-attestation ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((result) => console.log(JSON.stringify(result))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
