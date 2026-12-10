export const SITE_ORIGIN = 'https://unifind-dntu.pages.dev';
export const SITE_NAME = 'UniFind DNTU';
export const SITE_DESCRIPTION = 'Nền tảng tìm đồ thất lạc DNTU, kết nối sinh viên, giảng viên và cán bộ Trường Đại học Công nghệ Đồng Nai để tìm kiếm và trao trả tài sản an toàn.';
export const OG_IMAGE = `${SITE_ORIGIN}/seo-share-1200x630.jpg`;

const PUBLIC_ROUTES = {
  '/': {
    title: 'UniFind DNTU | Tìm đồ thất lạc tại DNTU',
    description: SITE_DESCRIPTION,
    heading: 'Tìm kiếm đồ thất lạc tại DNTU',
  },
  '/search': {
    title: 'Tìm đồ thất lạc DNTU | UniFind DNTU',
    description: 'Tìm kiếm vật phẩm thất lạc theo tên, danh mục, địa điểm và thời gian tại Trường Đại học Công nghệ Đồng Nai.',
    heading: 'Tìm kiếm đồ thất lạc tại DNTU',
  },
  '/guide': {
    title: 'Hướng dẫn tìm đồ thất lạc DNTU | UniFind DNTU',
    description: 'Hướng dẫn đăng tin, xác minh quyền sở hữu và nhận lại tài sản thất lạc an toàn trong cộng đồng DNTU.',
    heading: 'Quy trình & Hướng dẫn sử dụng',
  },
  '/campus': {
    title: 'Bản đồ campus DNTU | UniFind DNTU',
    description: 'Tra cứu các khu vực trong khuôn viên Đại học Công nghệ Đồng Nai để hỗ trợ tìm kiếm và trao trả đồ thất lạc.',
    heading: 'Bản đồ campus DNTU',
  },
};

const PRIVATE_PREFIXES = [
  '/admin',
  '/staff',
  '/profile',
  '/my-posts',
  '/my-claims',
  '/matches',
  '/notifications',
  '/messages',
  '/student-card',
  '/report-lost',
  '/report-found',
];

const AUTH_ROUTES = new Set(['/login', '/register', '/reset-password', '/403']);

export const INDEXABLE_ROUTES = Object.keys(PUBLIC_ROUTES);

function normalizePath(pathname = '/') {
  if (!pathname || pathname === '/') return '/';
  const path = pathname.replace(/\/+/g, '/').replace(/\/$/, '');
  return path || '/';
}

function isProductionHost(hostname) {
  return hostname === new URL(SITE_ORIGIN).hostname;
}

function isPrivatePath(pathname) {
  return AUTH_ROUTES.has(pathname) || PRIVATE_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function getSeoForPath(pathname = '/', search = '', { hostname = new URL(SITE_ORIGIN).hostname } = {}) {
  const path = normalizePath(pathname);
  const query = typeof search === 'string' ? search : '';
  const route = PUBLIC_ROUTES[path];
  const hasSearchQuery = Boolean(new URLSearchParams(query).toString());
  const isItemDetail = path === '/items' || path.startsWith('/items/');
  const isPrivate = isPrivatePath(path);
  const isPreview = !isProductionHost(hostname);
  const indexable = Boolean(route) && !hasSearchQuery && !isPreview;
  const canonical = route ? `${SITE_ORIGIN}${path === '/' ? '/' : `${path}/`}` : null;
  const title = route?.title || (isItemDetail ? 'Chi tiết vật phẩm | UniFind DNTU' : 'UniFind DNTU');
  const description = route?.description || (isItemDetail
    ? 'Thông tin vật phẩm trên UniFind DNTU, nền tảng tìm đồ thất lạc tại Trường Đại học Công nghệ Đồng Nai.'
    : SITE_DESCRIPTION);

  return {
    title,
    description,
    heading: route?.heading || (isPrivate ? 'Khu vực riêng tư' : 'Trang không tồn tại'),
    canonical,
    robots: indexable ? 'index,follow' : 'noindex,nofollow',
    indexable,
    ogType: 'website',
    image: OG_IMAGE,
    jsonLd: indexable
      ? [
          {
            '@context': 'https://schema.org',
            '@type': 'WebPage',
            name: title,
            description,
            url: canonical,
            inLanguage: 'vi-VN',
            isPartOf: {
              '@type': 'WebSite',
              name: SITE_NAME,
              url: SITE_ORIGIN,
            },
          },
          ...(path === '/'
            ? [{
                '@context': 'https://schema.org',
                '@type': 'WebSite',
                name: SITE_NAME,
                url: SITE_ORIGIN,
                description: SITE_DESCRIPTION,
                inLanguage: 'vi-VN',
                potentialAction: {
                  '@type': 'SearchAction',
                  target: `${SITE_ORIGIN}/search?q={search_term_string}`,
                  'query-input': 'required name=search_term_string',
                },
              }]
            : []),
        ]
      : [],
  };
}

export function getStaticSeoContent(pathname) {
  const seo = getSeoForPath(pathname);
  const content = {
    '/': `<main><h1>${seo.heading}</h1><p>${seo.description}</p><nav aria-label="Liên kết chính"><a href="/search">Tìm kiếm vật phẩm</a><a href="/guide">Hướng dẫn sử dụng</a><a href="/campus">Bản đồ campus DNTU</a></nav></main>`,
    '/search': `<main><h1>${seo.heading}</h1><p>${seo.description}</p><p>Tra cứu vật phẩm theo tên, danh mục, địa điểm hoặc thời gian đăng.</p></main>`,
    '/guide': `<main><h1>${seo.heading}</h1><h2>Tìm kiếm và đăng tin an toàn</h2><p>${seo.description}</p></main>`,
    '/campus': `<main><h1>${seo.heading}</h1><p>${seo.description}</p><h2>Các khu vực trong khuôn viên DNTU</h2></main>`,
  };
  return content[pathname] || `<main><h1>${seo.heading}</h1><p>${seo.description}</p></main>`;
}
