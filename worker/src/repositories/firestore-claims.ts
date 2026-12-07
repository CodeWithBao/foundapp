import { HttpError } from '../http.ts';
import { type Identity } from '../security/firebase.ts';
import { hasPermission, requirePermission, type Permission } from '../security/permissions.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { accountIdentityKey, firestoreAccounts } from './firestore-accounts.ts';
import { notificationCreateWrite } from './firestore-account-data.ts';
import { previewMediaMetadata } from './preview-media-metadata.ts';
import type { FirestoreDocument, FirestoreWrite } from './firestore.ts';
import { array, bool, boolean, checked, chronological, claimRow, claimViews, corrupt, documentId, evidencePath,
  handoverRow, int, isNull, map, nil, number, optionalText, readText, statusOf, text, time,
  type ClaimStatus, type Fields, type Firestore, type ReviewStatus } from './firestore-claim-views.ts';

// Write these collections together. For a future legacy import, seed counters at historical maxima,
// backfill the active pair and winning claim/handover pointers, and reconcile evidence before enabling writes.
const claims = 'claims';
const handovers = 'handover_records';
const pairs = 'claim_active_pairs';
const outcomes = 'claim_item_outcomes';
const requests = 'claim_requests';
const counters = 'counters';
const listMax = 100;

const issues = {
  ITEM_MISSING: 'Item not found', OWN_ITEM: 'You cannot submit a claim for your own reported item',
  ITEM_UNAVAILABLE: 'Item is no longer available for claim', ACTIVE_CLAIM: 'You already have an active claim for this item',
  CLAIM_MISSING: 'Claim not found', FINALIZED: 'Claim is already finalized',
  MUST_APPROVE: 'Only approved claims can be prepared for or complete handover',
  WINNER_CONFLICT: 'The item already has a winning claim or has been returned',
  HANDOVER_CONFLICT: 'The claim or item already has a handover record',
  INVALID_EVIDENCE: 'Evidence must be an eligible image upload belonging to the current account',
  IDEMPOTENCY_CONFLICT: 'Idempotency key was already used with a different payload',
} as const;
function fail(issue: keyof typeof issues): never {
  throw new HttpError(['IDEMPOTENCY_CONFLICT', 'WINNER_CONFLICT', 'HANDOVER_CONFLICT'].includes(issue) ? 409 : 400, issue, issues[issue]);
}
function missing(): never { throw new HttpError(404, 'NOT_FOUND', 'Claim not found'); }
function budget(): never { throw new HttpError(503, 'FIRESTORE_CLAIM_READ_LIMIT', 'Claim query exceeds the supported Firestore read budget.'); }
const isWinner = (status: ClaimStatus) => status === 'APPROVED' || status === 'READY_FOR_HANDOVER' || status === 'COMPLETED';

type Retry = { key: string | null; digest: string };
type Submit = Retry & { item: number; reason: string; secret: string; evidence: string[] };
type Review = Retry & { claim: number; target: ReviewStatus; note: string };
type Handover = Retry & { claim: number; name: string; student: string; location: string; notes: string; images: string[] };
type Filter = { status: string; claimantId: number | null; itemId: number | null };

export function firestoreClaims(db: Firestore, identity: Identity) {
  const authenticate = (tx?: string) => requireFirestoreAccount(firestoreAccounts({ name: db.name, transact: db.transact,
    get: async (collection, id) => {
      // Bind the shared authorization logic to this attempt's snapshot (including retries).
      const doc = await db.get(collection, id, tx);
      if (doc) checked(db, collection, id, doc);
      return doc;
    } }), identity);

  async function load(collection: string, id: number | string, tx?: string) {
    const doc = await db.get(collection, String(id), tx);
    return doc ? { doc, fields: checked(db, collection, id, doc) } : null;
  }
  function put(collection: string, id: string | number, fields: Fields, previous?: FirestoreDocument): FirestoreWrite {
    if (previous && !previous.updateTime) return corrupt();
    return { update: { name: db.name(collection, String(id)), fields },
      currentDocument: previous ? { updateTime: previous.updateTime! } : { exists: false } };
  }
  async function allocate(collection: string, tx: string, count = 1) {
    const previous = await load(counters, collection, tx);
    const last = previous ? number(previous.fields.last_id, 0) : 0;
    if (!Number.isSafeInteger(last + count)) return corrupt();
    return { id: last + 1, write: put(counters, collection, { ...previous?.fields, last_id: int(last + count) }, previous?.doc) };
  }
  async function receipt(operation: 'submit' | 'review' | 'handover', actor: number, input: Retry, tx: string) {
    const id = input.key === null ? null : await accountIdentityKey(`${operation}:${actor}:${input.key}`);
    const stored = id === null ? null : await load(requests, id, tx);
    if (stored) {
      if (number(stored.fields.actor_id) !== actor || readText(stored.fields.operation) !== operation ||
          readText(stored.fields.client_request_id) !== input.key) return corrupt();
      if (readText(stored.fields.request_digest) !== input.digest) fail('IDEMPOTENCY_CONFLICT');
    }
    return {
      replay: stored ? number(stored.fields.entity_id) : null,
      save: (entity: number, now: string) => id === null ? [] : [put(requests, id, {
        actor_id: int(actor), operation: text(operation), client_request_id: text(input.key!), request_digest: text(input.digest),
        entity_id: int(entity), created_at: time(now),
      })],
    };
  }
  async function pair(item: number, actor: number, tx: string) {
    const id = `${item}_${actor}`;
    const current = await load(pairs, id, tx);
    const active = current && !isNull(current.fields.claim_id) ? number(current.fields.claim_id) : null;
    return { active, write: (claim: number | null) => put(pairs, id, { claim_id: claim === null ? nil : int(claim) }, current?.doc) };
  }
  async function outcome(item: number, tx: string) {
    const current = await load(outcomes, item, tx);
    const winner = current && !isNull(current.fields.winner_claim_id) ? number(current.fields.winner_claim_id) : null;
    const record = current && !isNull(current.fields.handover_id) ? number(current.fields.handover_id) : null;
    if (record !== null && winner === null) return corrupt();
    return { winner, record, write: (claimId: number | null, handoverId: number | null = null) => put(outcomes, item, {
      winner_claim_id: claimId === null ? nil : int(claimId), handover_id: handoverId === null ? nil : int(handoverId),
    }, current?.doc) };
  }
  async function targetClaim(id: number, tx: string) {
    const row = await load(claims, id, tx);
    if (!row || !isNull(row.fields.deleted_at)) fail('CLAIM_MISSING');
    return row;
  }
  async function targetItem(id: number, tx: string) {
    const row = await load('items', id, tx);
    if (!row || !isNull(row.fields.deleted_at)) fail('ITEM_MISSING');
    return row;
  }
  async function evidenceWrites(urls: string[], actor: number, scope: 'claim' | 'handover', id: number, tx: string) {
    const metadata = previewMediaMetadata(db);
    const writes: FirestoreWrite[] = [];
    for (const url of urls) {
      const mediaId = evidencePath.exec(url)?.[1];
      if (!mediaId) fail('INVALID_EVIDENCE');
      const write = await metadata.prepareLink(mediaId, actor, 'evidence', scope, id, tx).catch(error => {
        if (error instanceof HttpError && error.status === 400 && error.code === 'INVALID_REQUEST') fail('INVALID_EVIDENCE');
        throw error;
      });
      if (!write) fail('INVALID_EVIDENCE');
      writes.push(write);
    }
    return writes;
  }
  function audit(id: string, actor: number, action: string, entity: string, entityId: number, description: string, now: string) {
    return put('audit_logs', id, { user_id: int(actor), action: text(action), entity: text(entity),
      entity_id: int(entityId), description: text(description), created_at: time(now) });
  }
  function staff(role: Awaited<ReturnType<typeof authenticate>>['role'], permission: Permission) { requirePermission(role, permission); }

  return {
    async list({ status, claimantId, itemId }: Filter) {
      const actor = await authenticate();
      const canReview = hasPermission(actor.role, 'claims.review');
      const scope = canReview ? claimantId : actor.id;
      const filters = [{ field: 'deleted_at', isNull: true } as const,
        ...(status ? [{ field: 'status', equal: { stringValue: status } }] : []),
        ...(scope !== null ? [{ field: 'claimant_id', equal: { integerValue: String(scope) } }] : []),
        ...(itemId !== null ? [{ field: 'item_id', equal: { integerValue: String(itemId) } }] : []),
      ];
      const docs = await db.runQuery(claims, filters, listMax + 1);
      if (docs.length > listMax) budget();
      const seen = new Set<number>();
      const rows = docs.map(doc => {
        const id = documentId(db, claims, doc);
        const f = checked(db, claims, id, doc);
        if (seen.has(id) || !isNull(f.deleted_at) || (scope !== null && number(f.claimant_id) !== scope) ||
            (itemId !== null && number(f.item_id) !== itemId) || (status && readText(f.status) !== status)) return corrupt();
        seen.add(id);
        return claimRow(id, f);
      }).sort(chronological);
      const views = claimViews(db);
      const result = [];
      for (const row of rows) result.push(await views.claim(row));
      // A privileged query may span several fetches; do not return it if the role was removed while assembling it.
      if (canReview && scope !== actor.id) {
        const current = await authenticate();
        if (current.id !== actor.id) return corrupt();
        staff(current.role, 'claims.review');
      }
      return result;
    },
    async detail(id: number) {
      return db.transact(async tx => {
        const actor = await authenticate(tx);
        const doc = await load(claims, id, tx);
        if (!doc || !isNull(doc.fields.deleted_at)) return missing();
        if (number(doc.fields.claimant_id) !== actor.id && !hasPermission(actor.role, 'claims.review')) {
          throw new HttpError(403, 'FORBIDDEN', 'Access denied');
        }
        return { result: await claimViews(db, tx).claim(claimRow(id, doc.fields)), writes: [] };
      });
    },
    async listHandovers() {
      const actor = await authenticate();
      staff(actor.role, 'handovers.complete');
      const docs = await db.runQuery(handovers, [{ field: 'deleted_at', isNull: true }], listMax + 1);
      if (docs.length > listMax) budget();
      const views = claimViews(db);
      const seen = new Set<number>();
      const rows = docs.map(doc => {
        const id = documentId(db, handovers, doc);
        const f = checked(db, handovers, id, doc);
        if (seen.has(id) || !isNull(f.deleted_at)) return corrupt();
        seen.add(id);
        return handoverRow(id, f);
      }).sort(chronological);
      const result = [];
      for (const row of rows) result.push(await views.handover(row));
      const current = await authenticate();
      if (actor.id !== current.id) return corrupt();
      staff(current.role, 'handovers.complete');
      return result;
    },
    submit(input: Submit) {
      return db.transact(async tx => {
        const actor = await authenticate(tx);
        const views = claimViews(db, tx);
        const retry = await receipt('submit', actor.id, input, tx);
        if (retry.replay !== null) {
          const existing = await targetClaim(retry.replay, tx);
          const row = claimRow(retry.replay, existing.fields);
          if (row.claimant_id !== actor.id || row.item_id !== input.item || row.client_request_id !== input.key) return corrupt();
          return { result: await views.claim(row), writes: [] };
        }
        const item = await targetItem(input.item, tx);
        const owner = number(item.fields.user_id);
        if (owner === actor.id) fail('OWN_ITEM');
        if (boolean(item.fields.is_hidden) || boolean(item.fields.is_locked) ||
            !['LOST', 'FOUND'].includes(readText(item.fields.status))) fail('ITEM_UNAVAILABLE');
        const itemOutcome = await outcome(input.item, tx);
        if (itemOutcome.winner !== null) fail('ITEM_UNAVAILABLE');
        const current = await pair(input.item, actor.id, tx);
        if (current.active !== null) fail('ACTIVE_CLAIM');
        const { id, write: sequence } = await allocate(claims, tx);
        const links = await evidenceWrites(input.evidence, actor.id, 'claim', id, tx);
        const evidenceIds = links.length ? await allocate('claim_evidences', tx, links.length) : null;
        const now = new Date().toISOString();
        const fields = {
          id: int(id), item_id: int(input.item), claimant_id: int(actor.id), reason: text(input.reason), secret_details: text(input.secret),
          status: text('PENDING'), review_note: text(''), reviewed_by: nil, deleted_at: nil, revision: int(0),
          client_request_id: input.key === null ? nil : text(input.key), created_at: time(now), updated_at: time(now),
          evidences: array(input.evidence.map((url, index) => map({ id: int(evidenceIds!.id + index), claim_id: int(id), image_url: text(url), description: text('') }))),
        };
        views.remember('items', input.item, item.fields);
        return { result: await views.claim(claimRow(id, fields)), writes: [put(claims, id, fields), sequence, current.write(id),
          ...links, ...(evidenceIds ? [evidenceIds.write] : []), ...retry.save(id, now),
          notificationCreateWrite(db, `claim_${id}_created`, { userId: owner, title: 'Yêu cầu nhận đồ mới', message: `Yêu cầu nhận đồ #${id}`,
            type: 'CLAIM_CREATED', relatedId: id, createdAt: now }),
        ] };
      });
    },
    review(input: Review) {
      return db.transact(async tx => {
        const actor = await authenticate(tx);
        staff(actor.role, 'claims.review');
        const retry = await receipt('review', actor.id, input, tx);
        if (retry.replay !== null) {
          if (retry.replay !== input.claim) return corrupt();
          return { result: null, writes: [] };
        }
        const claim = await targetClaim(input.claim, tx);
        const itemId = number(claim.fields.item_id);
        const claimant = number(claim.fields.claimant_id);
        const item = await targetItem(itemId, tx);
        const current = statusOf(claim.fields.status);
        const { target } = input;
        if (current === 'COMPLETED' || current === 'REJECTED') fail('FINALIZED');
        if (isWinner(current) && target !== 'REJECTED' && target !== 'READY_FOR_HANDOVER') fail('WINNER_CONFLICT');
        if (target === 'READY_FOR_HANDOVER' && current !== 'APPROVED') fail('MUST_APPROVE');
        const active = await pair(itemId, claimant, tx);
        if (active.active !== input.claim) return corrupt();
        const state = await outcome(itemId, tx);
        if (isWinner(current) !== (state.winner === input.claim) || (isWinner(current) && state.record !== null)) return corrupt();
        if (target === 'APPROVED' && (state.winner !== null || readText(item.fields.status) === 'RETURNED')) fail('WINNER_CONFLICT');
        if (target === 'READY_FOR_HANDOVER' && readText(item.fields.status) === 'RETURNED') fail('WINNER_CONFLICT');
        const rev = number(claim.fields.revision, 0) + 1;
        if (!Number.isSafeInteger(rev)) return corrupt();
        const now = new Date().toISOString();
        const event = `claim_${input.claim}_review_${rev}`;
        const writes: FirestoreWrite[] = [put(claims, input.claim, { ...claim.fields, status: text(target), review_note: text(input.note),
          reviewed_by: int(actor.id), revision: int(rev), updated_at: time(now) }, claim.doc), ...retry.save(input.claim, now),
          audit(event, actor.id, `CLAIM_${target}`, 'claim', input.claim, 'Claim review status changed', now),
          notificationCreateWrite(db, event, { userId: claimant, title: 'Trạng thái yêu cầu nhận đồ đã thay đổi', message: target,
            type: 'CLAIM_UPDATED', relatedId: input.claim, createdAt: now }),
        ];
        if (target === 'REJECTED') {
          writes.push(active.write(null));
          if (state.winner === input.claim) writes.push(state.write(null));
        }
        if (target === 'APPROVED') {
          writes.push(state.write(input.claim), put('items', itemId, { ...item.fields, is_locked: bool(true), updated_at: time(now) }, item.doc));
        }
        return { result: null, writes };
      });
    },
    handover(input: Handover) {
      return db.transact(async tx => {
        const actor = await authenticate(tx);
        staff(actor.role, 'handovers.complete');
        const views = claimViews(db, tx);
        const retry = await receipt('handover', actor.id, input, tx);
        if (retry.replay !== null) {
          const existing = await load(handovers, retry.replay, tx);
          if (!existing || !isNull(existing.fields.deleted_at)) return corrupt();
          const row = handoverRow(retry.replay, existing.fields);
          if (row.staff_id !== actor.id || row.claim_id !== input.claim || row.client_request_id !== input.key) return corrupt();
          return { result: await views.handover(row), writes: [] };
        }
        const claim = await targetClaim(input.claim, tx);
        const itemId = number(claim.fields.item_id);
        const recipient = number(claim.fields.claimant_id);
        const current = statusOf(claim.fields.status);
        const item = await targetItem(itemId, tx);
        const state = await outcome(itemId, tx);
        if (state.record !== null) fail('HANDOVER_CONFLICT');
        if ((current !== 'APPROVED' && current !== 'READY_FOR_HANDOVER') || readText(item.fields.status) === 'RETURNED') fail('MUST_APPROVE');
        const active = await pair(itemId, recipient, tx);
        if (state.winner !== input.claim || active.active !== input.claim || !boolean(item.fields.is_locked)) return corrupt();
        const { id, write: sequence } = await allocate(handovers, tx);
        const links = await evidenceWrites(input.images, actor.id, 'handover', id, tx);
        const profile = await load('users', recipient, tx);
        const info = profile && isNull(profile.fields.deleted_at) ? profile.fields : null;
        const now = new Date().toISOString();
        const fields = {
          id: int(id), claim_id: int(input.claim), item_id: int(itemId), recipient_id: int(recipient), staff_id: int(actor.id),
          recipient_name: text(input.name || optionalText(info?.name)), recipient_student_id: text(input.student || optionalText(info?.student_id)),
          handover_location: text(input.location), notes: text(input.notes), handover_date: time(now), created_at: time(now), deleted_at: nil,
          evidence_images: array(input.images.map(text)), evidence_image: text(input.images[0] ?? ''), client_request_id: input.key === null ? nil : text(input.key),
        };
        const itemFields = { ...item.fields, status: text('RETURNED'), is_locked: bool(true), updated_at: time(now) };
        const claimFields = { ...claim.fields, status: text('COMPLETED'), reviewed_by: int(actor.id), updated_at: time(now) };
        views.remember('items', itemId, itemFields);
        views.remember('claims', input.claim, claimFields);
        views.remember('users', recipient, info);
        const event = `handover_${id}_completed`;
        return { result: await views.handover(handoverRow(id, fields)), writes: [put(handovers, id, fields), sequence,
          put(claims, input.claim, claimFields, claim.doc), put('items', itemId, itemFields, item.doc),
          state.write(input.claim, id), ...links, ...retry.save(id, now),
          audit(event, actor.id, 'HANDOVER_COMPLETED', 'handover', id, 'Completed claim handover', now),
          notificationCreateWrite(db, event, { userId: recipient, title: 'Bàn giao tài sản hoàn tất', message: `Vật phẩm #${itemId}`,
            type: 'CLAIM_UPDATED', relatedId: input.claim, createdAt: now }),
        ] };
      });
    },
  };
}
