import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function gateDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../worker/media-migrations/0002_preview_gate.sql', import.meta.url), 'utf8'));
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      return { bind(...values) {
        return {
          first: async () => statement.get(...values) ?? null,
          run: async () => statement.run(...values),
          execute: () => ({ results: statement.all(...values) }),
        };
      } };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
