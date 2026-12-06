import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirestore } from '../src/repositories/firestore.ts';
import { firestoreCategories } from '../src/repositories/firestore-categories.ts';

const enabled = process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8085';

test('emulator commits a document via REST and rules deny a direct public read', { skip: !enabled }, async () => {
  const emulator = 'http://127.0.0.1:8085';
  const db = createFirestore({ projectId: 'demo-unifind', emulator });
  const id = crypto.randomUUID();
  const name = db.name('rules_probe', id);
  await db.transact(async transaction => {
    assert.equal(await db.get('rules_probe', id, transaction), null);
    return { result: null, writes: [{ update: { name, fields: { name: { stringValue: 'Thẻ sinh viên' } } }, currentDocument: { exists: false } }] };
  });
  assert.deepEqual((await db.get('rules_probe', id)).fields.name, { stringValue: 'Thẻ sinh viên' });
  const direct = await fetch(`${emulator}/v1/${name}`);
  assert.equal(direct.status, 403);
});

test('Firestore categories retain legacy numeric order and public field defaults', { skip: !enabled }, async () => {
  const db = createFirestore({ projectId: 'demo-unifind', emulator: 'http://127.0.0.1:8085' });
  const categories = firestoreCategories(db);
  await db.transact(async () => ({ result: null, writes: ['10', '2'].map(id => ({ update: {
    name: db.name('categories', id),
    fields: { name: { stringValue: 'Thẻ sinh viên' }, is_active: { booleanValue: id === '2' } },
  } })) }));
  assert.ok((await db.listPage('categories', 1)).nextPageToken);
  assert.deepEqual((await categories.list()).map(row => row.id), [2, 10]);
  assert.deepEqual(await categories.get(2), {
    id: 2, name: 'Thẻ sinh viên', slug: '', description: '', icon: '', is_active: true,
  });
  assert.equal(await categories.get(999), null);
});
