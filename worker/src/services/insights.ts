import { HttpError } from '../http.ts';
import { candidateMatchLimit, InsightsRepository, type MatchItemRow } from '../repositories/insights.ts';

const candidateThreshold = 35;
const day = 86_400_000;
const stopWords = new Set(['toi', 'bi', 'mat', 'nhat', 'duoc', 'do', 'mot', 'cai', 'tai', 'o', 'va', 'co', 'la']);
const accents = new Map(Object.entries({
  a: 'àáạảãâầấậẩẫăằắặẳẵ', e: 'èéẹẻẽêềếệểễ', i: 'ìíịỉĩ', o: 'òóọỏõôồốộổỗơờớợởỡ',
  u: 'ùúụủũưừứựửữ', y: 'ỳýỵỷỹ', d: 'đ',
}).flatMap(([base, chars]) => [...chars].map(char => [char, base] as const)));
const encoder = new TextEncoder();

function normalize(value: string) {
  return [...value.trim().toLowerCase()].map(char => accents.get(char) ?? char).join('');
}

function matchDate(value: string) {
  if (value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(`${value}T00:00:00Z`);
  const time = date.getTime();
  return Number.isFinite(time) && date.toISOString().slice(0, 10) === value ? time : NaN;
}

export function features(row: MatchItemRow) {
  const text = normalize([row.title, row.description, row.distinct_features, row.color, row.brand].join(' '));
  return {
    row, tokens: new Set(text.split(/[^\p{L}\p{Nd}]+/u).filter(word => [...word].length >= 2 && !stopWords.has(word))),
    image: encoder.encode(row.image_fingerprint), date: matchDate(row.date),
    color: normalize(row.color), brand: normalize(row.brand),
  };
}

type Features = ReturnType<typeof features>;
const round1 = (value: number) => Math.round(value * 10) / 10;
const meaningful = (a: string, b: string) => !!a && !!b && (a.includes(b) || b.includes(a));

export function explain(lost: Features, found: Features) {
  const reasons: string[] = [];
  const category = lost.row.category_id > 0 && lost.row.category_id === found.row.category_id ? 20 : 0;
  if (category) reasons.push('Cùng danh mục vật phẩm');

  let common = 0;
  for (const token of lost.tokens) if (found.tokens.has(token)) common++;
  const textSimilarity = lost.tokens.size && found.tokens.size ? 2 * common / (lost.tokens.size + found.tokens.size) : 0;
  const text = round1(textSimilarity * 25);
  if (textSimilarity >= 0.55) reasons.push('Tên, mô tả và đặc điểm nhận dạng rất giống');
  else if (textSimilarity >= 0.25) reasons.push('Có nhiều từ khóa mô tả trùng nhau');

  let imageSimilarity = 0;
  if (lost.image.length >= 16 && lost.image.length === found.image.length) {
    // Fingerprints are ASCII in storage; skip UTF-8 continuation bytes like Go's range over string.
    let different = 0;
    for (let i = 0; i < lost.image.length; i++) {
      if ((lost.image[i] & 0xc0) !== 0x80 && lost.image[i] !== found.image[i]) different++;
    }
    imageSimilarity = 1 - different / lost.image.length;
  }
  const image = round1(imageSimilarity * 25);
  if (imageSimilarity >= 0.82) reasons.push('Hình ảnh có độ tương đồng cao');
  else if (imageSimilarity >= 0.62) reasons.push('Hình ảnh có nét tương đồng');

  const location = lost.row.location_id > 0 && lost.row.location_id === found.row.location_id ? 10 : 0;
  if (location) reasons.push('Cùng khu vực trong trường');
  const days = Math.abs(lost.date - found.date) / day;
  const date = days <= 1 ? 10 : days <= 3 ? 8 : days <= 7 ? 5 : days <= 14 ? 2 : 0;
  if (date >= 7) reasons.push('Thời điểm mất và nhặt được gần nhau');
  const color = meaningful(lost.color, found.color) ? 5 : 0;
  if (color) reasons.push('Màu sắc trùng khớp');
  const brand = meaningful(lost.brand, found.brand) ? 5 : 0;
  if (brand) reasons.push('Thương hiệu trùng khớp');

  const total = round1(Math.min(100, category + text + image + location + date + color + brand));
  return { score: total, reasons, breakdown: { category, text, image, location, date, color, brand, total } };
}

function publicItem(row: MatchItemRow) {
  const { category_json, location_json, user_json, images_json, is_locked, is_hidden,
    distinct_features: _features, image_fingerprint: _fingerprint, ...item } = row;
  const images: unknown[] = JSON.parse(images_json);
  return {
    ...item, is_locked: is_locked === 1, is_hidden: is_hidden === 1,
    // Preserve Go's redacted string fields without carrying the private contents.
    distinct_features: '', image_fingerprint: '', current_storage_location: '', custody_status: '',
    category: JSON.parse(category_json), location: JSON.parse(location_json), user: JSON.parse(user_json),
    ...(images.length ? { images } : {}),
  };
}

function match(lost: Features, found: Features, matchedAt: string) {
  return { matchId: 0, lostItem: lost.row, foundItem: found.row, ...explain(lost, found), matchedAt };
}

function matchUnavailable() {
  return new HttpError(503, 'MATCHES_UNAVAILABLE', 'Cannot load matches');
}

function finishMatches(rows: ReturnType<typeof match>[], truncated: boolean) {
  // If our bounded window found nothing, it cannot establish a genuine empty result for the full set.
  if (!rows.length && truncated) throw matchUnavailable();
  rows.sort((a, b) => b.score - a.score || Date.parse(b.matchedAt) - Date.parse(a.matchedAt));
  return rows.slice(0, candidateMatchLimit).map(({ lostItem, foundItem, ...row }) => ({
    ...row, lostItem: publicItem(lostItem), foundItem: publicItem(foundItem),
  }));
}

const pairKey = (lostId: number, foundId: number) => `${lostId}:${foundId}`;

const presenceWindow = 90;

export class InsightsService {
  private readonly repo: InsightsRepository;

  constructor(db: D1Database) {
    this.repo = new InsightsRepository(db);
  }

  async userMatches(ownerId: number) {
    const sources = await this.repo.ownedLostItems(ownerId);
    if (!sources.rows.length) return [];
    const opponents = await this.repo.oppositeItems('FOUND');
    if (!opponents.rows.length) return [];
    const now = new Date().toISOString();
    const candidates = opponents.rows.map(features);
    const rows = sources.rows.flatMap(source => {
      const lost = features(source);
      return candidates.map(found => match(lost, found, now)).filter(row => row.score >= candidateThreshold);
    });
    if (rows.length) {
      // Saved records annotate currently qualifying pairs; they never supply a score or resurface ineligible items.
      const saved = await this.repo.savedMatches(rows.map(row => [row.lostItem.id, row.foundItem.id]));
      const savedByPair = new Map(saved.map(row => [pairKey(row.lost_item_id, row.found_item_id), row]));
      for (const row of rows) {
        const entry = savedByPair.get(pairKey(row.lostItem.id, row.foundItem.id));
        if (entry) {
          row.matchId = entry.id;
          row.matchedAt = entry.matched_at;
        }
      }
    }
    return finishMatches(rows, sources.truncated || opponents.truncated);
  }

  async itemMatches(id: number, ownerId: number) {
    const item = await this.repo.ownedItem(id, ownerId);
    if (!item) throw new HttpError(404, 'MATCH_ITEM_NOT_FOUND', 'Item not available for matching');
    const candidateType = item.type === 'LOST' ? 'FOUND' : 'LOST';
    const opponents = await this.repo.oppositeItems(candidateType);
    const now = new Date().toISOString();
    const source = features(item);
    const rows = opponents.rows.map(row => {
      const candidate = features(row);
      return item.type === 'LOST' ? match(source, candidate, now) : match(candidate, source, now);
    }).filter(row => row.score >= candidateThreshold);
    return finishMatches(rows, opponents.truncated);
  }

  async publicStatistics() {
    const now = Date.now();
    const counts = await this.repo.publicCounts(now - presenceWindow * 1000);
    if (!counts) throw new Error('Missing public aggregate');
    return {
      ...counts, returned_post_rate: counts.total_posts ? counts.returned_posts * 100 / counts.total_posts : null,
      window_seconds: presenceWindow, updated_at: new Date(now).toISOString(),
    };
  }

  async heartbeat(session: unknown) {
    if (typeof session !== 'string' || session.length !== 32 || /[^0-9a-f]/.test(session)) {
      throw new HttpError(400, 'invalid_session_id', 'Invalid anonymous session ID');
    }
    const now = Date.now();
    const active_sessions = await this.repo.heartbeat(session, now, now - presenceWindow * 1000);
    if (active_sessions === null) throw new HttpError(503, 'presence_capacity', 'Anonymous presence capacity reached');
    return { active_sessions, window_seconds: presenceWindow };
  }
}
