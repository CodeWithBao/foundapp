import { HttpError, identifier, jsonObject, success as jsonSuccess } from '../http.ts';
import { accountIdentityKey } from '../repositories/firestore-accounts.ts';
import { firestoreClaims } from '../repositories/firestore-claims.ts';
import type { Firestore } from '../repositories/firestore-claim-views.ts';
import type { Identity } from '../security/firebase.ts';

const base = '/api/v1/claims';
function success(data: unknown, status: number, message: string) {
  const response = jsonSuccess(data, status, message);
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.append('Vary', 'Authorization');
  return response;
}
const actions = {
  review: ['UNDER_REVIEW', 'Claim under review'], approve: ['APPROVED', 'Claim approved'],
  reject: ['REJECTED', 'Claim rejected'], ready: ['READY_FOR_HANDOVER', 'Claim ready for handover'],
} as const;
function invalid(): never { throw new HttpError(400, 'INVALID_REQUEST', 'Dữ liệu gửi lên không hợp lệ.'); }
function text(value: unknown, max = Infinity, required = false) {
  const str = value ?? '';
  if (typeof str !== 'string' || (required && !str) || [...str].length > max || str.includes('\0')) return invalid();
  return str.replace(/[\ud800-\udfff]/gu, '\ufffd');
}
function images(value: unknown) {
  if (value == null) return null;
  if (!Array.isArray(value)) return invalid();
  return value.map(entry => text(entry));
}
function uniqueImages(entries: string[] | null) {
  const result = [...new Set(entries ?? [])];
  if (result.length > 8) invalid();
  return result;
}
function unsigned(value: string | null) {
  if (!value || !/^\+?[0-9]+$/.test(value)) return null;
  const id = Number(value);
  return id > 0 && id <= 0xffffffff ? id : null;
}
function requestKey(request: Request, value: unknown) {
  const body = value ?? '';
  const header = request.headers.get('Idempotency-Key') ?? '';
  const key = header || body;
  if (typeof body !== 'string' || (header && body && header !== body) ||
      typeof key !== 'string' || (key && !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,63}$/.test(key))) {
    throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Invalid idempotency key (use 1-64 safe ASCII characters)');
  }
  return key || null;
}
function digest(payload: Record<string, unknown>) {
  const escapes: Record<string, string> = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029' };
  // Match Go encoding in the submission and handover DTOs, including nil vs [].
  return accountIdentityKey(JSON.stringify(payload).replace(/[<>&\u2028\u2029]/g, char => escapes[char]));
}

export async function handleFirestoreClaims(request: Request, path: string, db: Firestore,
  identify: () => Promise<Identity>): Promise<Response | undefined> {
  const route = /^\/api\/v1\/claims\/([^/]+)(?:\/(review|approve|reject|ready|handover))?$/.exec(path);
  if (request.method === 'GET' && (path === base || (route && !route[2]))) {
    const repo = firestoreClaims(db, await identify());
    if (path === base) {
      const query = new URL(request.url).searchParams;
      return success(await repo.list({ status: query.get('status') ?? '', claimantId: unsigned(query.get('claimant_id')),
        itemId: unsigned(query.get('item_id')) }), 200, 'Claims retrieved');
    }
    if (route![1] === 'handovers') return success(await repo.listHandovers(), 200, 'Handovers retrieved');
    return success(await repo.detail(identifier(route![1])), 200, 'Claim retrieved');
  }
  if (request.method === 'POST' && path === base) {
    const repo = firestoreClaims(db, await identify());
    const body = await jsonObject(request);
    const item = body.item_id;
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) return invalid();
    const reason = text(body.reason, Infinity, true);
    const secret = text(body.secret_details);
    const evidence = images(body.evidences);
    const key = requestKey(request, body.client_request_id);
    return success(await repo.submit({ item, reason, secret, evidence: uniqueImages(evidence), key,
      digest: await digest({ Item: item, Reason: reason, Secret: secret, Evidence: evidence }) }), 201, 'Claim submitted successfully');
  }
  if (request.method === 'POST' && route?.[2] === 'handover') {
    const repo = firestoreClaims(db, await identify());
    const claim = identifier(route[1]);
    const body = await jsonObject(request);
    const name = text(body.recipient_name, 100);
    const student = text(body.recipient_student_id, 50);
    const location = text(body.location, 255);
    const notes = text(body.notes);
    const evidence = images(body.evidence_images) ?? [];
    const legacy = text(body.evidence_image);
    if (legacy) evidence.push(legacy);
    const key = requestKey(request, body.client_request_id);
    return success(await repo.handover({ claim, name, student, location, notes, images: uniqueImages(evidence), key,
      digest: await digest({ Claim: claim, Name: name, Student: student, Location: location, Notes: notes,
        Images: evidence.length ? evidence : null }) }), 200, 'Handover completed');
  }
  if (request.method === 'PUT' && route?.[2] && route[2] !== 'handover') {
    const repo = firestoreClaims(db, await identify());
    const claim = identifier(route[1]);
    const [target, message] = actions[route[2] as keyof typeof actions];
    const body = request.body ? await jsonObject(request) : {};
    const note = text(body.note);
    const key = requestKey(request, body.client_request_id);
    // The legacy review DTO ignores evidence; only submit/handover can link evidence.
    await repo.review({ claim, target, note, key, digest: await digest({ Claim: claim, Status: target, Note: note }) });
    return success(null, 200, message);
  }
  return undefined;
}
