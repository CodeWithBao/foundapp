import { Client, types as pgTypes } from 'pg';

export interface HyperdriveBinding {
  connectionString: string;
}

export interface PostgresRuntimeOptions {
  connectionTimeoutMillis?: number;
  statementTimeoutMillis?: number;
  lockTimeoutMillis?: number;
}

export interface PostgresClient {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
  connect(): Promise<void>;
  end(): Promise<void>;
}

type ClientFactory = (config: {
  connectionString: string;
  connectionTimeoutMillis: number;
  statement_timeout: number;
  query_timeout: number;
}) => PostgresClient;

// PostgreSQL INT8 is returned as a string by pg. Domain IDs and epoch values
// must be safe JS numbers for strict ownership, RBAC and session comparisons.
// Scope this parser to the Worker client; never silently round an unsafe ID.
function parseSafeInt8(value: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError('PostgreSQL integer outside safe range');
  return parsed;
}
const defaultClientFactory: ClientFactory = config => new Client({
  ...config,
  types: {
    getTypeParser: (oid: number, format?: 'text' | 'binary') =>
      format === 'binary' ? pgTypes.getTypeParser(oid, 'binary')
        : oid === 20 ? parseSafeInt8 : pgTypes.getTypeParser(oid, 'text'),
  },
}) as unknown as PostgresClient;

export class PostgresDatabase {
  constructor(
    private readonly client: PostgresClient,
    private readonly options: Required<PostgresRuntimeOptions>,
  ) {}

  async query<T = Record<string, unknown>>(text: string, values: unknown[] = []) {
    return this.client.query<T>(text, values);
  }

  async transaction<T>(work: (db: PostgresDatabase) => Promise<T>) {
    await this.client.query('BEGIN');
    try {
      await this.client.query(`SET LOCAL statement_timeout = ${this.options.statementTimeoutMillis}`);
      await this.client.query(`SET LOCAL lock_timeout = ${this.options.lockTimeoutMillis}`);
      const result = await work(this);
      await this.client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await this.client.query('ROLLBACK');
      } catch {
        // Preserve the original database error; rollback is best effort.
      }
      throw error;
    }
  }
}

export async function withPostgres<T>(
  binding: HyperdriveBinding | undefined,
  work: (db: PostgresDatabase) => Promise<T>,
  options: PostgresRuntimeOptions = {},
  createClient: ClientFactory = defaultClientFactory,
) {
  if (!binding?.connectionString) throw new Error('HYPERDRIVE binding is required for PostgreSQL storage');
  const resolved = {
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 3_000,
    statementTimeoutMillis: options.statementTimeoutMillis ?? 5_000,
    lockTimeoutMillis: options.lockTimeoutMillis ?? 2_000,
  };
  const client = createClient({
    connectionString: binding.connectionString,
    connectionTimeoutMillis: resolved.connectionTimeoutMillis,
    statement_timeout: resolved.statementTimeoutMillis,
    query_timeout: resolved.statementTimeoutMillis,
  });
  await client.connect();
  try {
    return await work(new PostgresDatabase(client, resolved));
  } finally {
    await client.end();
  }
}
