// Portal identities are independent. Never translate an operation into another
// role's workspace; an authenticated cross-portal visit must be forbidden.
export function portalPath(role, path) {
  const match = path.match(/^\/(staff|admin)(?=\/|[?#]|$)/);
  if (!match) return path;
  const requiredRole = match[1] === 'admin' ? 'ADMIN' : 'STAFF';
  return role === requiredRole ? path : '/403';
}
