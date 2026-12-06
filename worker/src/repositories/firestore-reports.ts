import { HttpError } from '../http.ts';
import type { Identity } from '../security/firebase.ts';
import { requirePermission } from '../security/permissions.ts';
import { requireFirestoreAccount } from '../services/firestore-accounts.ts';
import { firestoreAccounts } from './firestore-accounts.ts';
import { notificationCreateWrite } from './firestore-account-data.ts';
import { firestoreItems, firestoreItemImages } from './firestore-items.ts';
import { previewMediaMetadata } from './preview-media-metadata.ts';
import { boolean, checked, chronological, corrupt, documentId, int, isNull, nil, number, optionalText, readText, text, time,
  type Fields, type Firestore } from './firestore-claim-views.ts';
import type { FirestoreDocument, FirestoreWrite } from './firestore.ts';

type Operation = { kind: 'status'; status: string; note: string } | { kind: 'visibility'; hidden: boolean; note: string }
  | { kind: 'delete'; note: string };
type Filters = { page: number; limit: number; status: string; reason: string };
const statuses = ['PENDING', 'REVIEWING', 'RESOLVED', 'REJECTED'];
const fail = (status: number, code: string, message: string): never => { throw new HttpError(status, code, message); };
const missingItem = () => fail(404, 'ITEM_NOT_FOUND', 'Item not found');
const missingReport = () => fail(404, 'REPORT_NOT_FOUND', 'Report not found');
const conflict = () => fail(409, 'ITEM_CONFLICT', 'Item is locked or has business records');
const budget = () => fail(503, 'FIRESTORE_REPORT_READ_LIMIT', 'Report query exceeds the supported Firestore read budget.');

function date(value: Fields[string] | undefined) {
  const raw = value && 'timestampValue' in value ? value.timestampValue : readText(value);
  const match = typeof raw === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,9})?Z$/.exec(raw);
  if (!match || !Number.isFinite(Date.parse(match[1] + 'Z')) || new Date(match[1] + 'Z').toISOString().slice(0, 19) !== match[1]) return corrupt();
  return raw;
}
function reportRow(id: number, f: Fields) {
  const status = readText(f.status);
  if (!statuses.includes(status) || !f.deleted_at || !f.handled_by || !f.handled_at) return corrupt();
  return { id, post_id: number(f.post_id), reporter_id: number(f.reporter_id), reason: readText(f.reason),
    description: optionalText(f.description), status, admin_note: optionalText(f.admin_note),
    handled_by: isNull(f.handled_by) ? null : number(f.handled_by), handled_at: isNull(f.handled_at) ? null : date(f.handled_at),
    created_at: date(f.created_at), updated_at: date(f.updated_at) };
}

export function firestoreReports(db: Firestore, identity: Identity) {
  const accounts = firestoreAccounts(db);
  const items = firestoreItems(db);
  const authenticate = (tx?: string) => requireFirestoreAccount(accounts, identity, tx);
  async function authorize(tx?: string) {
    const actor = await authenticate(tx);
    requirePermission(actor.role, 'content.moderate');
    return actor;
  }
  async function get(collection: string, id: number | string, tx: string) {
    const doc = await db.get(collection, String(id), tx);
    if (doc) checked(db, collection, id, doc);
    return doc;
  }
  function put(collection: string, id: number | string, fields: Fields, old?: FirestoreDocument | null): FirestoreWrite {
    if (old && !old.updateTime) return corrupt();
    return { update: { name: db.name(collection, String(id)), fields },
      currentDocument: old ? { updateTime: old.updateTime! } : { exists: false } };
  }
  async function scan(tx: string) {
    const docs = await db.runQuery('reports', [], 101, { transaction: tx, orderBy: [{ field: '__name__', direction: 'ASCENDING' }] });
    if (docs.length > 100) return budget();
    const seen = new Set<number>();
    return docs.map(doc => {
      const id = documentId(db, 'reports', doc);
      if (seen.has(id)) return corrupt();
      seen.add(id);
      const fields = checked(db, 'reports', id, doc);
      const row = reportRow(id, fields);
      return { doc, fields, row };
    });
  }
  async function allocate(tx: string) {
    const counter = await get('counters', 'reports', tx);
    // Without a counter an existing report collection cannot safely allocate IDs.
    if (!counter && (await db.runQuery('reports', [], 1, { transaction: tx,
      orderBy: [{ field: '__name__', direction: 'ASCENDING' }] })).length) return corrupt();
    const last = counter ? number(counter.fields?.last_id, 0) : 0;
    const id = last + 1;
    if (!Number.isSafeInteger(id) || await get('reports', id, tx)) return corrupt();
    return { id, write: put('counters', 'reports', { ...counter?.fields, last_id: int(id) }, counter) };
  }
  async function liveItem(id: number, tx: string) {
    const doc = await get('items', id, tx);
    if (!doc || !isNull(doc.fields?.deleted_at)) return missingItem();
    const f = checked(db, 'items', id, doc);
    const owner = number(f.user_id);
    const hidden = boolean(f.is_hidden);
    return { doc, f, owner, hidden };
  }
  async function projectionUser(id: number, tx: string) {
    const doc = await get('users', id, tx);
    if (!doc || !isNull(doc.fields?.deleted_at)) return null;
    const f = checked(db, 'users', id, doc);
    return { id, name: optionalText(f.name), role: optionalText(f.role), email: optionalText(f.email), phone: optionalText(f.phone),
      student_id: optionalText(f.student_id), avatar: optionalText(f.avatar), avatar_url: optionalText(f.avatar_url),
      auth_provider: optionalText(f.auth_provider), status: optionalText(f.status),
      created_at: f.created_at ? date(f.created_at) : '', updated_at: f.updated_at ? date(f.updated_at) : '' };
  }
  return {
    authorize,
    create(postId: number, reason: string, description: string) {
      return db.transact(async tx => {
        const actor = await authenticate(tx);
        const item = await liveItem(postId, tx);
        if (item.hidden && item.owner !== actor.id && actor.role !== 'ADMIN' && actor.role !== 'STAFF') return missingItem();
        // Equality query includes soft-deleted reports, preserving historical uniqueness.
        const matches = await db.runQuery('reports', [{ field: 'post_id', equal: int(postId) as { integerValue: string } }], 101, { transaction: tx });
        if (matches.length > 100) return budget();
        for (const doc of matches) {
          const id = documentId(db, 'reports', doc), f = checked(db, 'reports', id, doc);
          if (number(f.post_id) !== postId) return corrupt();
          if (number(f.reporter_id) === actor.id) return fail(409, 'REPORT_DUPLICATE', 'Bạn đã báo cáo bài đăng này rồi.');
        }
        const allocation = await allocate(tx);
        const now = new Date().toISOString();
        const row = { id: allocation.id, post_id: postId, reporter_id: actor.id, reason, description, status: 'PENDING', created_at: now, updated_at: now };
        const fields: Fields = { id: int(row.id), post_id: int(postId), reporter_id: int(actor.id), reason: text(reason), description: text(description),
          status: text('PENDING'), admin_note: text(''), handled_by: nil, handled_at: nil, deleted_at: nil, created_at: time(now), updated_at: time(now) };
        return { result: row, writes: [allocation.write, put('reports', row.id, fields)] };
      });
    },
    list(filters: Filters) {
      return db.transact(async tx => {
        const actor = await authorize(tx);
        const all = await scan(tx);
        const live = all.filter(entry => isNull(entry.fields.deleted_at));
        const counts = new Map<number, number>();
        for (const { row } of live) counts.set(row.post_id, (counts.get(row.post_id) ?? 0) + 1);
        const selected = live.filter(({ row }) => (!filters.status || row.status === filters.status) && (!filters.reason || row.reason === filters.reason))
          .sort((a, b) => chronological(a.row, b.row));
        const page = selected.slice((filters.page - 1) * filters.limit, filters.page * filters.limit);
        if (page.length > 20) return budget();
        const reports = [];
        for (const { row } of page) {
          const itemDoc = await get('items', row.post_id, tx);
          const item = itemDoc && isNull(itemDoc.fields?.deleted_at) ? await items.snapshot(itemDoc, actor, tx) : null;
          const reporter = await projectionUser(row.reporter_id, tx);
          const handler = row.handled_by === null ? null : await projectionUser(row.handled_by, tx);
          reports.push({ ...row, item, reporter, ...(handler ? { handler } : {}), post_total_reports: counts.get(row.post_id) ?? 0 });
        }
        return { result: { reports, total: selected.length, page: filters.page, limit: filters.limit }, writes: [] };
      });
    },
    moderate(id: number, operation: Operation) {
      const event = `report_${id}_${crypto.randomUUID().replaceAll('-', '')}`;
      return db.transact(async tx => {
        const actor = await authorize(tx);
        const doc = await get('reports', id, tx);
        if (!doc || !isNull(doc.fields?.deleted_at)) return missingReport();
        const f = checked(db, 'reports', id, doc);
        const report = reportRow(id, f);
        const item = operation.kind === 'status' ? null : await liveItem(report.post_id, tx);
        const writes: FirestoreWrite[] = [];
        if (item && operation.kind === 'delete') {
          const type = readText(item.f.type), status = readText(item.f.status);
          if (!['LOST', 'FOUND'].includes(type) || boolean(item.f.is_locked) || status !== type) return conflict();
          const outcome = await get('claim_item_outcomes', report.post_id, tx);
          if (outcome && (!isNull(outcome.fields?.winner_claim_id) || !isNull(outcome.fields?.handover_id))) return conflict();
          const claims = await db.runQuery('claims', [{ field: 'item_id', equal: int(report.post_id) as { integerValue: string } }], 101, { transaction: tx });
          if (claims.length >= 101) return conflict();
          for (const claim of claims) {
            const claimId = documentId(db, 'claims', claim), cf = checked(db, 'claims', claimId, claim);
            if (number(cf.item_id) !== report.post_id) return corrupt();
            if (!cf.deleted_at || isNull(cf.deleted_at)) return conflict();
          }
          if ((await db.runQuery('handover_records', [{ field: 'item_id', equal: int(report.post_id) as { integerValue: string } }], 1, { transaction: tx })).length) return conflict();
          for (const url of new Set(firestoreItemImages(item.f.images, report.post_id).map(image => image.image_url))) {
            const mediaId = /^\/api\/v1\/uploads\/([a-f0-9]{32})$/.exec(url)?.[1];
            if (mediaId) {
              const unlink = await previewMediaMetadata(db).prepareItemUnlink(mediaId, item.owner, report.post_id, tx);
              if (unlink) writes.push(unlink);
            }
          }
        }
        const now = new Date().toISOString();
        const status = operation.kind === 'status' ? operation.status : 'RESOLVED';
        const action = operation.kind === 'status' ? 'REPORT_STATUS_UPDATED' : operation.kind === 'delete' ? 'REPORT_POST_DELETED'
          : operation.hidden ? 'REPORT_POST_HIDDEN' : 'REPORT_POST_UNHIDDEN';
        writes.push(put('reports', id, { ...f, status: text(status), admin_note: text(operation.note), handled_by: int(actor.id),
          handled_at: time(now), updated_at: time(now) }, doc));
        if (item && operation.kind !== 'status') writes.push(put('items', report.post_id, { ...item.f,
          ...(operation.kind === 'delete' ? { deleted_at: time(now) } : { is_hidden: { booleanValue: operation.hidden } }), updated_at: time(now) }, item.doc));
        writes.push(put('audit_logs', event, { user_id: int(actor.id), user_name: text(actor.name), action: text(action), entity: text('REPORT'),
          entity_id: int(id), description: text(`${action}; post #${report.post_id}; status ${report.status} -> ${status}`), created_at: time(now) }));
        for (const recipient of new Set([report.reporter_id, ...(item ? [item.owner] : [])])) {
          writes.push(notificationCreateWrite(db, `${event}_${recipient}`, { userId: recipient, title: 'Cập nhật báo cáo',
            message: 'Báo cáo đã được xử lý.', type: 'REPORT_UPDATED', relatedId: id, createdAt: now }));
        }
        return { result: null, writes };
      });
    },
  };
}
