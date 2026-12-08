import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const dir = new URL('../migrations/', import.meta.url);
const migrations = readdirSync(dir).filter((file) => file.endsWith('.sql')).sort();
const unique = /UNIQUE constraint failed/;
const foreignKey = /FOREIGN KEY constraint failed/;
const check = /CHECK constraint failed/;

function openSchema(t) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  t.after(() => db.close());
  for (const file of migrations) {
    db.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  return db;
}

function seedUsers(db) {
  db.exec(`
    INSERT INTO users(id, name, email, role)
    VALUES (31, 'Owner', 'owner@example.test', 'USER'),
           (46, 'Claimant', 'claimant@example.test', 'USER'),
           (50, 'Staff', 'staff@example.test', 'STAFF');
  `);
}

function seedItems(db) {
  seedUsers(db);
  db.exec(`
    INSERT INTO categories(id, name, slug) VALUES (9, 'Electronics', 'electronics');
    INSERT INTO locations(id, name, code) VALUES (10, 'Main hall', 'main');
    INSERT INTO items(id, title, type, category_id, location_id, user_id)
    VALUES (101, 'Laptop', 'LOST', 9, 10, 31), (102, 'Phone', 'FOUND', 9, 10, 31),
           (103, 'Keys', 'LOST', 9, 10, 31);
  `);
}

test('applies all migrations in order with legacy physical table names', (t) => {
  const db = openSchema(t);
  const tables = db.prepare(`SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map((row) => row.name);
  assert.deepEqual(tables, [
    'admin_settings', 'audit_logs', 'categories', 'chat_conversations', 'chat_messages', 'chat_reports',
    'claim_evidences', 'claims', 'handover_records', 'item_images', 'items',
    'locations', 'matches', 'media_chunks', 'notifications', 'password_reset_tokens',
    'rate_limits', 'reports', 'retired_identities', 'saved_items', 'service_identities', 'site_presence', 'support_ticket_messages',
    'support_tickets', 'uploaded_images', 'users',
  ]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('keeps imported numeric accounts and nullable uniquely linked Firebase principals without credentials', (t) => {
  const db = openSchema(t);
  seedUsers(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE firebase_uid IS NULL').get().n, 3);
  const user = db.prepare('SELECT * FROM users WHERE id = 46').get();
  assert.equal(user.role, 'USER');
  assert.equal(user.status, 'ACTIVE');
  assert.equal(user.auth_revoked_at, 0);
  assert.equal(user.deleted_at, null);
  assert.match(user.created_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  const created = db.prepare("INSERT INTO users(name, email) VALUES ('New', 'new@example.test')").run();
  assert.equal(created.lastInsertRowid, 51);
  db.exec('DELETE FROM users WHERE id = 51');
  assert.equal(db.prepare("INSERT INTO users(name, email) VALUES ('Next', 'next@example.test')").run().lastInsertRowid, 52);
  assert.throws(() => db.exec("INSERT INTO users(name, email) VALUES ('Duplicate', 'OWNER@EXAMPLE.TEST')"), unique);

  db.exec("UPDATE users SET firebase_uid = 'linked-firebase-uid', google_sub = 'legacy-google-sub' WHERE id = 46");
  assert.throws(() => db.exec("UPDATE users SET firebase_uid = 'linked-firebase-uid' WHERE id = 31"), unique);
  assert.throws(() => db.exec("UPDATE users SET google_sub = 'legacy-google-sub' WHERE id = 31"), unique);
  assert.throws(() => db.exec("UPDATE users SET firebase_uid = '' WHERE id = 31"), check);
  assert.throws(() => db.exec("UPDATE users SET role = 'ROOT' WHERE id = 31"), check);
  assert.throws(() => db.exec("UPDATE users SET status = 'DELETED' WHERE id = 31"), check);
  assert.throws(() => db.exec('UPDATE users SET auth_revoked_at = -1 WHERE id = 46'), check);
  assert.throws(() => db.exec('UPDATE users SET auth_revoked_at = 1.5 WHERE id = 46'), check);
  const cutoff = 1_800_000_000;
  db.prepare('UPDATE users SET auth_revoked_at = ? WHERE id = 46').run(cutoff);
  const afterCutoff = db.prepare("SELECT id FROM users WHERE firebase_uid = 'linked-firebase-uid' AND ? > auth_revoked_at");
  assert.equal(afterCutoff.get(cutoff - 1), undefined);
  assert.equal(afterCutoff.get(cutoff), undefined);
  assert.equal(afterCutoff.get(cutoff + 1).id, 46);

  assert.equal('password' in user, false);
  assert.equal('password_hash' in user, false);
  assert.equal('session_version' in user, false);
  db.exec(`INSERT INTO password_reset_tokens(id, user_id, session_version, expires_at, consumed_at)
           VALUES (120, 46, 4, '2025-01-01T00:00:00Z', '2024-12-31T23:00:00Z')`);
  const history = db.prepare('SELECT * FROM password_reset_tokens').get();
  assert.equal(history.user_id, 46);
  assert.equal(history.id, 120);
  assert.equal('token_hash' in history, false);
  assert.throws(() => db.exec('DELETE FROM users WHERE id = 46'), foreignKey);
});

test('enforces domain relationships, archive retention and state checks', (t) => {
  const db = openSchema(t);
  seedItems(db);
  db.exec(`
    INSERT INTO item_images(item_id, image_url) VALUES (101, 'https://example.test/photo.png');
    INSERT INTO saved_items(user_uid, item_id) VALUES (46, 101), (50, 103);
    INSERT INTO claims(id, item_id, claimant_id, reason, reviewed_by, deleted_at)
    VALUES (207, 101, 46, 'Found my laptop', 50, '2025-01-01T00:00:00Z');
    INSERT INTO claim_evidences(claim_id, image_url) VALUES (207, 'https://example.test/proof.png');
    INSERT INTO matches(lost_item_id, found_item_id, score) VALUES (101, 102, 88.75);
    INSERT INTO reports(post_id, reporter_id, reason, handled_by) VALUES (102, 46, 'duplicate', 50);
    INSERT INTO notifications(user_id, title, message) VALUES (46, 'Claim', 'Claim updated');
    INSERT INTO audit_logs(user_id, action, entity, entity_id) VALUES (50, 'review', 'claim', 207);
    UPDATE users SET deleted_by = 50, deleted_at = '2025-01-01T00:00:00Z' WHERE id = 46;
  `);
  assert.throws(() => db.exec('DELETE FROM users WHERE id = 31'), foreignKey);
  assert.throws(() => db.exec('DELETE FROM users WHERE id = 46'), foreignKey);
  assert.throws(() => db.exec('DELETE FROM users WHERE id = 50'), foreignKey);
  assert.throws(() => db.exec('DELETE FROM claims WHERE id = 207'), foreignKey);
  assert.throws(() => db.exec("INSERT INTO claim_evidences(claim_id, image_url) VALUES (404, 'missing')"), foreignKey);
  assert.throws(() => db.exec("UPDATE items SET type = 'DRAFT' WHERE id = 101"), check);
  assert.throws(() => db.exec("UPDATE items SET status = 'INVALID' WHERE id = 101"), check);
  assert.throws(() => db.exec("UPDATE claims SET status = 'INVALID' WHERE id = 207"), check);
  assert.throws(() => db.exec("UPDATE reports SET status = 'INVALID' WHERE post_id = 102"), check);
  assert.throws(() => db.exec("INSERT INTO reports(post_id, reporter_id, reason) VALUES (102, 46, 'again')"), unique);
  assert.throws(() => db.exec('INSERT INTO saved_items(user_uid, item_id) VALUES (46, 101)'), unique);
  db.exec('DELETE FROM items WHERE id = 103');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM saved_items WHERE item_id = 103').get().n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('retains uniqueness scopes, legacy NULL retry keys and the partial winner invariant', (t) => {
  const db = openSchema(t);
  seedItems(db);
  db.exec(`
    UPDATE items SET client_request_id = 'same' WHERE id = 101;
    UPDATE items SET client_request_id = 'same', user_id = 46 WHERE id = 103;
    INSERT INTO claims(id, item_id, claimant_id, reason, status, client_request_id, deleted_at)
    VALUES (201, 101, 46, 'first', 'APPROVED', 'same', '2025-01-01T00:00:00Z'),
           (202, 101, 46, 'retry pending', 'PENDING', NULL, NULL),
           (203, 101, 31, 'another claimant', 'UNDER_REVIEW', 'same', NULL),
           (204, 101, 46, 'another pending', 'PENDING', NULL, NULL),
           (205, 102, 46, 'other item', 'APPROVED', 'other', NULL),
           (206, 102, 31, 'another claim', 'REJECTED', NULL, NULL);
    INSERT INTO handover_records(id, claim_id, item_id, recipient_id, recipient_name, staff_id, client_request_id)
    VALUES (301, 201, 101, 46, 'Claimant', 50, 'same');
    INSERT INTO support_tickets(id, user_id, status, client_request_id)
    VALUES ('TK-one', 46, 'OPEN', 'same'), ('TK-two', 31, 'IN_PROGRESS', 'same');
    INSERT INTO support_ticket_messages(ticket_id, sender_id, text, client_request_id)
    VALUES ('TK-one', 46, 'test', 'same'), ('TK-one', 31, 'test', 'same'),
           ('TK-one', NULL, 'legacy', 'same'), ('TK-one', NULL, 'legacy', 'same');
    INSERT INTO chat_conversations(id, item_id, participant_a, participant_b) VALUES (401, 101, 31, 46);
    INSERT INTO chat_messages(id, conversation_id, sender_id, client_message_id)
    VALUES (501, 401, 31, 'same'), (502, 401, 46, 'same'), (503, 401, 31, NULL);
    UPDATE chat_messages SET reply_to_id = 501, forward_source_id = 502 WHERE id = 503;
    INSERT INTO chat_reports(conversation_id, reporter_id, reason) VALUES (401, 46, 'test');
  `);
  assert.throws(() => db.exec("UPDATE items SET client_request_id = 'same' WHERE id = 102"), unique);
  assert.throws(() => db.exec("UPDATE claims SET client_request_id = 'same' WHERE id = 202"), unique);
  for (const status of ['APPROVED', 'READY_FOR_HANDOVER', 'COMPLETED']) {
    assert.throws(() => db.prepare('UPDATE claims SET status = ? WHERE id = 202').run(status), unique);
  }
  assert.throws(() => db.exec("UPDATE claims SET item_id = 101, status = 'READY_FOR_HANDOVER' WHERE id = 205"), unique);
  assert.throws(() => db.exec(`INSERT INTO handover_records(claim_id, item_id, recipient_id, recipient_name, staff_id)
    VALUES (201, 102, 46, 'Claimant', 50)`), /handover_records\.claim_id/);
  assert.throws(() => db.exec(`INSERT INTO handover_records(claim_id, item_id, recipient_id, recipient_name, staff_id)
    VALUES (205, 101, 46, 'Claimant', 50)`), /handover_records\.item_id/);
  assert.throws(() => db.exec(`INSERT INTO handover_records(claim_id, item_id, recipient_id, recipient_name, staff_id, client_request_id)
    VALUES (205, 102, 46, 'Claimant', 50, 'same')`), unique);
  assert.throws(() => db.exec("INSERT INTO support_tickets(id, user_id, status, client_request_id) VALUES ('TK-three', 46, 'OPEN', 'same')"), unique);
  assert.throws(() => db.exec("UPDATE support_tickets SET status = 'INVALID' WHERE id = 'TK-one'"), check);
  assert.throws(() => db.exec("INSERT INTO support_ticket_messages(ticket_id, sender_id, text, client_request_id) VALUES ('TK-two', 46, 'x', 'same')"), unique);
  assert.throws(() => db.exec('INSERT INTO chat_conversations(item_id, participant_a, participant_b) VALUES (101, 31, 46)'), unique);
  assert.throws(() => db.exec("INSERT INTO chat_messages(conversation_id, sender_id, client_message_id) VALUES (401, 31, 'same')"), unique);
  assert.throws(() => db.exec('DELETE FROM chat_messages WHERE id = 501'), foreignKey);
  assert.throws(() => db.exec('UPDATE chat_reports SET conversation_id = 999'), foreignKey);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('stores bounded, ordered image chunks and protects evidence without blocking unreferenced deletes', (t) => {
  const db = openSchema(t);
  seedItems(db);
  const upload = db.prepare(`INSERT INTO uploaded_images(id, user_id, content_type, file_name, size, client_request_id, sha256)
    VALUES (?, ?, ?, 'image.png', ?, ?, ?)`);
  const chunk = db.prepare('INSERT INTO media_chunks(media_id, chunk_index, data) VALUES (?, ?, ?)');
  const digest = 'f'.repeat(64);
  upload.run('claim-proof', 46, 'image/png', 3, 'claim', digest);
  upload.run('handover-proof', 31, 'image/webp', 1, 'claim', null);
  upload.run('handover-array', 31, 'image/png', 1, null, null);
  upload.run('unreferenced', 31, 'image/jpeg', 10485760, null, null);
  assert.throws(() => upload.run('duplicate', 46, 'image/png', 3, 'claim', digest), unique);
  assert.throws(() => upload.run('huge', 46, 'image/png', 10485761, null, null), check);
  assert.throws(() => upload.run('empty', 46, 'image/png', 0, null, null), check);
  assert.throws(() => upload.run('fractional', 46, 'image/png', 1.5, null, null), check);
  assert.throws(() => upload.run('not-image', 46, 'text/html', 1, null, null), check);
  assert.throws(() => upload.run('bad-digest', 46, 'image/png', 1, null, 'z'.repeat(64)), check);
  assert.throws(() => upload.run('orphan', 404, 'image/png', 1, null, null), foreignKey);

  chunk.run('claim-proof', 1, Uint8Array.of(3));
  chunk.run('claim-proof', 0, Uint8Array.of(1, 2));
  chunk.run('unreferenced', 0, Buffer.alloc(1048576));
  assert.deepEqual(db.prepare("SELECT data FROM media_chunks WHERE media_id = 'claim-proof' ORDER BY chunk_index").all()
    .flatMap((row) => Array.from(row.data)), [1, 2, 3]);
  assert.throws(() => chunk.run('claim-proof', 0, Uint8Array.of(1)), unique);
  assert.throws(() => chunk.run('missing', 0, Uint8Array.of(1)), foreignKey);
  assert.throws(() => chunk.run('claim-proof', -1, Uint8Array.of(1)), check);
  assert.throws(() => chunk.run('claim-proof', 0.5, Uint8Array.of(1)), check);
  assert.throws(() => chunk.run('claim-proof', 2, 'not binary'), check);
  assert.throws(() => chunk.run('claim-proof', 2, Buffer.alloc(0)), check);
  assert.throws(() => chunk.run('unreferenced', 1, Buffer.alloc(1048577)), check);

  db.exec(`
    INSERT INTO claims(id, item_id, claimant_id, reason, status, deleted_at)
    VALUES (201, 101, 46, 'rejected, but retained', 'REJECTED', '2025-01-01T00:00:00Z'),
           (202, 102, 46, 'completed', 'COMPLETED', NULL);
    INSERT INTO claim_evidences(claim_id, image_url) VALUES (201, '/api/v1/uploads/claim-proof');
    INSERT INTO handover_records(claim_id, item_id, recipient_id, recipient_name, staff_id, evidence_image, evidence_images)
    VALUES (202, 102, 46, 'Claimant', 50, '/api/v1/uploads/handover-proof',
      '["/api/v1/uploads/handover-array", "/api/v1/uploads/unreferenced-extra", "https://example.test/external.png"]');
  `);
  assert.throws(() => db.exec("UPDATE handover_records SET evidence_images = 'not JSON'"), check);
  const del = db.prepare('DELETE FROM uploaded_images WHERE id = ?');
  for (const id of ['claim-proof', 'handover-proof', 'handover-array']) {
    assert.throws(() => del.run(id), /retained as evidence/);
  }
  assert.equal(del.run('unreferenced').changes, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_chunks WHERE media_id = 'unreferenced'").get().n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('supports fixed-window rate limit upserts keyed independently of users', (t) => {
  const db = openSchema(t);
  const hit = db.prepare(`INSERT INTO rate_limits(key, window_start, hits) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET
      hits = CASE WHEN window_start = excluded.window_start THEN hits + 1 ELSE 1 END,
      window_start = excluded.window_start
    RETURNING hits`);
  assert.equal(hit.get('catalog:anonymous', 120).hits, 1);
  assert.equal(hit.get('catalog:anonymous', 120).hits, 2);
  assert.equal(hit.get('catalog:anonymous', 180).hits, 1);
  assert.throws(() => db.exec("UPDATE rate_limits SET hits = -1 WHERE key = 'catalog:anonymous'"), check);
});
