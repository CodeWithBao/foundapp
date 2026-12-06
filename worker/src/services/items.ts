import { HttpError } from '../http.ts';
import { ItemsRepository, type ItemAccessRow, type ItemRow } from '../repositories/items.ts';
import type { Role } from '../security/permissions.ts';

export interface ItemActor {
  id: number;
  role: Role;
}

interface ItemUser {
  phone: string;
  email: string;
  student_id: string;
}

function staffOrAdmin(actor: ItemActor | null) {
  return actor?.role === 'STAFF' || actor?.role === 'ADMIN';
}

function isOwnerOrStaff(item: ItemAccessRow, actor: ItemActor | null) {
  return (actor !== null && actor.id === item.user_id) || staffOrAdmin(actor);
}

function visibleItem<T extends ItemAccessRow>(item: T | null, actor: ItemActor | null): T {
  if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Item not found');
  if (item.is_hidden === 1 && !isOwnerOrStaff(item, actor)) {
    throw new HttpError(403, 'FORBIDDEN', 'Access denied');
  }
  return item;
}

function maskPhone(phone: string) {
  if (!phone) return '';
  const clean = [...phone.replaceAll(' ', '')];
  if (clean.length < 2) return '***';
  if (clean.length < 7) return `${clean.slice(0, clean.length / 2).join('')}****`;
  return `${clean.slice(0, 4).join('')}****${clean.slice(-2).join('')}`;
}

function maskEmail(email: string) {
  if (!email) return '';
  const [name, domain, extra] = email.split('@');
  if (!name || !domain || extra !== undefined) return '***';
  const prefix = [...name];
  return `${prefix.slice(0, prefix.length <= 2 ? 1 : 2).join('')}***@${domain}`;
}

function itemDto(row: ItemRow, actor: ItemActor | null) {
  const { category_json, location_json, user_json, images_json, is_locked, is_hidden, ...item } = row;
  const user = JSON.parse(user_json) as ItemUser;
  if (!isOwnerOrStaff(row, actor)) {
    user.phone = maskPhone(user.phone);
    user.email = maskEmail(user.email);
    user.student_id = '';
  }
  const images: unknown[] = JSON.parse(images_json);
  return {
    ...item, is_locked: is_locked === 1, is_hidden: is_hidden === 1,
    category: JSON.parse(category_json), location: JSON.parse(location_json), user,
    ...(images.length ? { images } : {}),
  };
}

function intQuery(query: URLSearchParams, key: string, unsigned = false) {
  const value = query.get(key);
  if (!value) return 0;
  const parsed = Number(value);
  if (!(unsigned ? /^\d+$/ : /^[+-]?\d+$/).test(value) || !Number.isSafeInteger(parsed)) {
    throw new HttpError(400, 'INVALID_REQUEST', `Invalid ${key}`);
  }
  return parsed;
}

function requestNotFound() {
  return new HttpError(404, 'ITEM_REQUEST_NOT_FOUND', 'Item request not found');
}

export class ItemsService {
  private readonly repo: ItemsRepository;

  constructor(db: D1Database) {
    this.repo = new ItemsRepository(db);
  }

  async list(query: URLSearchParams, actor: ItemActor | null) {
    const text = (key: string) => query.get(key) ?? '';
    const page = intQuery(query, 'page');
    const limit = intQuery(query, 'limit');
    const search = text('search');
    if (search.includes('\0')) throw new HttpError(400, 'INVALID_REQUEST', 'Invalid search');
    const sort = text('sort') || 'newest';
    if (sort !== 'newest' && sort !== 'oldest' && sort !== 'views') {
      throw new HttpError(400, 'INVALID_REQUEST', 'Invalid sort');
    }
    const dateFrom = text('date_from');
    if (dateFrom && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(dateFrom)
      || !Number.isFinite(Date.parse(dateFrom)))) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Invalid date_from');
    }
    // Match Go's raw page/limit response fields and use fallback values only for the query.
    const pageSize = limit > 0 ? limit : 20;
    const offset = Math.min((Math.max(page, 1) - 1) * pageSize, Number.MAX_SAFE_INTEGER);
    const { rows, total } = await this.repo.list({
      status: text('status'), type: text('type'), search,
      categoryId: intQuery(query, 'category_id', true), locationId: intQuery(query, 'location_id', true),
      category: text('category'), location: text('location'), userId: intQuery(query, 'user_id', true),
      dateFrom, sort,
    }, pageSize, offset);
    return { items: rows.map(row => itemDto(row, actor)), total, page, limit };
  }

  async detail(id: number, actor: ItemActor | null) {
    return itemDto(visibleItem(await this.repo.detail(id, actor?.id ?? 0, staffOrAdmin(actor)), actor), actor);
  }

  // Write responses need the same projection as reads, but must not increment views.
  async snapshot(id: number, actor: ItemActor) {
    return itemDto(visibleItem(await this.repo.snapshot(id), actor), actor);
  }

  async owned(actor: ItemActor) {
    return (await this.repo.owned(actor.id)).map(row => itemDto(row, actor));
  }

  async byRequest(encodedKey: string, actor: ItemActor) {
    let key: string;
    try {
      key = decodeURIComponent(encodedKey).trim();
    } catch {
      throw requestNotFound();
    }
    if (!key || key.includes('\0') || new TextEncoder().encode(key).length > 64) throw requestNotFound();
    const row = await this.repo.byRequest(actor.id, key);
    if (!row) throw requestNotFound();
    return itemDto(row, actor);
  }

  async contact(id: number, actor: ItemActor) {
    const row = visibleItem(await this.repo.contact(id), actor);
    const phone = row.phone?.trim() ?? '';
    const email = row.email?.trim() ?? '';
    if (!phone && !email) {
      throw new HttpError(404, 'ITEM_CONTACT_NOT_FOUND', 'người đăng chưa cung cấp thông tin liên hệ');
    }
    return { phone, email };
  }
}
