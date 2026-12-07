import { identifier, success } from '../http.ts';
import { ClaimsRepository } from '../repositories/claims.ts';
import type { Role } from '../security/permissions.ts';
import { completeHandover, getClaim, listClaims, listHandovers, reviewClaim, submitClaim } from '../services/claims.ts';

const claimsPath = '/api/v1/claims';
const reviewActions = {
  review: ['UNDER_REVIEW', 'Claim under review'],
  approve: ['APPROVED', 'Claim approved'],
  reject: ['REJECTED', 'Claim rejected'],
  ready: ['READY_FOR_HANDOVER', 'Claim ready for handover'],
} as const;

export async function handleClaims(
  request: Request,
  path: string,
  db: D1Database,
  authenticate: () => Promise<{ id: number; role: Role }>,
): Promise<Response | undefined> {
  const repo = new ClaimsRepository(db);
  if (request.method === 'GET') {
    if (path === claimsPath) {
      return success(await listClaims(repo, await authenticate(), new URL(request.url).searchParams), 200, 'Claims retrieved');
    }
    if (path === `${claimsPath}/handovers`) {
      return success(await listHandovers(repo, await authenticate()), 200, 'Handovers retrieved');
    }
    const detail = /^\/api\/v1\/claims\/([^/]+)$/.exec(path);
    if (detail) return success(await getClaim(repo, await authenticate(), identifier(detail[1])), 200, 'Claim retrieved');
  }
  if (request.method === 'POST') {
    if (path === claimsPath) return success(await submitClaim(repo, await authenticate(), request), 201, 'Claim submitted successfully');
    const handover = /^\/api\/v1\/claims\/([^/]+)\/handover$/.exec(path);
    if (handover) {
      return success(await completeHandover(repo, await authenticate(), handover[1], request), 200, 'Handover completed');
    }
  }
  if (request.method === 'PUT') {
    const transition = /^\/api\/v1\/claims\/([^/]+)\/(review|approve|reject|ready)$/.exec(path);
    if (transition) {
      const [status, message] = reviewActions[transition[2] as keyof typeof reviewActions];
      await reviewClaim(repo, await authenticate(), transition[1], status, request);
      return success(null, 200, message);
    }
  }
  return undefined;
}
