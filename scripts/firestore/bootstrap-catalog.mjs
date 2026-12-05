import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createSign } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { resolve, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const emulatorDatabase = 'projects/demo-unifind/databases/(default)';
const cloudDatabase = 'projects/unifind-dev/databases/(default)';
const seedFile = new URL('./catalog-seed.json', import.meta.url);
const kinds = {
  categories: { key: 'slug', text: ['name', 'slug', 'description', 'icon'] },
  locations: { key: 'code', text: ['name', 'code', 'description', 'building', 'map_key', 'image_url', 'photos'] },
};

const usage = `Usage: node scripts/firestore/bootstrap-catalog.mjs [--apply | --cloud-preview --project unifind-dev --apply | --help]
Without arguments, print fixture counts without network access or credentials.
--apply seeds only the demo-unifind emulator at FIRESTORE_EMULATOR_HOST=127.0.0.1:<port>.
Cloud apply requires all three explicit flags above, no FIRESTORE_EMULATOR_HOST, and GOOGLE_APPLICATION_CREDENTIALS pointing to an absolute service-account JSON file outside the workspace, with project_id unifind-dev. No ADC or other credentials are used.
Only categories and locations are seeded; existing documents are never updated or deleted.`;

const loadSeed = () => JSON.parse(readFileSync(seedFile, 'utf8'));

function emulatorBase(host) {
  const [, port] = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(host ?? '') ?? [];
  if (!port || host !== `127.0.0.1:${port}` || Number(port) > 65535) {
    throw new Error('Set FIRESTORE_EMULATOR_HOST to the literal 127.0.0.1:<port>. No cloud target is supported.');
  }
  return `http://127.0.0.1:${port}/v1/${emulatorDatabase}/documents`;
}

function seedWrites(seed, kind, { key, text }, database) {
  const ids = new Set();
  const keys = new Set();
  return seed[kind].map(({ id, ...row }) => {
    if (!Number.isSafeInteger(id) || id < 1 || ids.has(id) || !row.name || !row[key] || keys.has(row[key]) ||
        !text.every(field => typeof row[field] === 'string') || typeof row.is_active !== 'boolean') {
      throw new Error(`Invalid bootstrap fixture: ${kind}`);
    }
    ids.add(id);
    keys.add(row[key]);
    return {
      update: {
        name: `${database}/documents/${kind}/${id}`,
        // The Worker derives the numeric DTO id from the document name.
        fields: {
          ...Object.fromEntries(text.map(field => [field, { stringValue: row[field] }])),
          is_active: { booleanValue: row.is_active },
        },
      },
      currentDocument: { exists: false },
    };
  });
}

// Use a direct socket rather than an HTTP client that can inherit proxy settings or follow redirects.
function request(url, body, token = 'owner', transport = httpRequest, action = body === undefined ? 'list' : 'commit', form = false) {
  const options = {
    method: body === undefined ? 'GET' : 'POST',
    agent: false,
    signal: AbortSignal.timeout(15_000),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
  };
  return new Promise((resolve, reject) => {
    const req = transport(url, options, async response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error(`Firestore emulator ${action} failed (HTTP ${response.statusCode}).`));
        return;
      }
      try {
        response.setEncoding('utf8');
        let data = '';
        for await (const chunk of response) data += chunk;
        resolve(JSON.parse(data));
      } catch {
        reject(new Error(`Invalid Firestore emulator ${action} response.`));
      }
    });
    req.on('error', () => reject(new Error(`Could not contact Firestore emulator for ${action}.`)));
    req.end(body === undefined ? undefined : form ? body : JSON.stringify(body));
  });
}

export async function bootstrapCatalog(host) {
  return seedCatalog(emulatorDatabase, emulatorBase(host), request);
}

export async function seedCatalog(database, base, send) {
  const seed = loadSeed();
  const batches = Object.entries(kinds).map(([kind, spec]) => [kind, spec.key, seedWrites(seed, kind, spec, database)]);
  if (batches.reduce((count, [, , writes]) => count + writes.length, 0) > 500) {
    throw new Error('Catalog fixture exceeds the atomic commit limit.');
  }

  async function list(kind, key) {
    const docs = new Map();
    const prefix = `${database}/documents/${kind}/`;
    let pageToken;
    // Match the Worker's catalog read budget. Refuse partial preflight, even on a bad page token.
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ pageSize: '100', 'mask.fieldPaths': key });
      if (pageToken) query.set('pageToken', pageToken);
      const result = await send(`${base}/${kind}?${query}`);
      if (!result || typeof result !== 'object' || Array.isArray(result) ||
          (result.documents !== undefined && !Array.isArray(result.documents)) ||
          (result.nextPageToken !== undefined && typeof result.nextPageToken !== 'string')) {
        throw new Error(`Unexpected emulator response while listing ${kind}.`);
      }
      for (const doc of result.documents ?? []) {
        if (typeof doc?.name !== 'string' || !doc.name.startsWith(prefix) ||
            !doc.name.slice(prefix.length) || doc.name.slice(prefix.length).includes('/') || docs.has(doc.name)) {
          throw new Error(`Unexpected emulator document while listing ${kind}.`);
        }
        docs.set(doc.name, doc);
      }
      pageToken = result.nextPageToken;
      if (!pageToken) return docs;
    }
    throw new Error(`Unable to finish preflight for ${kind} within the catalog read budget.`);
  }

  const writes = [];
  const counts = {};
  for (const [kind, key, candidates] of batches) {
    const existing = await list(kind, key);
    const expectedByKey = new Map(candidates.map(({ update }) => [update.fields[key].stringValue, update.name]));
    for (const { name, fields } of existing.values()) {
      const expected = expectedByKey.get(fields?.[key]?.stringValue);
      if (expected && expected !== name) throw new Error(`Catalog identity conflict: a seeded ${kind} ${key} already belongs to a different document ID.`);
    }
    let missing = 0;
    for (const write of candidates) {
      const { name, fields } = write.update;
      if (existing.has(name)) {
        if (existing.get(name).fields?.[key]?.stringValue !== fields[key].stringValue) {
          throw new Error(`Catalog identity conflict: ${kind}/${name.split('/').at(-1)} does not have the expected ${key}.`);
        }
      } else {
        writes.push(write);
        missing++;
      }
    }
    counts[kind] = { created: missing, kept: candidates.length - missing };
  }

  // One atomic commit across both collections; even changes after preflight cannot overwrite a document.
  if (writes.length) await send(`${base}:commit`, { writes });
  return counts;
}

export function cloudCredentials(env) {
  if (env.FIRESTORE_EMULATOR_HOST !== undefined) throw new Error('Unset FIRESTORE_EMULATOR_HOST for cloud preview.');
  const path = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!path || !isAbsolute(path)) throw new Error('Cloud preview requires an absolute GOOGLE_APPLICATION_CREDENTIALS path.');
  const file = realpathSync(path);
  const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  const outside = relative(root, file);
  if (!outside || (!isAbsolute(outside) && outside !== '..' && !outside.startsWith(`..${sep}`))) throw new Error('Keep credentials outside the workspace.');
  const info = statSync(file);
  if (!info.isFile() || info.size > 65536) throw new Error('Invalid credential file.');
  const account = JSON.parse(readFileSync(file, 'utf8'));
  if (account.type !== 'service_account' || account.project_id !== 'unifind-dev' ||
      typeof account.client_email !== 'string' || !/^[a-z0-9][a-z0-9-]*@unifind-dev\.iam\.gserviceaccount\.com$/.test(account.client_email) ||
      typeof account.private_key !== 'string' || !account.private_key) throw new Error('Invalid unifind-dev service account.');
  return account;
}

export async function cloudAccessToken(account, scope = 'https://www.googleapis.com/auth/datastore') {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const assertion = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: account.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(assertion);
  const signed = `${assertion}.${signer.sign(account.private_key, 'base64url')}`;
  const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signed }).toString();
  const oauth = await request('https://oauth2.googleapis.com/token', body, null, httpsRequest, 'authentication', true);
  if (typeof oauth?.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(oauth.access_token)) throw new Error('Invalid authentication response.');
  return oauth.access_token;
}

async function cloudPreview(env) {
  const token = await cloudAccessToken(cloudCredentials(env));
  const send = (url, data) => request(url, data, token, httpsRequest);
  return seedCatalog(cloudDatabase, `https://firestore.googleapis.com/v1/${cloudDatabase}/documents`, send);
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
  } else if (!args.length) {
    const seed = loadSeed();
    console.log(`Dry run: ${seed.categories.length} categories and ${seed.locations.length} locations from ${seed.source}. No network requests made. Use --apply to seed a local emulator.`);
  } else if (args.length === 1 && args[0] === '--apply') {
    const counts = await bootstrapCatalog(process.env.FIRESTORE_EMULATOR_HOST);
    for (const [kind, { created, kept }] of Object.entries(counts)) console.log(`${kind}: ${created} created, ${kept} existing kept`);
  } else if (args.length === 4 && args[0] === '--cloud-preview' && args[1] === '--project' && args[2] === 'unifind-dev' && args[3] === '--apply') {
    const counts = await cloudPreview(process.env);
    for (const [kind, { created, kept }] of Object.entries(counts)) console.log(`${kind}: ${created} created, ${kept} existing kept`);
  } else {
    throw new Error(usage);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message.startsWith('Firestore emulator ') || error.message.startsWith('Catalog identity conflict') || error.message.startsWith('Unable to finish preflight') || error.message.startsWith('Unexpected emulator') || error.message === usage || error.message.includes('No cloud target is supported') ? error.message : 'Bootstrap failed. Check the target, credentials, and permissions; no secrets are displayed.');
    process.exitCode = 1;
  });
}
