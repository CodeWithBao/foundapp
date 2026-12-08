import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const PRODUCTION_WORKER_NAME = 'unifind-api-production';
export const REQUIRED_PRODUCTION_SECRETS = [
  'JWT_SECRET',
  'GEMINI_API_KEY',
  'RESEND_API_KEY',
  'PASSWORD_RESET_FROM_EMAIL',
];

export function validateWorkerSecretMetadata(metadata, workerName = PRODUCTION_WORKER_NAME) {
  if (workerName !== PRODUCTION_WORKER_NAME) throw new Error('unexpected Production Worker name');
  if (!Array.isArray(metadata)) throw new Error('Cloudflare secret metadata is unavailable');

  for (const name of REQUIRED_PRODUCTION_SECRETS) {
    const binding = metadata.find(secret => secret?.name === name);
    if (!binding || binding.type !== 'secret_text') {
      throw new Error(`Production Worker secret binding ${name} is missing or has the wrong type`);
    }
  }
  return { workerName, required: [...REQUIRED_PRODUCTION_SECRETS] };
}

async function main([metadataPath, workerName = PRODUCTION_WORKER_NAME]) {
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  validateWorkerSecretMetadata(metadata, workerName);
  console.log(`Production Worker secret bindings verified for ${workerName}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Production Worker secret verification failed: ${error.message}`);
    process.exitCode = 1;
  });
}
