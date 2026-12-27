import { openDB } from 'idb';

const DB_NAME = 'the-quiet-pages-db';
const DB_VERSION = 3;

export const STORES = {
  ENTRIES: 'entries',
  META: 'meta',
  // Durable local sync stores (all private payloads remain encrypted).
  OUTBOX: 'syncOutbox',
  REVISIONS: 'syncRevisions',
  INCOMING: 'syncIncoming',
  CONFLICTS: 'syncConflicts',
  RECORD_STATE: 'syncState',
};

export function upgradeDiaryDatabase(db) {
  if (!db.objectStoreNames.contains(STORES.ENTRIES)) {
    const entryStore = db.createObjectStore(STORES.ENTRIES, { keyPath: 'id' });
    entryStore.createIndex('entryDate', 'entryDate', { unique: false });
    entryStore.createIndex('updatedAt', 'updatedAt', { unique: false });
    entryStore.createIndex('isBookmarked', 'isBookmarked', { unique: false });
  }

  if (!db.objectStoreNames.contains(STORES.META)) {
    db.createObjectStore(STORES.META, { keyPath: 'key' });
  }

  if (!db.objectStoreNames.contains(STORES.OUTBOX)) {
    const outboxStore = db.createObjectStore(STORES.OUTBOX, {
      keyPath: 'revisionId',
    });
    outboxStore.createIndex('recordId', 'recordId', { unique: false });
  }

  if (!db.objectStoreNames.contains(STORES.REVISIONS)) {
    db.createObjectStore(STORES.REVISIONS, { keyPath: 'id' });
  }

  if (!db.objectStoreNames.contains(STORES.INCOMING)) {
    db.createObjectStore(STORES.INCOMING, { keyPath: 'id' });
  }

  if (!db.objectStoreNames.contains(STORES.CONFLICTS)) {
    db.createObjectStore(STORES.CONFLICTS, { keyPath: 'id' });
  }

  if (!db.objectStoreNames.contains(STORES.RECORD_STATE)) {
    db.createObjectStore(STORES.RECORD_STATE, { keyPath: 'recordId' });
  }
}

export function openDiaryDatabase(name = DB_NAME) {
  return openDB(name, DB_VERSION, {
    upgrade(db) {
      upgradeDiaryDatabase(db);
    },
  });
}

let dbPromise = null;
let activeDbName = DB_NAME;

/**
 * Test-only helper: switches the database used by auth/storage services so
 * isolated simulated devices can run sequentially against separate profiles.
 */
export function setActiveDatabaseForTests(name) {
  activeDbName = name || DB_NAME;
  dbPromise = null;
}

export function resetActiveDatabaseForTests() {
  activeDbName = DB_NAME;
  dbPromise = null;
}

export function getActiveDatabaseNameForTests() {
  return activeDbName;
}

export function getDatabase() {
  if (!dbPromise) {
    dbPromise = openDiaryDatabase(activeDbName);
  }
  return dbPromise;
}

export async function getMetaValue(key, dbHandle) {
  const db = dbHandle || (await getDatabase());
  const record = await db.get(STORES.META, key);
  return record ? record.value : null;
}

export async function setMetaValue(key, value, dbHandle) {
  const db = dbHandle || (await getDatabase());
  await db.put(STORES.META, {
    key,
    value,
    updatedAt: new Date().toISOString(),
  });
}

export async function deleteMetaValue(key, dbHandle) {
  const db = dbHandle || (await getDatabase());
  await db.delete(STORES.META, key);
}

/**
 * Permanently erases all diary entries, cryptographic metadata and sync state.
 */
export async function eraseAllDatabaseData(dbHandle) {
  const db = dbHandle || (await getDatabase());
  const storeNames = Object.values(STORES);
  const tx = db.transaction(storeNames, 'readwrite');
  await Promise.all([
    ...storeNames.map((name) => tx.objectStore(name).clear()),
    tx.done,
  ]);
}
