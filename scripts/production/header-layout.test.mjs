import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../../src/components/layout/Navbar.jsx', import.meta.url), 'utf8');

test('header search is a compact trigger and its form is outside the navigation row', () => {
  const row = source.slice(source.indexOf('data-header-row'), source.indexOf('/* Search opens below'));
  assert.match(row, /ref=\{searchTriggerRef\}/);
  assert.doesNotMatch(row, /<form|<ItemSearchInput/);
  assert.match(source, /id="header-search-panel"[\s\S]*?absolute[^"]*top-full/);
  assert.match(source, /data-header-navigation className="[^"]*flex-wrap[^"]*min-w-0/);
  assert.match(source, /data-header-actions className="[^"]*shrink-0/);
});

test('header account keeps name in accessible trigger and dropdown rather than the top row', () => {
  assert.match(source, /aria-label=\{\x60Mở menu tài khoản của \$\{accountName\}\x60\}/);
  assert.match(source, /<Avatar name=\{accountName\}[^>]*\/>\s*<ChevronDown/);
  assert.match(source, /<p[^>]*>\{accountName\}<\/p>/);
  assert.doesNotMatch(source, /hidden 2xl:block[^"]*truncate/);
});

test('search retains suggestions and closes on navigation, selection and responsive changes', () => {
  assert.match(source, /getAttribute\('aria-controls'\)/);
  assert.match(source, /!suggestions\?\.contains\(e.target\)/);
  assert.match(source, /onSelect=\{item => \{ setSearchOpen\(false\); navigate\('\/items\/' \+ item.id\); \}\}/);
  assert.match(source, /matchMedia\('\(min-width: 1280px\)'\)/);
  assert.match(source, /setMobileMenuOpen\(false\); setUserDropdownOpen\(false\); setSearchOpen\(false\); \}, \[location.key\]/);
});
