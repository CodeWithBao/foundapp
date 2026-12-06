import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planChatImport, reconcile } from './chat-rebuild.mjs';
import { projectionDigest, verifyProjectionManifest } from './projection-manifest.mjs';

const t = n => `2026-01-01T00:00:0${n}.000Z`;
function fixture() {
  return {
    users: [{ id: 1 }, { id: 2 }], items: [{ id: 1, user_id: 1 }],
    chat_conversations: [{ id: 1, item_id: 1, participant_a: 1, participant_b: 2, created_at: t(0), updated_at: t(5) }],
    chat_messages: [
      { id: 1, conversation_id: 1, sender_id: 1, text: 'synthetic', created_at: t(1), updated_at: t(1) },
      { id: 2, conversation_id: 1, sender_id: 2, text: 'synthetic', reply_to_id: 1, created_at: t(2), updated_at: t(2) },
    ], chat_reports: [],
  };
}
const rejects = f => assert.throws(() => reconcile(f), /Invalid or ambiguous/);

test('deterministic aggregates independent of row ordering', () => {
  const f = fixture(); const expected = reconcile(f);
  f.users.reverse(); f.chat_messages.reverse();
  assert.deepEqual(reconcile(f), expected);
  assert.equal(expected.messages, 2); assert.equal(expected.replies, 1);
  assert.equal(expected.unread_recipient_visible, 2);
});
test('reject duplicate IDs, pairs and client IDs', () => {
  let f = fixture(); f.users.push({ id: 1 }); rejects(f);
  f = fixture(); f.chat_conversations.push({ ...f.chat_conversations[0], id: 2 }); rejects(f);
  f = fixture(); f.chat_messages[0].client_message_id = 'same'; f.chat_messages[1].client_message_id = 'same'; f.chat_messages[1].sender_id = 1; rejects(f);
});
test('reject broken, self, future and cross-conversation replies', () => {
  for (const value of [99, 2]) { const f = fixture(); f.chat_messages[1].reply_to_id = value; rejects(f); }
  const f = fixture(); f.chat_messages[0].reply_to_id = 2; rejects(f);
});
test('recursive recall is enforced for every forward', () => {
  const f = fixture(); f.chat_messages = [1, 2, 3].map(n => ({ id: n, conversation_id: 1, sender_id: 1, text: '', created_at: t(n), updated_at: t(5), recalled_at: t(5), ...(n > 1 ? { forward_source_id: n - 1 } : {}) }));
  assert.equal(reconcile(f).recalled, 3);
  delete f.chat_messages[2].recalled_at; f.chat_messages[2].text = 'synthetic'; rejects(f);
});
test('deletion cutoffs are inclusive and read states count visible recipients', () => {
  const f = fixture(); f.chat_conversations[0].deleted_by_b_at = t(1); f.chat_messages[0].read_at = t(2); delete f.chat_messages[1].reply_to_id;
  const counts = reconcile(f); assert.equal(counts.hidden_participant_messages, 1); assert.equal(counts.visible_participant_messages, 3); assert.equal(counts.unread_recipient_visible, 1);
  f.chat_messages[1].reply_to_id = 1; rejects(f);
});
test('invalid or oversized images fail closed', () => {
  for (const image of ['data:image/png;base64,AA==', 'https://example.test/' + 'a'.repeat(8192), 'https://u:p@example.test/a', 'not a url']) {
    const f = fixture(); f.chat_messages[0].image_url = image; rejects(f);
  }
  const f = fixture(); f.chat_messages[0].image_url = 'https://example.test/a.png'; assert.equal(reconcile(f).images, 1);
});
test('identity, timestamps and unsupported fields reject', () => {
  let f = fixture(); f.items[0].user_id = 2; f.chat_conversations[0].participant_b = 3; rejects(f);
  f = fixture(); f.chat_messages[0].read_at = t(0); rejects(f);
  f = fixture(); f.users[0].password_hash = 'secret'; rejects(f);
});
test('real source projection produces a deterministic resumable import artifact', () => {
  const source = projectionDigest({ localRestore: 'checkpoint-v1' });
  const first = planChatImport(fixture(), { sourceDigest: source, batchSize: 2 });
  const second = planChatImport(fixture(), { sourceDigest: source, batchSize: 2 });
  assert.deepEqual(first, second);
  assert.equal(first.kind, 'unifind.chat-import-plan');
  assert.equal(first.rows.length, 6);
  assert.equal(first.rows[0].collection, 'users');
  assert.equal(first.rows.at(-1).collection, 'chat_messages');
  assert.equal(verifyProjectionManifest(first.manifest), first.manifest);
});
test('CLI help and errors never expose supplied paths', () => {
  const script = fileURLToPath(new URL('./chat-rebuild.mjs', import.meta.url));
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0); assert.match(help.stdout, /synthetic/i);
  const result = spawnSync(process.execPath, [script, '--fixture', 'secret-path-does-not-exist'], { encoding: 'utf8' });
  assert.equal(result.status, 1); assert.doesNotMatch(result.stderr, /secret-path/);
});
