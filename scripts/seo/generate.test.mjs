import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const dist = path.resolve('dist');

async function read(name) {
  return readFile(path.join(dist, name), 'utf8');
}

test('build artifact contains crawl controls and an explicit 404 document', async () => {
  const robots = await read('robots.txt');
  const sitemap = await read('sitemap.xml');
  const notFound = await read('404.html');
  assert.match(robots, /Sitemap: https:\/\/unifind-dntu\.pages\.dev\/sitemap\.xml/);
  assert.doesNotMatch(robots, /Allow: \/api\//);
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.match(sitemap, /https:\/\/unifind-dntu\.pages\.dev\//);
  assert.doesNotMatch(sitemap, /\/profile|\/messages|\/admin|\/staff|\/items\//);
  assert.match(notFound, /noindex,follow/);
});

test('llms.txt lists only public, indexable resources', async () => {
  const llms = await read('llms.txt');
  assert.match(llms, /^# UniFind DNTU/m);
  for (const route of ['/', '/search/', '/guide/', '/campus/']) {
    assert.ok(llms.includes(`https://unifind-dntu.pages.dev${route}`), route);
  }
  assert.doesNotMatch(llms, /\/profile|\/messages|\/admin|\/staff|\/my-posts|\/my-claims/i);
});

test('static public route documents expose unique SEO head and crawlable initial content', async () => {
  const routes = [
    ['index.html', 'UniFind DNTU | Tìm đồ thất lạc tại DNTU', 'https://unifind-dntu.pages.dev/'],
    ['search/index.html', 'Tìm đồ thất lạc DNTU | UniFind DNTU', 'https://unifind-dntu.pages.dev/search/'],
    ['guide/index.html', 'Hướng dẫn tìm đồ thất lạc DNTU | UniFind DNTU', 'https://unifind-dntu.pages.dev/guide/'],
    ['campus/index.html', 'Bản đồ campus DNTU | UniFind DNTU', 'https://unifind-dntu.pages.dev/campus/'],
  ];
  for (const [file, title, canonical] of routes) {
    const html = await read(file);
    assert.match(html, new RegExp(`<title>${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/title>`));
    assert.match(html, new RegExp(`<link rel="canonical" href="${canonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(html, /property="og:image"/);
    assert.match(html, /name="twitter:card" content="summary_large_image"/);
    assert.match(html, /<h1>/);
    const hasHomeHeroPreload = /preload[^>]+campus_colorful_building/.test(html);
    const hasDesktopBackdropPreload = /preload[^>]+dntu-campus-clean-(?:1280|1920)\.webp/.test(html);
    const hasMobileBackdropPreload = /preload[^>]+dntu-campus-clean-640\.webp/.test(html);
    if (file === 'index.html') {
      assert.equal(hasHomeHeroPreload, true);
      assert.equal(hasDesktopBackdropPreload, false);
    } else if (file === 'search/index.html' || file === 'guide/index.html' || file === 'campus/index.html') {
      assert.equal(hasHomeHeroPreload, false);
      assert.equal(hasDesktopBackdropPreload, true);
    } else {
      assert.equal(hasHomeHeroPreload, false);
      assert.equal(hasDesktopBackdropPreload, false);
    }
    assert.equal(hasMobileBackdropPreload, false);
  }
});

test('non-indexable route documents remain visible to the React app', async () => {
  for (const file of ['items/index.html', 'login/index.html', 'admin/login/index.html', 'register/index.html', 'profile/index.html', 'messages/index.html', 'admin/users/index.html', 'staff/items/index.html', '403/index.html']) {
    const html = await read(file);
    assert.match(html, /name="robots" content="noindex,nofollow"/);
    assert.doesNotMatch(html, /id="seo-static-content"/);
    assert.doesNotMatch(html, /password|student_id|phone|email/i);
  }
});
