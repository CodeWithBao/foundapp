import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { classifyRoute, NOINDEX_ROBOTS, PUBLIC_PAGES, SITE_ORIGIN } from '../../src/seo/metadata.js';
import { renderSeoHtml } from '../../src/seo/html.js';
import { validateBuild, validateSource } from './validate.mjs';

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
      if (config.command === 'build') await validateSource(config.root);
    },
    buildEnd(error) { buildFailed = Boolean(error); },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        // Dev request metadata is applied again with its actual non-production
        // origin by our document middleware above. Build uses the verified site.
        return renderSeoHtml(html, `${SITE_ORIGIN}/`);
      },
    },
    async closeBundle() {
      if (buildFailed || config.command !== 'build' || !config.build.write || config.build.ssr) return;
      const output = resolve(config.root, config.build.outDir);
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
