// Shared by the browser, Vite and Cloudflare Pages. No API or personal data.
export const SITE_ORIGIN = 'https://unifind-dntu.pages.dev';
export const SITE_NAME = 'UniFind DNTU';
export const HOME_TITLE = 'UniFind DNTU - Tìm đồ thất lạc tại Đại học Công nghệ Đồng Nai';
export const HOME_DESCRIPTION = 'UniFind DNTU giúp sinh viên tìm kiếm, đăng tin báo mất, báo nhặt được và hỗ trợ trao trả đồ thất lạc tại Đại học Công nghệ Đồng Nai.';
export const SHARE_IMAGE_PATH = '/DNTU_Web_Asset_Kit/asset/campus_colorful_building.jpg';
export const SHARE_IMAGE = `${SITE_ORIGIN}${SHARE_IMAGE_PATH}`;
export const SHARE_IMAGE_ALT = 'Khuôn viên Đại học Công nghệ Đồng Nai';
// Dimensions checked from the actual JPEG, also checked during each build.
export const SHARE_IMAGE_WIDTH = 1100;
export const SHARE_IMAGE_HEIGHT = 618;
export const INDEX_ROBOTS = 'index, follow, max-image-preview:large';
export const NOINDEX_ROBOTS = 'noindex, follow';

export const PUBLIC_PAGES = Object.freeze({
  '/': { title: HOME_TITLE, description: HOME_DESCRIPTION },
  '/guide': {
    title: 'Hướng dẫn tìm và nhận lại đồ thất lạc | UniFind DNTU',
    description: 'Hướng dẫn sử dụng UniFind DNTU: đăng tin báo mất, báo nhặt được, cung cấp bằng chứng sở hữu và theo dõi quy trình nhận lại đồ thất lạc.',
  },
  '/campus': {
    title: 'Bản đồ Campus DNTU | UniFind DNTU',
    description: 'Khám phá bản đồ mô phỏng 3D khuôn viên Đại học Công nghệ Đồng Nai và tra cứu tin báo mất, nhặt được trên UniFind DNTU theo địa điểm.',
  },
});

// Deliberately explicit: a broad /admin/* or SPA wildcard must not make typos 200.
export const NOINDEX_PAGES = Object.freeze({
  '/search': 'Tìm kiếm đồ thất lạc',
  '/login': 'Đăng nhập',
  '/register': 'Đăng ký',
  '/reset-password': 'Đặt lại mật khẩu',
  '/report-lost': 'Báo mất đồ',
  '/report-found': 'Báo nhặt được',
  '/profile': 'Hồ sơ cá nhân',
  '/saved-items': 'Tin đã lưu',
  '/my-posts': 'Tin của tôi',
  '/my-claims': 'Yêu cầu của tôi',
  '/matches': 'Gợi ý trùng khớp',
  '/notifications': 'Thông báo',
  '/messages': 'Tin nhắn',
  '/student-card': 'Thẻ sinh viên',
  '/staff': 'Cổng cán bộ',
  '/staff/items': 'Quản lý vật phẩm',
  '/staff/claims': 'Quản lý yêu cầu',
  '/staff/handovers': 'Quản lý bàn giao',
  '/staff/tickets': 'Quản lý phiếu hỗ trợ',
  '/admin': 'Cổng quản trị',
  '/admin/users': 'Quản lý người dùng',
  '/admin/categories': 'Quản lý danh mục',
  '/admin/locations': 'Quản lý địa điểm',
  '/admin/posts': 'Quản lý tin đăng',
  '/admin/reports': 'Quản lý báo cáo',
  '/admin/audit-logs': 'Nhật ký hệ thống',
  '/admin/statistics': 'Thống kê',
  '/admin/settings': 'Cài đặt',
  '/admin/server-status': 'Trạng thái máy chủ',
  '/403': 'Không có quyền truy cập',
});

export function cleanPathname(pathname) {
  // Query and fragment never belong in a canonical. Do not decode encoded '/'s.
  const path = String(pathname || '/').split(/[?#]/, 1)[0];
  return path === '/' ? '/' : path.replace(/\/+$/, '') || '/';
}

export function classifyRoute(pathname) {
  const path = cleanPathname(pathname);
  if (Object.hasOwn(PUBLIC_PAGES, path)) return { path, known: true, public: true, ...PUBLIC_PAGES[path] };
  let label = NOINDEX_PAGES[path];
  // One segment only, matching the actual :id routes; never index item details.
  if (!label && /^\/items\/[A-Za-z0-9_-]+$/.test(path)) label = 'Chi tiết tin đăng';
  if (!label && /^\/staff\/claims\/[A-Za-z0-9_-]+$/.test(path)) label = 'Chi tiết yêu cầu';
  return {
    path,
    known: Boolean(label),
    public: false,
    title: `${label || 'Không tìm thấy trang'} | ${SITE_NAME}`,
    description: label
      ? 'Trang chức năng của UniFind DNTU. Thông tin tài khoản và nội dung tin đăng không được đưa vào dữ liệu SEO.'
      : 'Trang bạn yêu cầu không tồn tại. Trở về trang chủ UniFind DNTU để tiếp tục.',
  };
}

export function isProductionOrigin(origin) {
  return origin === SITE_ORIGIN;
}

export function getRouteMetadata(input = SITE_ORIGIN) {
  const url = new URL(input, SITE_ORIGIN);
  const route = classifyRoute(url.pathname);
  const indexable = route.public && isProductionOrigin(url.origin);
  return {
    ...route,
    indexable,
    robots: indexable ? INDEX_ROBOTS : NOINDEX_ROBOTS,
    canonical: route.known ? `${SITE_ORIGIN}${route.path}` : null,
    image: SHARE_IMAGE,
    structuredData: route.path === '/' && indexable ? {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      '@id': `${SITE_ORIGIN}/#website`,
      name: SITE_NAME,
      url: `${SITE_ORIGIN}/`,
      description: HOME_DESCRIPTION,
      inLanguage: 'vi',
    } : null,
  };
}

export function createSitemap() {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${Object.keys(PUBLIC_PAGES).map(path => `  <url><loc>${SITE_ORIGIN}${path}</loc></url>`).join('\n')}\n</urlset>\n`;
}
