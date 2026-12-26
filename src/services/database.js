import { openDB } from 'idb';

const DB_NAME = 'the-quiet-pages-db';
const DB_VERSION = 1;

export const STORES = {
  ENTRIES: 'entries',
  META: 'meta',
};

let dbPromise = null;

export function getDatabase() {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORES.ENTRIES)) {
          const entryStore = db.createObjectStore(STORES.ENTRIES, { keyPath: 'id' });
          entryStore.createIndex('entryDate', 'entryDate', { unique: false });
          entryStore.createIndex('updatedAt', 'updatedAt', { unique: false });
          entryStore.createIndex('isBookmarked', 'isBookmarked', { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.META)) {
          db.createObjectStore(STORES.META, { keyPath: 'key' });
        }
      },
    });
  }
  return dbPromise;
}

export async function getMetaValue(key) {
  const db = await getDatabase();
  const record = await db.get(STORES.META, key);
  return record ? record.value : null;
}

export async function setMetaValue(key, value) {
  const db = await getDatabase();
  await db.put(STORES.META, { key, value, updatedAt: new Date().toISOString() });
}

export async function deleteMetaValue(key) {
  const db = await getDatabase();
  await db.delete(STORES.META, key);
}

/**
 * Permanently erases all diary entries and cryptographic metadata.
 */
export async function eraseAllDatabaseData() {
  const db = await getDatabase();
  const tx = db.transaction([STORES.ENTRIES, STORES.META], 'readwrite');
  await Promise.all([
    tx.objectStore(STORES.ENTRIES).clear(),
    tx.objectStore(STORES.META).clear(),
    tx.done,
  ]);
}
