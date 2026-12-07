import { HttpError, failure, identifier, success } from '../http.ts';
import { PostgresDatabase } from '../repositories/postgres.ts';
import { verifyPostgresToken, type PostgresAuthEnv } from '../services/postgres-auth.ts';

type Item = { id: number; title: string; type: string; category_id: number; location_id: number; date: string; description: string; color: string; brand: string; distinct_features: string; image_fingerprint: string };
const columns = 'id, title, type, category_id, location_id, date, description, color, brand, distinct_features, image_fingerprint';

async function actor(request: Request, db: PostgresDatabase, env: PostgresAuthEnv) {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith('Bearer ')) throw new HttpError(401, 'INVALID_SESSION', 'Thiếu phiên đăng nhập.');
  return verifyPostgresToken(db, header.slice(7).trim(), env);
}
function tokens(value: string) { return new Set(value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').split(/[^a-z0-9]+/).filter(token => token.length >= 2 && !['toi', 'bi', 'mat', 'nhat', 'duoc', 'do', 'mot', 'cai', 'tai', 'o', 'va', 'co', 'la'].includes(token))); }
function score(lost: Item, found: Item) {
  const reasons: string[] = [];
  const breakdown = { category: 0, text: 0, image: 0, location: 0, date: 0, color: 0, brand: 0, total: 0 };
  if (lost.category_id && lost.category_id === found.category_id) { breakdown.category = 20; reasons.push('Cùng danh mục vật phẩm'); }
  const a = tokens([lost.title, lost.description, lost.distinct_features, lost.color, lost.brand].join(' '));
  const b = tokens([found.title, found.description, found.distinct_features, found.color, found.brand].join(' '));
  let common = 0; for (const token of a) if (b.has(token)) common++;
  const text = a.size && b.size ? (2 * common) / (a.size + b.size) : 0;
  breakdown.text = Math.round(text * 25 * 10) / 10;
  if (text >= 0.55) reasons.push('Tên, mô tả và đặc điểm nhận dạng rất giống'); else if (text >= 0.25) reasons.push('Có nhiều từ khóa mô tả trùng nhau');
  if (lost.image_fingerprint && lost.image_fingerprint === found.image_fingerprint && lost.image_fingerprint.length >= 16) { breakdown.image = 25; reasons.push('Hình ảnh có độ tương đồng cao'); }
  if (lost.location_id && lost.location_id === found.location_id) { breakdown.location = 10; reasons.push('Cùng khu vực trong trường'); }
  if (lost.date && found.date) { const days = Math.abs(Date.parse(lost.date) - Date.parse(found.date)) / 86_400_000; breakdown.date = days <= 1 ? 10 : days <= 3 ? 8 : days <= 7 ? 5 : days <= 14 ? 2 : 0; if (breakdown.date >= 7) reasons.push('Thời điểm mất và nhặt được gần nhau'); }
  const meaningful = (x: string, y: string) => Boolean(x && y && (x.toLowerCase() === y.toLowerCase() || x.toLowerCase().includes(y.toLowerCase()) || y.toLowerCase().includes(x.toLowerCase())));
  if (meaningful(lost.color, found.color)) { breakdown.color = 5; reasons.push('Màu sắc trùng khớp'); }
  if (meaningful(lost.brand, found.brand)) { breakdown.brand = 5; reasons.push('Thương hiệu trùng khớp'); }
  breakdown.total = Math.min(100, Math.round((breakdown.category + breakdown.text + breakdown.image + breakdown.location + breakdown.date + breakdown.color + breakdown.brand) * 10) / 10);
  return { score: breakdown.total, breakdown, reasons };
}
async function itemMatches(db: PostgresDatabase, item: Item) {
  const opposite = item.type === 'LOST' ? 'FOUND' : 'LOST';
  const candidates = await db.query<Item>(`SELECT ${columns} FROM items WHERE type = $1 AND status = $1 AND is_locked = FALSE AND is_hidden = FALSE AND deleted_at IS NULL`, [opposite]);
  const results = [];
  for (const candidate of candidates.rows) {
    const lost = item.type === 'LOST' ? item : candidate;
    const found = item.type === 'FOUND' ? item : candidate;
    const explanation = score(lost, found);
    if (explanation.score < 35) continue;
    const saved = await db.query<{ id: number; matched_at: string }>('SELECT id, matched_at FROM matches WHERE lost_item_id = $1 AND found_item_id = $2 LIMIT 1', [lost.id, found.id]);
    results.push({ matchId: saved.rows[0]?.id ?? `${lost.id}-${found.id}`, lostItem: lost, foundItem: found, ...explanation, matchedAt: saved.rows[0]?.matched_at ?? new Date().toISOString() });
  }
  return results.sort((a, b) => b.score - a.score);
}

export async function handlePostgresMatching(request: Request, path: string, db: PostgresDatabase, env: PostgresAuthEnv) {
  if (path !== '/api/v1/matches/user' && !/^\/api\/v1\/matches\/item\/\d+$/.test(path)) return undefined;
  try {
    const current = await actor(request, db, env);
    if (request.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Phương thức không được hỗ trợ.');
    let results = [];
    if (path === '/api/v1/matches/user') {
      const items = await db.query<Item>(`SELECT ${columns} FROM items WHERE user_id = $1 AND type = 'LOST' AND status = 'LOST' AND is_locked = FALSE AND is_hidden = FALSE AND deleted_at IS NULL`, [current.account.id]);
      for (const item of items.rows) results.push(...await itemMatches(db, item));
    } else {
      const id = identifier(path.split('/').pop()!);
      const item = await db.query<Item>(`SELECT ${columns} FROM items WHERE id = $1 AND deleted_at IS NULL AND is_hidden = FALSE`, [id]);
      if (!item.rows[0]) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Vật phẩm không tồn tại.');
      results = await itemMatches(db, item.rows[0]);
    }
    return success(results);
  } catch (error) { if (error instanceof HttpError) return failure(error); throw error; }
}
