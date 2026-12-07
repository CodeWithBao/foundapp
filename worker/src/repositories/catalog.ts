const catalogColumns = {
  categories: ['name', 'slug', 'description', 'icon', 'is_active'],
  locations: ['name', 'code', 'description', 'building', 'map_key', 'image_url', 'photos', 'is_active'],
} as const;

export type CatalogKind = keyof typeof catalogColumns;
type CatalogColumn = (typeof catalogColumns)[CatalogKind][number];
export type CatalogInput = Partial<Record<CatalogColumn, string | number>>;
type CatalogRow = { id: number } & Partial<Record<CatalogColumn, string | number | null>>;

export class CatalogRepository {
  private readonly db: D1Database;
  private readonly kind: CatalogKind;
  private readonly columns: readonly CatalogColumn[];
  private readonly projection: string;

  constructor(db: D1Database, kind: CatalogKind) {
    this.db = db;
    this.kind = kind;
    this.columns = catalogColumns[kind];
    this.projection = ['id', ...this.columns].join(', ');
  }

  private dto(row: CatalogRow) {
    // D1 returns SQLite booleans as integers and imported optional columns can be NULL.
    return Object.fromEntries([
      ['id', row.id],
      ...this.columns.map(key => [key, key === 'is_active' ? row[key] === 1 : row[key] ?? '']),
    ]);
  }

  async list() {
    const { results } = await this.db.prepare(`SELECT ${this.projection} FROM ${this.kind} ORDER BY id`).all<CatalogRow>();
    return results.map(row => this.dto(row));
  }

  async get(id: number) {
    const row = await this.db.prepare(`SELECT ${this.projection} FROM ${this.kind} WHERE id = ?`)
      .bind(id).first<CatalogRow>();
    return row && this.dto(row);
  }

  async create(input: CatalogInput) {
    const row = await this.db.prepare(`INSERT INTO ${this.kind} (${this.columns.join(', ')})
      VALUES (${this.columns.map(() => '?').join(', ')}) RETURNING ${this.projection}`)
      .bind(...this.columns.map(key => input[key] ?? (key === 'is_active' ? 1 : ''))).first<CatalogRow>();
    if (!row) throw new Error('Catalog insert returned no row');
    return this.dto(row);
  }

  async update(id: number, input: CatalogInput) {
    const changed = this.columns.filter(key => input[key] !== undefined);
    if (!changed.length) return this.get(id);
    const row = await this.db.prepare(`UPDATE ${this.kind}
      SET ${changed.map(key => `${key} = ?`).join(', ')} WHERE id = ? RETURNING ${this.projection}`)
      .bind(...changed.map(key => input[key]), id).first<CatalogRow>();
    return row && this.dto(row);
  }

  async delete(id: number) {
    await this.db.prepare(`DELETE FROM ${this.kind} WHERE id = ?`).bind(id).run();
  }
}
