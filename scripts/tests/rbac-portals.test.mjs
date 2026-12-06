import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { transformWithOxc } from 'vite';
import { Children } from 'react';
import { Routes, createRoutesFromElements, matchRoutes } from 'react-router-dom';
import { portalPath } from '../../src/routes/portalPaths.js';
import { hasPermission, PERMISSIONS, PERMISSION_ROLES } from '../../src/routes/permissions.js';

const root = new URL('../../', import.meta.url);
const dataModule = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const contextUrl = dataModule(`
  export const state = { user: null, loading: false, location: { pathname: '/', search: '', hash: '' } };
  export function useAuth() { return state; }
  export function useLocation() { return state.location; }
  export function Navigate() { return null; }
`);
const { state, Navigate } = await import(contextUrl);

// Compile the real JSX, mocking only context/hooks and page implementations.
// This checks actual route definitions and guard behavior without browser or API.
async function compileModule(relativePath, resolveImport) {
  const source = await readFile(new URL(relativePath, root), 'utf8');
  const { code } = await transformWithOxc(source, relativePath, { jsx: { runtime: 'automatic' } });
  return dataModule(code.replace(/from\s+(["'])([^"']+)\1/g, (_, quote, specifier) => {
    const resolved = specifier === 'react/jsx-runtime'
      ? import.meta.resolve(specifier)
      : resolveImport(specifier);
    return `from ${quote}${resolved}${quote}`;
  }));
}
const guardsUrl = await compileModule('src/routes/guards.jsx', specifier => {
  if (specifier === 'react-router-dom' || specifier.includes('AuthContext')) return contextUrl;
  if (specifier === './portalPaths') return new URL('src/routes/portalPaths.js', root).href;
  if (specifier === './permissions') return new URL('src/routes/permissions.js', root).href;
  throw new Error(`Unexpected guard dependency: ${specifier}`);
});
const { ProtectedRoute, RoleRoute } = await import(guardsUrl);
const appUrl = await compileModule('src/App.jsx', specifier => {
  if (specifier === 'react-router-dom') return import.meta.resolve(specifier);
  if (specifier === './routes/guards') return guardsUrl;
  if (specifier === './routes/permissions') return new URL('src/routes/permissions.js', root).href;
  if (specifier === './constants') return new URL('src/constants/index.js', root).href;
  const name = specifier.split('/').at(-1).replace(/\W/g, '');
  return dataModule(`export function ${name}() { return null; } export default ${name};`);
});
const { default: App } = await import(appUrl);
function findRoutes(element) {
  if (element?.type === Routes) return element;
  for (const child of Children.toArray(element?.props?.children)) {
    const found = findRoutes(child);
    if (found) return found;
  }
  return null;
}
const routesElement = findRoutes(App());
assert.ok(routesElement, 'App must render Routes');
const routes = createRoutesFromElements(routesElement.props.children);

function setContext(role, path, loading = false) {
  const url = new URL(path, 'https://unifind.test');
  state.user = role ? { id: 1, role } : null;
  state.loading = loading;
  state.location = { pathname: url.pathname, search: url.search, hash: url.hash, state: { preserved: true } };
}
function guardOutcome(role, path) {
  setContext(role, path);
  const matches = matchRoutes(routes, state.location);
  assert.ok(matches, `route match for ${path}`);
  for (const { route } of matches) {
    const element = route.element;
    if (element?.type === RoleRoute) {
      const result = RoleRoute(element.props);
      if (result?.type === Navigate) return result;
    }
  }
  return matches.at(-1).route.element;
}

test('permissions explicitly separate ADMIN governance and STAFF operations', () => {
  const adminActions = ['users.read', 'users.ban', 'users.delete', 'users.restore', 'roles.manage', 'system.configure', 'audit.read', 'statistics.read', 'content.moderate'];
  const staffActions = ['inventory.manage', 'claims.review', 'handovers.complete', 'tickets.respond'];
  assert.deepEqual(Object.values(PERMISSIONS).sort(), [...adminActions, ...staffActions].sort());
  for (const permission of adminActions) {
    assert.equal(hasPermission('ADMIN', permission), true, permission);
    assert.equal(hasPermission('STAFF', permission), false, permission);
  }
  for (const permission of staffActions) {
    assert.equal(hasPermission('STAFF', permission), true, permission);
    assert.equal(hasPermission('ADMIN', permission), false, permission);
  }
  for (const role of ['USER', 'GUEST', '', null, undefined, 'admin']) {
    for (const permission of [...adminActions, ...staffActions]) assert.equal(hasPermission(role, permission), false);
  }
  for (const permission of ['unknown', '__proto__', 'constructor', undefined]) {
    assert.equal(hasPermission('ADMIN', permission), false);
  }
  assert.equal(Object.isFrozen(PERMISSION_ROLES), true);
  assert.equal(Object.values(PERMISSION_ROLES).every(Object.isFrozen), true);
});

test('portal paths deny cross-role access, including queries and nested operations', () => {
  for (const suffix of ['', '/', '?status=PENDING#review', '/items', '/claims', '/claims/42?tab=proof#image', '/handovers', '/tickets', '/unknown']) {
    assert.equal(portalPath('ADMIN', `/staff${suffix}`), '/403');
    assert.equal(portalPath('STAFF', `/staff${suffix}`), `/staff${suffix}`);
    assert.equal(portalPath('STAFF', `/admin${suffix}`), '/403');
    assert.equal(portalPath('ADMIN', `/admin${suffix}`), `/admin${suffix}`);
    for (const role of ['USER', null, undefined, 'unknown']) {
      assert.equal(portalPath(role, `/staff${suffix}`), '/403');
      assert.equal(portalPath(role, `/admin${suffix}`), '/403');
    }
  }
  for (const role of ['ADMIN', 'STAFF', 'USER', null]) {
    for (const path of ['/', '/search?q=phone', '/items/4', '/guide', '/campus', '/profile', '/staffing', '/administrator']) {
      assert.equal(portalPath(role, path), path);
    }
  }
});

test('real App staff branches are STAFF-only, never remapped into admin operations', () => {
  for (const path of ['/staff', '/staff/items', '/staff/claims', '/staff/claims/42?tab=proof#image', '/staff/handovers', '/staff/tickets', '/staff/unknown']) {
    for (const role of ['ADMIN', 'USER', 'UNKNOWN']) {
      const result = guardOutcome(role, path);
      assert.equal(result.type, Navigate);
      assert.equal(result.props.to, '/403');
      assert.equal(result.props.replace, true);
    }
    assert.notEqual(guardOutcome('STAFF', path)?.type, Navigate);
  }
});

test('real App admin branches are ADMIN-only and have no staff aliases', () => {
  for (const path of ['/admin', '/admin/users', '/admin/posts', '/admin/reports', '/admin/categories', '/admin/locations', '/admin/settings', '/admin/statistics', '/admin/audit-logs', '/admin/unknown']) {
    assert.equal(guardOutcome('STAFF', path).props.to, '/403');
    assert.equal(guardOutcome('USER', path).props.to, '/403');
    assert.notEqual(guardOutcome('ADMIN', path)?.type, Navigate);
  }
  for (const path of ['/admin/items', '/admin/claims', '/admin/claims/42', '/admin/handovers', '/admin/tickets']) {
    assert.equal(guardOutcome('ADMIN', path).type.name, 'NotFoundPage', path);
  }
});

test('guards preserve anonymous login return location and wait for session loading', () => {
  for (const path of ['/staff/claims/42?tab=proof#image', '/admin/users']) {
    const result = guardOutcome(null, path);
    assert.equal(result.props.to, '/login');
    assert.deepEqual(result.props.state.from, state.location);
  }
  setContext('ADMIN', '/staff/items', true);
  const loading = RoleRoute({ roles: ['STAFF'], children: 'staff-only' });
  assert.equal(loading.props.role, 'status');
  assert.notEqual(loading, 'staff-only');
  setContext(null, '/profile?edit=true');
  assert.equal(ProtectedRoute({ children: 'profile' }).props.to, '/login');
  setContext('USER', '/profile');
  assert.equal(ProtectedRoute({ children: 'profile' }), 'profile');
});

test('permission gates fail closed even without an explicit role list', () => {
  setContext('ADMIN', '/');
  assert.equal(RoleRoute({ permission: PERMISSIONS.INVENTORY_MANAGE, children: 'inventory' }).props.to, '/403');
  assert.equal(RoleRoute({ permission: PERMISSIONS.USERS_READ, children: 'users' }), 'users');
  assert.equal(RoleRoute({ permission: 'unknown', children: 'unknown' }).props.to, '/403');
  setContext('STAFF', '/');
  assert.equal(RoleRoute({ permission: PERMISSIONS.USERS_READ, children: 'users' }).props.to, '/403');
  assert.equal(RoleRoute({ permission: PERMISSIONS.CLAIMS_REVIEW, children: 'claims' }), 'claims');
});

test('public routes remain public and protected user routes remain protected', () => {
  const publicPages = { '/': 'HomePage', '/search': 'SearchPage', '/items/42': 'ItemDetailPage', '/campus': 'CampusMapPage', '/guide': 'GuidePage', '/login': 'LoginPage', '/register': 'RegisterPage' };
  for (const [path, page] of Object.entries(publicPages)) {
    const matches = matchRoutes(routes, path);
    assert.equal(matches.at(-1).route.element.type.name, page);
    assert.equal(matches.some(({ route }) => route.element?.type === RoleRoute), false);
  }
  for (const path of ['/profile', '/saved-items', '/report-lost', '/report-found', '/my-posts', '/my-claims', '/matches', '/notifications', '/messages', '/student-card']) {
    assert.equal(matchRoutes(routes, path).at(-1).route.element.type, ProtectedRoute, path);
  }
});

test('admin navigation/dashboard never link or fetch staff operations', async () => {
  for (const file of ['src/components/layout/AdminLayout.jsx', 'src/pages/admin/AdminDashboard.jsx', 'src/pages/admin/AdminStatistics.jsx']) {
    const source = await readFile(new URL(file, root), 'utf8');
    assert.doesNotMatch(source, /["'`]\/(?:admin|staff)\/(?:items|claims|handovers|tickets)(?:[/"'`?#]|$)/, file);
    assert.doesNotMatch(source, /claimService|\.getClaims\(|\.getHandovers\(/, file);
  }
});

test('staff screens consume related users, not directories or admin APIs', async () => {
  for (const page of ['StaffItems', 'StaffDashboard', 'StaffClaims', 'StaffClaimDetail', 'StaffHandovers']) {
    const source = await readFile(new URL(`src/pages/staff/${page}.jsx`, root), 'utf8');
    assert.doesNotMatch(source, /userService|\.getUsers\(|adminService|\/admin\//, page);
  }
  const items = await readFile(new URL('src/pages/staff/StaffItems.jsx', root), 'utf8');
  assert.match(items, /const author = item\.user;/);
});
