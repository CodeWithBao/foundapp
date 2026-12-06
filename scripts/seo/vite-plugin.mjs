import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { classifyRoute, NOINDEX_ROBOTS, PUBLIC_PAGES, SITE_ORIGIN } from '../../src/seo/metadata.js';
import { renderSeoHtml } from '../../src/seo/html.js';
import { validateBuild, validateSource } from './validate.mjs';

const inDirectory = (directory, names) => names.map(name => `${directory}/${name}`);
const chatbot = 'DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit';
const categories = ['backpack', 'books', 'bottle', 'clothes', 'documents', 'headphones', 'key', 'laptop', 'other', 'phone', 'student-card', 'wallet', 'watch'];
const mascotStates = ['admin', 'error', 'found', 'idle', 'login', 'not_found', 'register', 'searching', 'sleeping', 'staff', 'success', 'thinking', 'typing', 'user', 'warning', 'welcome'];

// Exact release URLs. Never walk public/ or select files based on extension:
// new assets are a review decision, even inside directories the app uses.
const releasePaths = [
  '_headers', '_redirects', '_routes.json', 'robots.txt', 'sitemap.xml',
  'favicon.svg', 'icons.svg',
  ...inDirectory('DNTU_Favicon_Pack', [
    'android-chrome-192x192.png', 'android-chrome-512x512.png', 'apple-touch-icon.png',
    'favicon-16x16.png', 'favicon-32x32.png', 'favicon-48x48.png', 'favicon-64x64.png',
    'favicon.ico', 'site.webmanifest',
  ]),
  'campus/map.html', 'campus/tour/dorm.webp',
  ...inDirectory('campus/places', [
    'a-gate-overhead.webp', 'a-library-b-courts.webp', 'a-library-paths-stage.webp',
    'a-main-entrance.webp', 'a-main-front.webp', 'a-overhead.webp', 'aerial.webp', 'b-sports.webp',
    'car-park-a.webp', 'car-park-event-view.webp', 'e-f-g-aerial.webp', 'e-sports.webp',
    'event-canopy.webp', 'event-front-lawn.webp', 'event-stage.webp', 'fg-overhead.webp',
    'flycam-3d-orientation.webp', 'flycam-detail-gate.webp', 'flycam-labeled.webp',
    'gate-two-lanes.svg', 'iras-admissions-position.webp', 'library-front.webp', 'main-gate.webp',
    'park-gazebo.webp', 'park.webp', 'research-front.webp', 'side-gate.webp',
  ]),
  ...inDirectory('DNTU_Web_Asset_Kit/asset', [
    '01_event_entertainment_center.jpg', '03_why_dntu_campus.jpg', '26_classroom_building_a.jpg',
    'campus_colorful_building.jpg', 'students_group_study.png',
  ]),
  ...inDirectory('DNTU_Web_Asset_Kit/backgrounds', [640, 960, 1280, 1920].map(width => `dntu-campus-clean-${width}.webp`)),
  ...inDirectory('DNTU_Web_Asset_Kit/branding', [
    'dntu-symbol-burgundy.png', 'dntu-symbol-burgundy@4x.png', 'dntu-symbol-white.png',
    'unifind-dntu-logo-burgundy.svg', 'unifind-dntu-logo-white.svg',
  ]),
  ...inDirectory('DNTU_Web_Asset_Kit/watermarks', [
    'dntu-campus-clean.png', 'dntu-campus-lineart-white.svg',
    'dntu-campus-watermark-burgundy.png', 'dntu-slogan-white.png',
  ]),
  ...inDirectory(chatbot, [
    'fonts/DNTUChat-Regular.woff2', 'fonts/LICENSE-Roboto-Apache-2.0.txt',
    'icons/ui/avatar-owl.png', 'icons/ui/avatar-owl.svg', 'mascot/static/found.png',
    ...inDirectory('icons/categories', categories.map(name => `${name}.svg`)),
    ...inDirectory('items/sample', categories.map(name => `${name}.webp`)),
    ...inDirectory('mascot/animated', mascotStates.map(name => `${name}.webp`)),
    ...inDirectory('sounds', ['error.ogg', 'message-in.ogg', 'message-out.ogg', 'success.ogg', 'typing.ogg', 'warning.ogg']),
  ]),
  'images/staff/unifind-dntu-header-logo.png',
  ...inDirectory('mascot', ['found.png', 'idle.png', 'searching.png', 'sleeping.png']),
];

export async function readReleaseAssets(publicDir) {
  if (!publicDir || !(await lstat(publicDir)).isDirectory()) {
    throw new Error('Public asset root must be a real directory');
  }
  const assets = new Map();
  for (const name of releasePaths) {
    const segments = name.split('/');
    let path = publicDir;
    for (const [index, segment] of segments.entries()) {
      path = resolve(path, segment);
      const entry = await lstat(path, { throwIfNoEntry: false });
      const file = index === segments.length - 1;
      if (!entry || (file ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory())) {
        throw new Error(`Public asset must be a regular, non-linked file: ${name}`);
      }
    }
    assets.set(name, await readFile(path));
  }
  return assets;
}

async function assertReleaseOutput(directory, expected, prefix = '') {
  if (!prefix && !(await lstat(directory)).isDirectory()) throw new Error('Build output must be a real directory');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) await assertReleaseOutput(resolve(directory, entry.name), expected, `${name}/`);
    else if (!entry.isFile() || !expected.delete(name)) throw new Error(`Unexpected release output: ${name}`);
  }
  if (!prefix && expected.size) throw new Error(`Missing release output: ${[...expected].join(', ')}`);
}

async function isFile(root, pathname) {
  try {
    const file = resolve(root, `.${decodeURIComponent(pathname)}`);
    if (!file.startsWith(`${resolve(root)}${sep}`)) return false;
    return (await stat(file)).isFile();
  } catch { return false; }
}

// Add seoPlugin() beside react() in vite.config.js. No new build dependency.
export function seoPlugin() {
  let config;
  let buildFailed = false;
  let releaseAssets;
  const writtenFiles = new Set();
  const isClientBuild = () => config.command === 'build' && !config.build.ssr;
  function installMiddleware(server, preview = false) {
    server.middlewares.use(async (request, response, next) => {
      const raw = request.url || '/';
      const url = new URL(raw, 'http://localhost');
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return next();
      if (!['GET', 'HEAD'].includes(request.method)) return next();
      // Every local/preview HTML response must be unindexable, including demos.
      response.setHeader('X-Robots-Tag', NOINDEX_ROBOTS);
      if (/^\/(?:@|src\/|node_modules\/|assets\/|__vite)/.test(url.pathname)) return next();
      const route = classifyRoute(url.pathname);
      const output = resolve(config.root, config.build.outDir);
      const assetRoot = preview ? output : config.publicDir;
      if (url.pathname === '/index.html' || /^\/(guide|campus)\/index\.html$/.test(url.pathname)) {
        response.statusCode = 308;
        response.setHeader('Location', `${url.pathname === '/index.html' ? '/' : url.pathname.replace('/index.html', '')}${url.search}`);
        return response.end();
      }
      if (!route.known && (await isFile(assetRoot, url.pathname) || (!preview && await isFile(config.root, url.pathname)))) return next();
      // Let Vite handle non-document assets (and give missing ones its real404).
      if (!route.known && /\.[^/]+$/.test(url.pathname) && !url.pathname.endsWith('.html')) return next();
      if (route.known && route.path !== url.pathname) {
        response.statusCode = 308;
        response.setHeader('Location', `${route.path}${url.search}`);
        return response.end();
      }
      try {
        let template = await readFile(resolve(preview ? output : config.root, 'index.html'), 'utf8');
        if (!preview) template = await server.transformIndexHtml(raw, template);
        const origin = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host || 'localhost'}`;
        const html = renderSeoHtml(template, new URL(raw, origin).href);
        response.statusCode = route.known ? 200 : 404;
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        return response.end(request.method === 'HEAD' ? undefined : html);
      } catch (error) { next(error); }
    });
  }
  return {
    name: 'unifind-route-seo',
    enforce: 'post',
    configResolved(resolved) { config = resolved; },
    configureServer(server) { installMiddleware(server); },
    configurePreviewServer(server) { installMiddleware(server, true); },
    async buildStart() {
      buildFailed = false;
      writtenFiles.clear();
      if (isClientBuild()) {
        if (config.build.copyPublicDir !== false) throw new Error('Release requires build.copyPublicDir: false');
        releaseAssets = await readReleaseAssets(config.publicDir);
        const release = process.env.UNIFIND_RELEASE_SHA;
        if (release !== undefined) {
          if (!/^[0-9a-f]{40}$/.test(release)) throw new Error('UNIFIND_RELEASE_SHA must be a full lowercase Git SHA');
          releaseAssets.set('release.json', `${JSON.stringify({ release })}\n`);
        }
      }
      if (config.command === 'build') await validateSource(config.root);
    },
    buildEnd(error) { buildFailed = Boolean(error); },
    generateBundle() {
      if (!isClientBuild()) return;
      for (const [fileName, source] of releaseAssets) this.emitFile({ type: 'asset', fileName, source });
    },
    writeBundle(_options, bundle) {
      if (isClientBuild()) for (const name of Object.keys(bundle)) writtenFiles.add(name);
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        // Dev request metadata is applied again with its actual non-production
        // origin by our document middleware above. Build uses the verified site.
        return renderSeoHtml(html, `${SITE_ORIGIN}/`);
      },
    },
    async closeBundle() {
      if (buildFailed || !isClientBuild() || !config.build.write) return;
      const output = resolve(config.root, config.build.outDir);
      // A no-clean build must not succeed with stale files outside this bundle.
      await assertReleaseOutput(output, new Set(writtenFiles));
      const template = await readFile(resolve(output, 'index.html'), 'utf8');
      for (const path of Object.keys(PUBLIC_PAGES)) {
        const target = path === '/' ? resolve(output, 'index.html') : resolve(output, path.slice(1), 'index.html');
        if (path !== '/') await mkdir(resolve(output, path.slice(1)), { recursive: true });
        await writeFile(target, renderSeoHtml(template, `${SITE_ORIGIN}${path}`), 'utf8');
      }
      // A top-level 404 prevents Cloudflare's default all-paths-200 SPA fallback.
      await writeFile(resolve(output, '404.html'), renderSeoHtml(template, `${SITE_ORIGIN}/__not_found__`), 'utf8');
      await validateBuild(output, config.root);
      config.logger.info('SEO: validated three public pages, sitemap, share image and noindex 404.');
    },
  };
}
