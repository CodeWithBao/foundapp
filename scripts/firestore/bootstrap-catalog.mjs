import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const database = 'projects/demo-unifind/databases/(default)';
const seedFile = new URL('./catalog-seed.json', import.meta.url);
const kinds = {
  categories: { key: 'slug', text: ['name', 'slug', 'description', 'icon'] },
  locations: { key: 'code', text: ['name', 'code', 'description', 'building', 'map_key', 'image_url', 'photos'] },
};

const usage = `Usage: node scripts/firestore/bootstrap-catalog.mjs [--apply|--help]
Without --apply, print the fixture counts without contacting Firestore.
To apply, set FIRESTORE_EMULATOR_HOST to the literal 127.0.0.1:<port> (normally 8085).
Only the demo-unifind emulator's categories and locations are seeded. Existing documents are never updated or deleted.`;

const loadSeed = () => JSON.parse(readFileSync(seedFile, 'utf8'));

function emulatorBase(host) {
  const [, port] = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(host ?? '') ?? [];
  if (!port || host !== `127.0.0.1:${port}` || Number(port) > 65535) {
    throw new Error('Set FIRESTORE_EMULATOR_HOST to the literal 127.0.0.1:<port>. No cloud target is supported.');
  }
  return `http://127.0.0.1:${port}/v1/${database}/documents`;
}

function seedWrites(seed, kind, { key, text }) {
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
function request(url, body) {
  const action = body === undefined ? 'list' : 'commit';
  const options = {
    method: body === undefined ? 'GET' : 'POST',
    agent: false,
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, options, async response => {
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
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export async function bootstrapCatalog(host) {
  const base = emulatorBase(host);
  const seed = loadSeed();
  const batches = Object.entries(kinds).map(([kind, spec]) => [kind, spec.key, seedWrites(seed, kind, spec)]);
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
      const result = await request(`${base}/${kind}?${query}`);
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
  if (writes.length) await request(`${base}:commit`, { writes });
  return counts;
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
  } else {
    throw new Error(usage);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
