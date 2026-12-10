import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getSeoForPath, getStaticSeoContent, INDEXABLE_ROUTES, OG_IMAGE, SITE_ORIGIN, SITE_NAME } from '../../src/seo/siteSeo.js';

const root = path.resolve(process.argv[2] || 'dist');
const STATIC_CONTENT_ROUTES = new Set(INDEXABLE_ROUTES);
const STATIC_ROUTES = [
  ...INDEXABLE_ROUTES,
  '/items',
  '/login',
  '/admin/login',
  '/register',
  '/reset-password',
  '/profile',
  '/my-posts',
  '/my-claims',
  '/matches',
  '/notifications',
  '/messages',
  '/student-card',
  '/report-lost',
  '/report-found',
  '/staff',
  '/staff/items',
  '/staff/claims',
  '/staff/handovers',
  '/staff/tickets',
  '/admin',
  '/admin/users',
  '/admin/categories',
  '/admin/locations',
  '/admin/posts',
  '/admin/claims',
  '/admin/reports',
  '/admin/audit-logs',
  '/admin/statistics',
  '/admin/settings',
  '/403',
];

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function jsonLdTags(jsonLd) {
  return jsonLd.map(value => `<script type="application/ld+json">${JSON.stringify(value).replaceAll('<', '\\u003c')}</script>`).join('\n    ');
}

function seoHead(seo, url) {
  const canonical = seo.canonical ? `<link rel="canonical" href="${seo.canonical}" />` : '';
  const jsonLd = jsonLdTags(seo.jsonLd);
  return `
    <meta name="description" content="${escapeHtml(seo.description)}" />
    <meta name="robots" content="${seo.robots}" />
    ${canonical}
    <meta property="og:type" content="${seo.ogType}" />
    <meta property="og:site_name" content="${SITE_NAME}" />
    <meta property="og:locale" content="vi_VN" />
    <meta property="og:title" content="${escapeHtml(seo.title)}" />
    <meta property="og:description" content="${escapeHtml(seo.description)}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:image" content="${OG_IMAGE}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="UniFind DNTU - Tìm đồ thất lạc tại DNTU" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(seo.title)}" />
    <meta name="twitter:description" content="${escapeHtml(seo.description)}" />
    <meta name="twitter:image" content="${OG_IMAGE}" />
    ${jsonLd}
  `;
}

function routeUrl(route) {
  return `${SITE_ORIGIN}${route === '/' ? '/' : `${route}/`}`;
}

function stripSeoTags(template) {
  return template
    .replace(/\s*<meta name="description"[^>]*\/>/g, '')
    .replace(/\s*<meta name="robots"[^>]*\/>/g, '')
    .replace(/\s*<meta property="og:[^"]+"[^>]*\/>/g, '')
    .replace(/\s*<meta name="twitter:[^"]+"[^>]*\/>/g, '')
    .replace(/\s*<link rel="canonical"[^>]*\/>/g, '')
    .replace(/\s*<script type="application\/ld\+json">[\s\S]*?<\/script>/g, '');
}

function routeFile(route) {
  return route === '/' ? path.join(root, 'index.html') : path.join(root, route.slice(1), 'index.html');
}

function stripRoutePreloads(template, route) {
  const heroPreload = /\s*<link rel="preload" as="image" href="\/DNTU_Web_Asset_Kit\/asset\/campus_colorful_building[^\"]*"[^>]*\/>/g;
  const backdropPreload = /\s*<link rel="preload" as="image" href="\/DNTU_Web_Asset_Kit\/backgrounds\/dntu-campus-clean-[^\"]*"[^>]*\/>/g;
  const mobileBackdropPreload = /\s*<link rel="preload" as="image" href="\/DNTU_Web_Asset_Kit\/backgrounds\/dntu-campus-clean-640\.webp"[^>]*\/>/g;
  const googleAuthPreconnect = /\s*<link rel="preconnect" href="https:\/\/accounts\.google\.com"[^>]*>/g;
  let result = template.replace(mobileBackdropPreload, '');
  if (INDEXABLE_ROUTES.includes(route)) result = result.replace(googleAuthPreconnect, '');
  result = route === '/' ? result.replace(backdropPreload, '') : result.replace(heroPreload, '');
  if (!INDEXABLE_ROUTES.includes(route)) result = result.replace(backdropPreload, '');

  let preloads = '';
  if (route === '/') {
    preloads = `\n    <link rel="preload" as="image" href="/DNTU_Web_Asset_Kit/asset/campus_colorful_building-640.webp" media="(max-width: 640px)" fetchpriority="high" />\n    <link rel="preload" as="image" href="/DNTU_Web_Asset_Kit/asset/campus_colorful_building.webp" media="(min-width: 641px)" fetchpriority="high" />`;
  } else if (['/search', '/guide', '/campus'].includes(route)) {
    preloads = `\n    <link rel="preload" as="image" href="/DNTU_Web_Asset_Kit/backgrounds/dntu-campus-clean-1280.webp" media="(min-width: 641px) and (max-width: 1439px)" fetchpriority="high" />\n    <link rel="preload" as="image" href="/DNTU_Web_Asset_Kit/backgrounds/dntu-campus-clean-1920.webp" media="(min-width: 1440px)" fetchpriority="high" />`;
  }

  return result.replace('</head>', `${preloads}\n  </head>`);
}

function renderRoute(template, route) {
  const seo = getSeoForPath(route);
  const url = routeUrl(route);
  const content = STATIC_CONTENT_ROUTES.has(route)
    ? `<div id="seo-static-content">${getStaticSeoContent(route)}</div>`
    : '';
  return stripSeoTags(stripRoutePreloads(template, route))
    .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(seo.title)}</title>`)
    .replace('</head>', `${seoHead(seo, url)}\n  </head>`)
    .replace('<div id="root"><div id="app-root"></div></div>', `<div id="root">${content}<div id="app-root"></div></div>`);
}

async function writeStaticRoute(template, route) {
  const target = routeFile(route);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, renderRoute(template, route));
}

async function writeRobots() {
  await writeFile(path.join(root, 'robots.txt'), `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /login\nDisallow: /register\nDisallow: /reset-password\nDisallow: /profile\nDisallow: /my-posts\nDisallow: /my-claims\nDisallow: /matches\nDisallow: /notifications\nDisallow: /messages\nDisallow: /student-card\nDisallow: /report-lost\nDisallow: /report-found\nDisallow: /admin\nDisallow: /staff\nDisallow: /403\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`);
}

async function writeSitemap() {
  const urls = INDEXABLE_ROUTES.map(route => `  <url><loc>${routeUrl(route)}</loc><changefreq>${route === '/' ? 'daily' : 'monthly'}</changefreq><priority>${route === '/' ? '1.0' : '0.7'}</priority></url>`).join('\n');
  await writeFile(path.join(root, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
}

async function writeNotFound(template) {
  const seo = getSeoForPath('/not-found');
  const html = stripSeoTags(template)
    .replace(/<title>[^<]*<\/title>/, '<title>404 - Trang không tồn tại | UniFind DNTU</title>')
    .replace('</head>', `${seoHead({ ...seo, title: '404 - Trang không tồn tại | UniFind DNTU', robots: 'noindex,follow', canonical: null, jsonLd: [] }, `${SITE_ORIGIN}/404`)}\n  </head>`)
    .replace('<div id="root"><div id="app-root"></div></div>', '<div id="root"><div id="seo-static-content"><main><h1>404 - Trang không tồn tại</h1><p>Trang bạn đang tìm kiếm không tồn tại hoặc đã được chuyển sang địa chỉ khác.</p><a href="/">Về trang chủ UniFind DNTU</a></main></div><div id="app-root"></div></div>');
  await writeFile(path.join(root, '404.html'), html);
}

const template = await readFile(path.join(root, 'index.html'), 'utf8');
for (const route of STATIC_ROUTES) await writeStaticRoute(template, route);
await Promise.all([writeRobots(), writeSitemap(), writeNotFound(template)]);
console.log(`SEO static output generated for ${STATIC_ROUTES.length} routes`);
