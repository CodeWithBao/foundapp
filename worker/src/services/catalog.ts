import { field, HttpError } from '../http.ts';
import { CatalogRepository, type CatalogInput, type CatalogKind } from '../repositories/catalog.ts';

const maxImageLength = 700_000;
const maxPhotosLength = 1_100_000;
export const locationBodyLimit = 1_850_000;

function invalid() {
  return new HttpError(400, 'INVALID_REQUEST', 'Dữ liệu danh mục hoặc địa điểm không hợp lệ.');
}

function imageSource(value: unknown, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > maxImageLength) throw invalid();
  const src = value.trim();
  if (!src && !required) return '';
  if (/^data:image\/(?:jpeg|png|webp);base64,/.test(src)) {
    const payload = src.slice(src.indexOf(',') + 1);
    if (payload && payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return src;
  }
  // Campus assets and HTTPS links are displayed by the client; the Worker never fetches them.
  if (/^\/campus\/(?:[\w-]+\/)*[\w-]+\.(?:jpe?g|png|webp)$/i.test(src)) return src;
  if (src.length <= 2_048 && /^https:\/\//i.test(src) && !/[\u0000-\u0020\u007f\\]/.test(src)) {
    try {
      const url = new URL(src);
      if (url.protocol === 'https:' && !url.username && !url.password) return src;
    } catch {
      // Reject malformed URLs.
    }
  }
  throw invalid();
}

function locationPhotos(value: unknown) {
  if (typeof value !== 'string' || value.length > maxPhotosLength) throw invalid();
  if (!value.trim()) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || parsed.length > 12) throw invalid();
  const photos = parsed.map(photo => {
    if (!photo || typeof photo !== 'object' || Array.isArray(photo)) throw invalid();
    if (photo.is_cover !== undefined && typeof photo.is_cover !== 'boolean') throw invalid();
    return {
      id: field(photo.id, 100),
      url: imageSource(photo.url, true),
      caption: field(photo.caption, 500),
      is_cover: photo.is_cover ?? false,
    };
  });
  const result = JSON.stringify(photos);
  if (new TextEncoder().encode(result).length > maxPhotosLength) throw invalid();
  return result;
}

export function inputFor(kind: CatalogKind, body: Record<string, unknown>, creating: boolean): CatalogInput {
  const input: CatalogInput = {};
  const text = (key: 'name' | 'slug' | 'code' | 'icon' | 'building' | 'map_key', max: number, required = false) => {
    if (body[key] !== undefined || (creating && required)) input[key] = field(body[key], max, required);
  };
  text('name', 100, true);
  if (body.description !== undefined) {
    // The admin form uses a textarea; preserve line breaks while validating the rest.
    if (typeof body.description !== 'string') throw invalid();
    const description = body.description.trim().replace(/\r\n?/g, '\n');
    field(description.replace(/[\n\t]/g, ' '), 2_000);
    input.description = description;
  }
  if (kind === 'categories') {
    text('slug', 100, true);
    text('icon', 50);
  } else {
    text('code', 50, true);
    text('building', 100);
    text('map_key', 30);
    if (body.image_url !== undefined) input.image_url = imageSource(body.image_url);
    if (body.photos !== undefined) input.photos = locationPhotos(body.photos);
  }
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') throw invalid();
    input.is_active = body.is_active ? 1 : 0;
  }
  return input;
}

export class CatalogService {
  private readonly repo: CatalogRepository;
  private readonly kind: CatalogKind;
  readonly label: 'Category' | 'Location';

  constructor(db: D1Database, kind: CatalogKind) {
    this.repo = new CatalogRepository(db, kind);
    this.kind = kind;
    this.label = kind === 'categories' ? 'Category' : 'Location';
  }

  private found<T>(row: T | null) {
    if (row === null) throw new HttpError(404, 'NOT_FOUND', `${this.label} not found`);
    return row;
  }

  list() {
    return this.repo.list();
  }

  async get(id: number) {
    return this.found(await this.repo.get(id));
  }

  private async write<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/UNIQUE constraint failed/i.test(message)) {
        const key = this.kind === 'categories' ? 'slug' : 'code';
        throw new HttpError(409, 'CATALOG_CONFLICT', `${this.label} ${key} already exists`);
      }
      if (/FOREIGN KEY constraint failed/i.test(message)) {
        throw new HttpError(409, 'CATALOG_IN_USE', `${this.label} is referenced by existing items`);
      }
      throw error;
    }
  }

  create(body: Record<string, unknown>) {
    const input = inputFor(this.kind, body, true);
    return this.write(() => this.repo.create(input));
  }

  async update(id: number, body: Record<string, unknown>) {
    const input = inputFor(this.kind, body, false);
    return this.found(await this.write(() => this.repo.update(id, input)));
  }

  delete(id: number) {
    return this.write(() => this.repo.delete(id));
  }
}
