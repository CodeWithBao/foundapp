import { firestoreCatalog } from './firestore-catalog.ts';
import type { createFirestore } from './firestore.ts';

export function firestoreCategories(db: ReturnType<typeof createFirestore>) {
  return firestoreCatalog(db, 'categories');
}
