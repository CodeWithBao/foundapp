import { HttpError, identifier, jsonObject } from '../http.ts';
import { ClaimsRepository, type ClaimReviewStatus, type WriteIssue } from '../repositories/claims.ts';
import { hasPermission, requirePermission, type Role } from '../security/permissions.ts';

export type ClaimActor = { id: number; role: Role };

function claimView({ request_digest, client_request_id, item_json, claimant_json, reviewer_json, evidences_json, ...row }:
  Awaited<ReturnType<ClaimsRepository['list']>>[number]) {
  return { ...row, ...(client_request_id ? { client_request_id } : {}), item: parse(item_json),
    claimant: parse(claimant_json), ...(reviewer_json ? { reviewer: parse(reviewer_json) } : {}),
    evidences: JSON.parse(evidences_json) };
}

function handoverView({ request_digest, client_request_id, evidence_images, item_json, recipient_json, staff_json, claim_json, ...row }:
  Awaited<ReturnType<ClaimsRepository['listHandovers']>>[number]) {
  return { ...row, ...(client_request_id ? { client_request_id } : {}), item: parse(item_json),
    recipient: parse(recipient_json), staff: parse(staff_json), claim: parse(claim_json),
    evidence_images: parse(evidence_images) ?? [] };
}

function parse(value: string | null) {
  return value === null ? null : JSON.parse(value);
}

function unsignedFilter(value: string | null) {
  if (!value || !/^\+?[0-9]+$/.test(value)) return null;
  const id = Number(value);
  return id > 0 && id <= 0xffffffff ? id : null;
}

export async function listClaims(repo: ClaimsRepository, actor: ClaimActor, query: URLSearchParams) {
  return (await repo.list({
    status: query.get('status') ?? '',
    claimantId: hasPermission(actor.role, 'claims.review') ? unsignedFilter(query.get('claimant_id')) : actor.id,
    itemId: unsignedFilter(query.get('item_id')),
  })).map(claimView);
}

export async function getClaim(repo: ClaimsRepository, actor: ClaimActor, id: number) {
  const scope = hasPermission(actor.role, 'claims.review') ? null : actor.id;
  const row = await repo.detail(id, scope);
  if (row) return claimView(row);
  if (scope !== null && await repo.exists(id)) throw new HttpError(403, 'FORBIDDEN', 'Access denied');
  throw new HttpError(404, 'NOT_FOUND', 'Claim not found');
}

export async function listHandovers(repo: ClaimsRepository, actor: ClaimActor) {
  requirePermission(actor.role, 'handovers.complete');
  return (await repo.listHandovers()).map(handoverView);
}

const invalid = () => new HttpError(400, 'INVALID_REQUEST', 'Dữ liệu gửi lên không hợp lệ.');
const conflict = () => new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key was already used with a different payload');
const keyPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/;

function requestKey(request: Request, value: unknown) {
  const body = value ?? '';
  const header = request.headers.get('Idempotency-Key') ?? '';
  const key = header || body;
  if (typeof body !== 'string' || (header && body && header !== body) ||
      (typeof key !== 'string' || (key && !keyPattern.test(key)))) {
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Invalid idempotency key (use 1-64 safe ASCII characters)');
  }
  return key || null;
}

// Preserve meaningful spaces and line breaks as Go does. Go JSON replaces
// unpaired UTF-16 surrogates on input, and the DB cannot represent NUL in text.
function text(value: unknown, max = Infinity, required = false) {
  const str = value ?? '';
  if (typeof str !== 'string' || (required && !str) || [...str].length > max || str.includes('\u0000')) throw invalid();
  return str.replace(/[\ud800-\udfff]/gu, '\ufffd');
}

function evidenceList(value: unknown) {
  if (value == null) return null;
  if (!Array.isArray(value)) throw invalid();
  return value.map(entry => text(entry));
}

function possibleAvatarIds(urls: string[] | null) {
  // Absolute, relative, query and fragment aliases must not let a public
  // avatar become evidence. Keep other legacy evidence strings/digests intact.
  return (urls ?? []).flatMap(url => {
    try {
      const base = 'https://evidence.invalid';
      const path = new URL(url, base).pathname;
      const normalized = new URL(decodeURIComponent(path), base).pathname;
      const match = /^\/api\/v1\/uploads\/([a-f0-9]{32})$/.exec(normalized);
      return match ? [match[1]] : [];
    } catch {
      return [];
    }
  });
}

async function goDigest(payload: Record<string, unknown>) {
  // Struct member order, nil vs empty slices, and Go's default JSON escaping
  // matter: migrated rows must accept a retry with their original Go digest.
  const escapes: Record<string, string> = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026',
    '\u2028': '\\u2028', '\u2029': '\\u2029' };
  const json = JSON.stringify(payload).replace(/[<>&\u2028\u2029]/g, char => escapes[char]);
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

const issueMessages: Record<WriteIssue, string> = {
  ITEM_MISSING: 'Item not found',
  OWN_ITEM: 'You cannot submit a claim for your own reported item',
  ITEM_UNAVAILABLE: 'Item is no longer available for claim',
  ACTIVE_CLAIM: 'You already have an active claim for this item',
  CLAIM_MISSING: 'Claim not found',
  FINALIZED: 'Claim is already finalized',
  MUST_APPROVE: 'Only approved claims can be prepared for or complete handover',
  WINNER_CONFLICT: 'The item already has a winning claim or has been returned',
  HANDOVER_CONFLICT: 'The claim or item already has a handover record',
  INVALID_EVIDENCE: 'Evidence must be an eligible image upload belonging to the current account',
  EVIDENCE_ATTACHED: 'Handover evidence must not be a post image',
};

function issueError(issue: WriteIssue) {
  return new HttpError(issue === 'WINNER_CONFLICT' || issue === 'HANDOVER_CONFLICT' ? 409 : 400, issue, issueMessages[issue]);
}

export async function submitClaim(repo: ClaimsRepository, actor: ClaimActor, request: Request) {
  const body = await jsonObject(request);
  const item = body.item_id;
  if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) throw invalid();
  const reason = text(body.reason, Infinity, true);
  const secret = text(body.secret_details);
  const evidence = evidenceList(body.evidences);
  const key = requestKey(request, body.client_request_id);
  const digest = await goDigest({ Item: item, Reason: reason, Secret: secret, Evidence: evidence });
  const result = await repo.submit({ actor: actor.id, item, reason, secret, evidence, possibleAvatarIds: possibleAvatarIds(evidence), key, digest });
  if (result.issue) throw issueError(result.issue);
  if (key !== null && result.row.request_digest !== digest) throw conflict();
  return claimView(result.row);
}

export async function reviewClaim(repo: ClaimsRepository, actor: ClaimActor, routeId: string, target: ClaimReviewStatus, request: Request) {
  requirePermission(actor.role, 'claims.review');
  const id = identifier(routeId);
  const body = request.body ? await jsonObject(request) : {};
  const issue = await repo.review(id, actor.id, target, text(body.note));
  if (issue) throw issueError(issue);
}

export async function completeHandover(repo: ClaimsRepository, actor: ClaimActor, routeId: string, request: Request) {
  requirePermission(actor.role, 'handovers.complete');
  const claim = identifier(routeId);
  const body = await jsonObject(request);
  const name = text(body.recipient_name, 100);
  const student = text(body.recipient_student_id, 50);
  const location = text(body.location, 255);
  const notes = text(body.notes);
  const images = evidenceList(body.evidence_images) ?? [];
  const legacyImage = text(body.evidence_image);
  if (legacyImage) images.push(legacyImage);
  const key = requestKey(request, body.client_request_id);
  const digest = await goDigest({ Claim: claim, Name: name, Student: student, Location: location, Notes: notes,
    Images: images.length ? images : null });
  const result = await repo.handover({ actor: actor.id, claim, name, student, location, notes,
    images: [...new Set(images)], key, digest });
  if (result.issue) throw issueError(result.issue);
  if (key !== null && result.row.request_digest !== digest) throw conflict();
  return handoverView(result.row);
}
