import { getRouteMetadata, SHARE_IMAGE_ALT, SHARE_IMAGE_HEIGHT, SHARE_IMAGE_WIDTH, SITE_NAME } from './metadata.js';

export const HEAD_START = '<!-- seo:head:start -->';
export const HEAD_END = '<!-- seo:head:end -->';
export const BODY_START = '<!-- seo:body:start -->';
export const BODY_END = '<!-- seo:body:end -->';

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

export function renderHead(metadata) {
  const meta = (attribute, key, value) => `<meta ${attribute}="${key}" content="${escapeHtml(value)}" data-seo="true" />`;
  const lines = [
    `<title>${escapeHtml(metadata.title)}</title>`,
    meta('name', 'description', metadata.description),
    meta('name', 'robots', metadata.robots),
    ...(metadata.canonical ? [`<link rel="canonical" href="${escapeHtml(metadata.canonical)}" data-seo="true" />`] : []),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:site_name', SITE_NAME),
    meta('property', 'og:locale', 'vi_VN'),
    meta('property', 'og:title', metadata.title),
    meta('property', 'og:description', metadata.description),
    ...(metadata.canonical ? [meta('property', 'og:url', metadata.canonical)] : []),
    meta('property', 'og:image', metadata.image),
    meta('property', 'og:image:alt', SHARE_IMAGE_ALT),
    meta('property', 'og:image:width', SHARE_IMAGE_WIDTH),
    meta('property', 'og:image:height', SHARE_IMAGE_HEIGHT),
    meta('name', 'twitter:card', 'summary_large_image'),
    meta('name', 'twitter:title', metadata.title),
    meta('name', 'twitter:description', metadata.description),
    meta('name', 'twitter:image', metadata.image),
    meta('name', 'twitter:image:alt', SHARE_IMAGE_ALT),
  ];
  if (metadata.structuredData) {
    lines.push(`<script id="seo-website-schema" type="application/ld+json" data-seo="true">${JSON.stringify(metadata.structuredData).replace(/</g, '\\u003c')}</script>`);
  }
  return lines.join('\n    ');
}

// An honest no-JavaScript fallback, not invisible text for bots. These summaries
// match the existing public pages. The real React UI and API feeds are unchanged.
export function renderFallback(metadata) {
  let content;
  switch (metadata.path) {
    case '/':
      content = '<h1>Tìm lại những giá trị Kết nối cộng đồng DNTU</h1>'
        + '<p>UniFind DNTU là nền tảng hỗ trợ sinh viên, giảng viên và cán bộ trong việc tìm kiếm và trao trả đồ thất lạc tại Trường Đại học Công nghệ Đồng Nai.</p>'
        + '<p><a href="/search">Tìm kiếm đồ thất lạc</a> · <a href="/report-lost">Báo mất đồ</a> · <a href="/report-found">Báo nhặt được</a></p>';
      break;
    case '/guide':
      content = '<h1>Quy trình &amp; Hướng dẫn sử dụng</h1>'
        + '<p>Các bước đơn giản để tìm lại tài sản hoặc trao trả đồ vật thất lạc an toàn, nhanh chóng và bảo mật trong cộng đồng DNTU.</p>'
        + '<ol><li>Trình báo thông tin: tạo bài đăng với tên vật phẩm, thời gian, vị trí và hình ảnh minh họa.</li>'
        + '<li>Cung cấp bằng chứng sở hữu: gửi yêu cầu và các đặc điểm nhận dạng riêng của đồ vật.</li>'
        + '<li>Đối chiếu và phê duyệt: theo dõi kết quả kiểm tra bằng chứng trong hệ thống.</li>'
        + '<li>Nhận lại và ký biên bản: kiểm tra tài sản và xác nhận khi bàn giao.</li></ol>';
      break;
    case '/campus':
      content = '<h1>Bản đồ Campus DNTU</h1>'
        + '<p>Khám phá khuôn viên và tra cứu đồ vật nhặt được, thất lạc theo vị trí thực tế trên bản đồ mô phỏng 3D.</p>'
        + '<p>Bật JavaScript để mở bản đồ tương tác, chọn địa điểm và xem dữ liệu được cập nhật từ hệ thống.</p>';
      break;
    default:
      content = metadata.known
        ? `<h1>${escapeHtml(metadata.title)}</h1><p>Bật JavaScript để sử dụng chức năng này. Một số chức năng yêu cầu đăng nhập.</p>`
        : '<h1>Không tìm thấy trang</h1><p>Trang bạn yêu cầu không tồn tại.</p>';
  }
  return `<noscript><main>${content}<nav aria-label="Điều hướng UniFind DNTU"><a href="/">Trang chủ</a> · <a href="/guide">Hướng dẫn</a> · <a href="/campus">Bản đồ Campus</a></nav><p>Giao diện tương tác của UniFind DNTU cần JavaScript.</p></main></noscript>`;
}

function replaceBlock(html, start, end, content) {
  const first = html.indexOf(start);
  const last = html.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw new Error(`Missing SEO template markers: ${start}`);
  return `${html.slice(0, first + start.length)}\n    ${content}\n    ${html.slice(last)}`;
}

export function renderSeoHtml(template, input) {
  const metadata = getRouteMetadata(input);
  const head = replaceBlock(template, HEAD_START, HEAD_END, renderHead(metadata));
  return replaceBlock(head, BODY_START, BODY_END, renderFallback(metadata));
}
