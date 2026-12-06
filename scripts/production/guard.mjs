import { pathToFileURL } from 'node:url';

const SHA_PATTERN = /^[0-9a-f]{40}$/;

function requireText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} is required`);
  }
  return value;
}

export function allowedActors(aiActor = '') {
  const actors = new Set(['CodeWithBao']);
  const configured = typeof aiActor === 'string' ? aiActor.trim() : '';
  if (configured) actors.add(configured);
  return actors;
}

export function validateProductionGate(input) {
  const repository = requireText(input.repository, 'repository');
  const ref = requireText(input.ref, 'ref');
  const workflowSha = requireText(input.workflowSha, 'workflow SHA');
  const candidateSha = requireText(input.candidateSha, 'candidate SHA');
  const actor = requireText(input.actor, 'actor');
  const triggeringActor = requireText(input.triggeringActor, 'triggering actor');

  if (repository !== 'CodeWithBao/foundapp') throw new Error('unexpected repository');
  if (ref !== 'refs/heads/main') throw new Error('production dispatch must target main');
  if (!SHA_PATTERN.test(candidateSha)) throw new Error('candidate SHA must be 40 lowercase hexadecimal characters');
  if (workflowSha !== candidateSha) throw new Error('candidate SHA must exactly match the workflow SHA');
  if (input.confirmation !== 'DEPLOY FOUNDAPP PRODUCTION') throw new Error('confirmation phrase does not match');

  const allowlist = allowedActors(input.aiActor);
  if (!allowlist.has(actor)) throw new Error(`actor ${actor} is not authorized`);
  if (!allowlist.has(triggeringActor)) throw new Error(`triggering actor ${triggeringActor} is not authorized`);

  const qualityRuns = Array.isArray(input.qualityRuns) ? input.qualityRuns : [];
  const qualityPassed = qualityRuns.some((run) =>
    run && run.name === 'Quality checks' && run.head_sha === candidateSha && run.status === 'completed' && run.conclusion === 'success'
  );
  if (!qualityPassed) throw new Error('a successful exact-SHA Quality checks run is required');

  const checkRuns = Array.isArray(input.checkRuns) ? input.checkRuns : [];
  const secretScanPassed = checkRuns.some((run) =>
    run && run.name === 'secret-scan' && run.head_sha === candidateSha && run.status === 'completed' && run.conclusion === 'success' && run.app?.slug === 'github-actions'
  );
  if (!secretScanPassed) throw new Error('a successful exact-SHA Secret scan check run is required');

  return { candidateSha, actors: [...allowlist] };
}

async function githubJson(url, token) {
  const response = await fetch(url, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!response.ok) throw new Error(`GitHub API request failed (${response.status})`);
  return response.json();
}

export async function runFromEnvironment(env = process.env) {
  const repository = requireText(env.GITHUB_REPOSITORY, 'GITHUB_REPOSITORY');
  const candidateSha = requireText(env.CANDIDATE_SHA, 'CANDIDATE_SHA');
  const token = requireText(env.GITHUB_TOKEN, 'GITHUB_TOKEN');
  const api = requireText(env.GITHUB_API_URL, 'GITHUB_API_URL');
  const encodedSha = encodeURIComponent(candidateSha);
  const [runs, checks] = await Promise.all([
    githubJson(`${api}/repos/${repository}/actions/runs?head_sha=${encodedSha}&status=completed&per_page=100`, token),
    githubJson(`${api}/repos/${repository}/commits/${encodedSha}/check-runs?per_page=100`, token),
  ]);

  return validateProductionGate({
    repository,
    ref: env.GITHUB_REF,
    workflowSha: env.GITHUB_SHA,
    candidateSha,
    confirmation: env.CONFIRMATION,
    actor: env.GITHUB_ACTOR,
    triggeringActor: env.GITHUB_TRIGGERING_ACTOR,
    aiActor: env.PRODUCTION_AI_ACTOR,
    qualityRuns: runs.workflow_runs,
    checkRuns: checks.check_runs,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFromEnvironment()
    .then(({ candidateSha }) => console.log(`Production preflight passed for ${candidateSha}`))
    .catch((error) => {
      console.error(`Production preflight denied: ${error.message}`);
      process.exitCode = 1;
    });
}
