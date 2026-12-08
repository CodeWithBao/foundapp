import type { PostgresDatabase } from '../repositories/postgres.ts';

const groups = [
  ['điện thoại','phone','iphone','android','samsung','đt'],
  ['ví','ví tiền','bóp','wallet'],
  ['thẻ sinh viên','thẻ sv','student card'],
  ['chìa khóa','chìa khoá','chìa xe','key','keys'],
  ['tai nghe','airpods','earbuds','headphone'],
  ['laptop','máy tính','macbook'], ['chuột','mouse'],
  ['balo','ba lô','túi xách','backpack'], ['bình nước','chai nước','bottle'],
  ['đồng hồ','watch'], ['sách','vở','giáo trình','book'],
  ['giấy tờ','cccd','căn cước','giấy phép lái xe'],
  ['áo','quần','áo khoác','mũ','nón'],
  ['sạc','cục sạc','dây sạc','charger','power bank','pin dự phòng'],
  ['usb','ổ cứng'],
];
export function foldVietnamese(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/đ/g,'d').replace(/[^a-z0-9]+/g,' ').trim();
}
function phrase(text: string, term: string) {
  return (' '+text+' ').includes(' '+term+' ');
}
const aliases = groups.map(group => ({ label: group[0], terms: [...new Set(group.map(foldVietnamese))] }));
const locations = ['thu vien','can tin','bai giu xe','nha a','nha b','nha c','nha d','san bong','giang duong a','giang duong b','toa nha trung tam'];
const colors = ['den','trang','do','xanh','vang','hong','tim','nau','xam','bac'];
export type SearchPlan = { label: string; terms: string[]; type: 'LOST' | 'FOUND' | null; location: string | null; color: string | null };

export function itemSearchPlan(message: string, previousUserMessages: string[] = []): SearchPlan | null {
  const current = foldVietnamese(message);
  if (/\b(can lam gi|lam the nao|cach|thu tuc|huong dan|dang tin|doi mat khau|dang nhap|dang ky|xac minh|ban giao|nhan lai|khieu nai)\b/.test(current)) return null;
  const explicit = /\b(tim|tra cuu|kiem tra|co ai|co .*khong|danh muc|bi mat|lam mat|mat|roi|quen|nhat duoc|luom duoc)\b/.test(current);
  const loc = locations.find(term => phrase(current,term)) || null;
  const color = colors.find(term => phrase(current,'mau '+term)) || null;
  const direct = aliases.find(group => group.terms.some(term => phrase(current,term)));
  const short = current.split(' ').length <= 7;
  let context = current;
  let group = direct;
  if (!group && !explicit && short && (loc || color || /\b(con|o dau)\b/.test(current))) {
    for (const prior of previousUserMessages.slice(-4).reverse()) {
      const normalized = foldVietnamese(prior);
      const candidate = aliases.find(g => g.terms.some(term => phrase(normalized,term)));
      if (candidate) { group = candidate; context = normalized; break; }
    }
  }
  if (!group || (!explicit && !loc && !color && !group.terms.includes(current) && context === current)) return null;
  const direction = direct ? current : context;
  const lost = /\b(bi mat|lam mat|mat|roi|quen|ai nhat|nhat thay)\b/.test(direction);
  const found = /\b(nhat duoc|luom duoc|ai mat|ai danh roi)\b/.test(direction);
  const type = /\b(ai nhat|co ai nhat|tim do nhat duoc)\b/.test(direction) ? 'FOUND' : /\b(ai mat|ai danh roi)\b/.test(direction) ? 'LOST' : lost ? 'FOUND' : found ? 'LOST' : null;
  return { label: group.label, terms: group.terms, type, location: loc || locations.find(term=>phrase(context,term)) || null,
    color: color || colors.find(term=>phrase(context,'mau '+term)) || null };
}
const accented = 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ';
const ascii = [...accented].map(c=>foldVietnamese(c)).join('');
type PublicItem = { id: number; title: string; type: string; status: string; location: string | null; category: string | null; date: string | null; image_url: string | null };
export async function searchPublicItems(db: PostgresDatabase, plan: SearchPlan) {
  const rows = await db.query<PublicItem>(`WITH candidates AS (
    SELECT i.id, i.title, i.type, i.status, l.name AS location, c.name AS category, i.date::text AS date,
      (SELECT ii.image_url FROM item_images ii WHERE ii.item_id = i.id ORDER BY ii.is_primary DESC, ii.sort_order, ii.id LIMIT 1) AS image_url,
      translate(lower(concat_ws(' ', i.title, c.name, i.brand)), $5, $6) AS searchable,
      translate(lower(coalesce(l.name,'')), $5, $6) AS search_location,
      translate(lower(coalesce(i.color,'')), $5, $6) AS search_color, i.created_at
    FROM items i LEFT JOIN categories c ON c.id=i.category_id LEFT JOIN locations l ON l.id=i.location_id
    WHERE i.deleted_at IS NULL AND i.is_hidden = FALSE AND i.status IN ('LOST','FOUND')
      AND ($2::text IS NULL OR i.type::text = $2)
  ) SELECT id,title,type,status,location,category,date,image_url FROM candidates
    WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) AS terms(term) WHERE strpos(' ' || regexp_replace(searchable,'[^a-z0-9]+',' ','g') || ' ', ' ' || term || ' ') > 0)
      AND ($3::text IS NULL OR strpos(search_location,$3) > 0)
      AND ($4::text IS NULL OR strpos(' ' || regexp_replace(search_color,'[^a-z0-9]+',' ','g') || ' ',' ' || $4 || ' ') > 0)
    ORDER BY created_at DESC, id DESC LIMIT 5`, [plan.terms,plan.type,plan.location,plan.color,accented,ascii]);
  return rows.rows.filter(row=>Number.isSafeInteger(row.id)&&row.id>0).map(row=>({
    id:row.id,title:row.title,type:row.type,status:row.status,location:row.location,category:row.category,date:row.date,
    images: typeof row.image_url==='string' && /^\/api\/v1\/uploads\/[a-f0-9]{32}$/i.test(row.image_url) ? [row.image_url] : [],
  }));
}
export function itemSearchReply(plan: SearchPlan, items: Awaited<ReturnType<typeof searchPublicItems>>) {
  const params = new URLSearchParams({q: plan.label});
  if(plan.type) params.set('type',plan.type);
  const detail = [plan.label,plan.location ? 'tại khu vực bạn nêu' : '',plan.color ? 'có màu bạn nêu' : ''].filter(Boolean).join(' ');
  return {
    reply: items.length ? 'Cú tìm thấy '+(items.length === 5 ? 'ít nhất 5' : items.length)+' bài đăng phù hợp với '+detail+'. Đây là kết quả tham khảo từ UniFind, chưa xác nhận đó là đồ của bạn. Bấm vào bài đăng để kiểm tra chi tiết.' : 'Chưa có bài đăng đang mở phù hợp với '+detail+' trong lần tra cứu này. Bạn có thể bỏ bớt màu sắc, địa điểm hoặc đăng tin để tiếp tục tìm kiếm.',
    source:'database',is_guardrail:false,items,
    action_buttons:[{label:'Mở trang tìm kiếm',path:'/search?'+params.toString()},{label:plan.type==='LOST'?'Đăng tin nhặt được':'Đăng tin báo mất',path:plan.type==='LOST'?'/report-found':'/report-lost'}],
  };
}
