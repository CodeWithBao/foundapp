import { importPKCS8, SignJWT } from 'jose';

const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const projectPattern = /^[a-z][a-z0-9-]{4,29}$/;
const segmentPattern = /^[A-Za-z0-9_-]{1,200}$/;

export type FirestoreValue = { stringValue: string } | { integerValue: string }
  | { booleanValue: boolean } | { timestampValue: string } | { nullValue: null }
  | { doubleValue: number } | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };
export type FirestoreDocument = { name: string; fields?: Record<string, FirestoreValue>; createTime?: string; updateTime?: string };
export type FirestoreWrite = { update: FirestoreDocument; currentDocument?: { exists: boolean } | { updateTime: string } }
  | { delete: string; currentDocument?: { exists: boolean } | { updateTime: string } };
const rangeOps = ['GREATER_THAN', 'LESS_THAN', 'GREATER_THAN_OR_EQUAL', 'LESS_THAN_OR_EQUAL'] as const;
type QueryFilter = { field: string; equal: Extract<FirestoreValue, { stringValue: string } | { integerValue: string } | { booleanValue: boolean }> }
  | { field: string; isNull: true }
  | { field: string; op: typeof rangeOps[number]; value: Extract<FirestoreValue, { integerValue: string } | { timestampValue: string } | { stringValue: string }> };
type QueryOptions = { transaction?: string; orderBy?: readonly { field: string; direction: 'ASCENDING' | 'DESCENDING' }[];
  startAfter?: readonly FirestoreValue[] };
const queryField = /^[a-z][a-z0-9_]{0,63}$/;

type Configuration = { projectId: string; serviceAccountEmail: string; privateKey: string; emulator?: never }
  | { projectId: string; emulator: string; serviceAccountEmail?: never; privateKey?: never };

export class FirestoreFailure extends Error {
  constructor(readonly status: number, readonly aborted = false, readonly phase: 'oauth' | 'database' = 'database') {
    super('Firestore request failed');
  }
}

export function createFirestore(config: Configuration, transport = fetch, { sharePendingToken = true } = {}) {
  if (!projectPattern.test(config.projectId)) throw new Error('Invalid Firestore project');
  if (config.emulator !== undefined) {
    if (!config.projectId.startsWith('demo-') || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(config.emulator)) {
      throw new Error('Firestore emulator requires a local demo project');
    }
  } else if (!/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(config.serviceAccountEmail)
    || !config.privateKey?.trim().startsWith(['-----BEGIN', ' PRIVATE KEY-----'].join(''))) {
    throw new Error('Invalid Firestore service account configuration');
  }
  const database = `projects/${config.projectId}/databases/(default)`;
  const base = `${config.emulator ?? 'https://firestore.googleapis.com'}/v1/${database}/documents`;
  let cached: { value: string; expires: number } | undefined;
  let pending: Promise<string> | undefined;

  async function token() {
    if (config.emulator !== undefined) return 'owner';
    const { privateKey, serviceAccountEmail } = config;
    if (cached && cached.expires > Date.now() + 60_000) return cached.value;
    const exchange = async () => {
      const key = await importPKCS8(privateKey.trim(), 'RS256');
      const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/datastore' })
        .setProtectedHeader({ alg: 'RS256' }).setIssuer(serviceAccountEmail)
        .setAudience(tokenEndpoint).setIssuedAt().setExpirationTime('5m').sign(key);
      const response = await transport(tokenEndpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      });
      if (!response.ok) throw new FirestoreFailure(response.status, false, 'oauth');
      const data = await response.json() as { access_token?: string; expires_in?: number; token_type?: string };
      if (typeof data.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(data.access_token)
        || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0
        || data.token_type?.toLowerCase() !== 'bearer') {
        throw new FirestoreFailure(502, false, 'oauth');
      }
      cached = { value: data.access_token, expires: Date.now() + Math.min(data.expires_in, 3600) * 1000 };
      return cached.value;
    };
    const exchangeSafely = () => exchange().catch(error => {
      if (error instanceof FirestoreFailure) throw error;
      throw new FirestoreFailure(503, false, 'oauth');
    });
    // Workers cannot await an in-flight fetch owned by a different request.
    if (!sharePendingToken) return exchangeSafely();
    return pending ??= exchangeSafely().finally(() => { pending = undefined; });
  }

  async function request<T>(path: string, body?: unknown, maxBytes?: number): Promise<T> {
    try {
      const credential = await token();
      const response = await transport(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
        signal: AbortSignal.timeout(config.emulator ? 15000 : 3000),
        headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) {
        if (response.status === 401 && cached?.value === credential) cached = undefined;
        const payload = response.status === 409 ? await response.json().catch(() => null) as { error?: { status?: string } } | null : null;
        throw new FirestoreFailure(response.status, payload?.error?.status === 'ABORTED');
      }
      if (maxBytes === undefined) return await response.json() as T;
      const reader = response.body?.getReader();
      if (!reader) throw new FirestoreFailure(502);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let data = '';
      let bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return JSON.parse(data + decoder.decode()) as T;
          bytes += value.byteLength;
          if (bytes > maxBytes) {
            void reader.cancel().catch(() => {});
            throw new FirestoreFailure(502);
          }
          data += decoder.decode(value, { stream: true });
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (error instanceof FirestoreFailure) throw error;
      throw new FirestoreFailure(503);
    }
  }

  function path(collection: string, id: string) {
    if (!segmentPattern.test(collection) || !segmentPattern.test(id)) throw new Error('Invalid Firestore document path');
    return `/${collection}/${id}`;
  }

  return {
    name: (collection: string, id: string) => `${database}/documents${path(collection, id)}`,
    async listPage(collection: string, pageSize: number, pageToken?: string, fieldPaths?: readonly string[]) {
      if (!segmentPattern.test(collection) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
        fieldPaths?.some(field => !queryField.test(field))) {
        throw new Error('Invalid Firestore page request');
      }
      const query = new URLSearchParams({ pageSize: String(pageSize) });
      if (pageToken) query.set('pageToken', pageToken);
      for (const fieldPath of fieldPaths ?? []) query.append('mask.fieldPaths', fieldPath);
      const result = await request<{ documents?: FirestoreDocument[]; nextPageToken?: string }>(`/${collection}?${query}`,
        undefined, fieldPaths?.length ? 2 * 1024 * 1024 : undefined);
      if (!result || typeof result !== 'object' || Array.isArray(result) || 'error' in result ||
        (result.documents !== undefined && (!Array.isArray(result.documents) || result.documents.length > pageSize)) ||
        (result.nextPageToken !== undefined && typeof result.nextPageToken !== 'string')) throw new FirestoreFailure(502);
      return { documents: result.documents ?? [], nextPageToken: result.nextPageToken };
    },
    // Bounded indexed queries, optionally under a write transaction. No offsets.
    async runQuery(collection: string, filters: readonly QueryFilter[], limit: number, { transaction, orderBy, startAfter }: QueryOptions = {}) {
      if (!segmentPattern.test(collection) || !Number.isInteger(limit) || limit < 1 || limit > 101
        || (!filters.length && !orderBy?.length) || filters.length > 8 || filters.some(({ field }) => !queryField.test(field))
        || (startAfter && (!orderBy || startAfter.length < 1 || startAfter.length > orderBy.length))
        || (orderBy && (orderBy.length > 4 || orderBy.some(({ field, direction }) =>
          (!queryField.test(field) && field !== '__name__') || (direction !== 'ASCENDING' && direction !== 'DESCENDING'))))) {
        throw new Error('Invalid Firestore structured query');
      }
      const clauses = filters.map(filter => {
        const field = { fieldPath: filter.field };
        if ('isNull' in filter) return { unaryFilter: { field, op: 'IS_NULL' } };
        if ('op' in filter) {
          if (!rangeOps.includes(filter.op)) throw new Error('Invalid Firestore range operation');
          return { fieldFilter: { field, op: filter.op, value: filter.value } };
        }
        return { fieldFilter: { field, op: 'EQUAL', value: filter.equal } };
      });
      const result = await request<unknown>(':runQuery', { transaction, structuredQuery: {
        from: [{ collectionId: collection }], limit,
        ...(clauses.length && { where: clauses.length === 1 ? clauses[0] : { compositeFilter: { op: 'AND', filters: clauses } } }),
        ...(orderBy?.length && { orderBy: orderBy.map(({ field, direction }) => ({ field: { fieldPath: field }, direction })) }),
        ...(startAfter && { startAt: { values: startAfter, before: false } }),
      } }, 2 * 1024 * 1024);
      if (!Array.isArray(result) || !result.length || result.length > limit + 1) throw new FirestoreFailure(502);
      const documents: FirestoreDocument[] = [];
      for (const row of result) {
        if (!row || typeof row !== 'object' || 'error' in row) throw new FirestoreFailure(502);
        if ('document' in row) {
          if (typeof row.document?.name !== 'string') throw new FirestoreFailure(502);
          documents.push(row.document);
        } else if (typeof row.readTime !== 'string' && row.done !== true) {
          throw new FirestoreFailure(502);
        }
      }
      if (documents.length > limit) throw new FirestoreFailure(502);
      return documents;
    },
    async count(collection: string, filters: readonly QueryFilter[], max: number, transaction: string) {
      if (!segmentPattern.test(collection) || !Number.isInteger(max) || max < 1 || max > 10_001 ||
        !transaction || filters.length > 8 || filters.some(filter => !queryField.test(filter.field) || 'op' in filter)) {
        throw new Error('Invalid Firestore count query');
      }
      const clauses = filters.map(filter => {
        const field = { fieldPath: filter.field };
        if ('isNull' in filter) return { unaryFilter: { field, op: 'IS_NULL' } };
        if (!('equal' in filter)) throw new Error('Invalid Firestore count filter');
        return { fieldFilter: { field, op: 'EQUAL', value: filter.equal } };
      });
      const rows = await request<unknown>(':runAggregationQuery', { transaction, structuredAggregationQuery: {
        structuredQuery: { from: [{ collectionId: collection }], limit: max,
          ...(clauses.length && { where: clauses.length === 1 ? clauses[0] : { compositeFilter: { op: 'AND', filters: clauses } } }) },
        aggregations: [{ alias: 'total', count: {} }],
      } }, 16_384);
      if (!Array.isArray(rows) || !rows.length || rows.length > 2) throw new FirestoreFailure(502);
      const results = rows.flatMap(row => {
        if (!row || typeof row !== 'object' || 'error' in row || typeof row.readTime !== 'string') throw new FirestoreFailure(502);
        return row.result ? [row.result.aggregateFields?.total?.integerValue] : [];
      });
      const [raw] = results, value = Number(raw);
      if (results.length !== 1 || typeof raw !== 'string' || !Number.isSafeInteger(value) || value < 0 || value > max || String(value) !== raw) {
        throw new FirestoreFailure(502);
      }
      return value;
    },
    async get(collection: string, id: string, transaction?: string) {
      try {
        const documentPath = path(collection, id);
        if (!transaction) return await request<FirestoreDocument>(documentPath);
        const rows = await request<Array<{ found?: FirestoreDocument; missing?: string }>>(':batchGet', {
          documents: [`${database}/documents${documentPath}`], transaction,
        });
        if (rows.length !== 1 || (!rows[0]?.found && !rows[0]?.missing)) throw new FirestoreFailure(502);
        return rows[0].found ?? null;
      } catch (error) {
        if (error instanceof FirestoreFailure && error.phase === 'database' && error.status === 404) return null;
        throw error;
      }
    },
    async getMany(collection: string, ids: readonly string[], transaction?: string) {
      if (!segmentPattern.test(collection) || ids.length > 100 || new Set(ids).size !== ids.length) {
        throw new Error('Invalid Firestore batch read');
      }
      const names = ids.map(id => `${database}/documents${path(collection, id)}`);
      const documents: (FirestoreDocument | null)[] = [];
      // batchGet returns out of order; keep the request order and account for
      // each requested name exactly once, including explicitly missing rows.
      for (let i = 0; i < names.length; i += 20) {
        const batch = names.slice(i, i + 20);
        const expected = new Set(batch);
        const rows = await request<unknown>(':batchGet', { documents: batch, transaction }, 8 * 1024 * 1024);
        if (!Array.isArray(rows) || rows.length !== batch.length) throw new FirestoreFailure(502);
        const results = new Map<string, FirestoreDocument | null>();
        for (const row of rows) {
          if (!row || typeof row !== 'object' || 'error' in row || ('found' in row) === ('missing' in row)) {
            throw new FirestoreFailure(502);
          }
          const name = row.found?.name ?? row.missing;
          if (typeof name !== 'string' || !expected.delete(name)) throw new FirestoreFailure(502);
          results.set(name, row.found ?? null);
        }
        for (const name of batch) documents.push(results.get(name)!);
      }
      return documents;
    },
    // Callbacks only read and prepare writes; they may run more than once.
    async transact<T>(prepare: (transaction: string) => Promise<{ result: T; writes: FirestoreWrite[] }>) {
      let retryTransaction: string | undefined;
      for (let attempt = 0; ; attempt++) {
        let transaction: string | undefined;
        try {
          ({ transaction } = await request<{ transaction: string }>(':beginTransaction', retryTransaction
            ? { options: { readWrite: { retryTransaction } } } : {}));
          const { result, writes } = await prepare(transaction);
          await request(':commit', { transaction, writes });
          return result;
        } catch (error) {
          if (transaction) await request(':rollback', { transaction }).catch(() => {});
          if (!(error instanceof FirestoreFailure) || !error.aborted || attempt === 2) throw error;
          retryTransaction = transaction;
          const backoff = 80 * 2 ** attempt;
          await new Promise(resolve => setTimeout(resolve, backoff + Math.random() * backoff));
        }
      }
    },
  };
}
