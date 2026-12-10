import test from 'node:test';
import assert from 'node:assert/strict';
import { getSeoForPath, INDEXABLE_ROUTES, OG_IMAGE, SITE_ORIGIN } from './siteSeo.js';

test('public SEO metadata is unique, canonical and indexable on production', () => {
  const home = getSeoForPath('/');
  const guide = getSeoForPath('/guide');
  assert.notEqual(home.title, guide.title);
  assert.equal(home.indexable, true);
  assert.equal(home.canonical, `${SITE_ORIGIN}/`);
  assert.equal(home.image, OG_IMAGE);
  assert.equal(home.jsonLd.some(value => value['@type'] === 'WebSite'), true);
  assert.equal(guide.jsonLd.some(value => value['@type'] === 'WebPage'), true);
  assert.deepEqual(INDEXABLE_ROUTES, ['/', '/search', '/guide', '/campus']);
});

test('query variants and non-production hosts are not indexable', () => {
  assert.equal(getSeoForPath('/search', '?q=phone').robots, 'noindex,nofollow');
  assert.equal(getSeoForPath('/search', '', { hostname: 'preview.example.pages.dev' }).robots, 'noindex,nofollow');
  assert.equal(getSeoForPath('/search', '?q=phone').canonical, `${SITE_ORIGIN}/search/`);
});

test('private, item and unknown routes never expose indexable metadata', () => {
  for (const path of ['/login', '/profile', '/messages', '/admin/users', '/staff/items', '/items/19', '/not-found']) {
    const seo = getSeoForPath(path);
    assert.equal(seo.indexable, false, path);
    assert.match(seo.robots, /^noindex/);
    assert.deepEqual(seo.jsonLd, []);
  }
});
