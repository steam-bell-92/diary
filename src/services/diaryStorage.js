import { getDatabase, getMetaValue, STORES } from './database';
import {
  assertWebCryptoAvailable,
  encryptPayload,
  openRecord,
  entryAad,
} from './encryption';

export const BOTANICAL_ACCENTS = ['fern', 'lavender', 'rose', 'ginkgo', 'none'];

const localChangeListeners = new Set();

/**
 * Subscribes to local persistence changes so the sync engine can enqueue the
 * encrypted record in its outbox. Listeners receive a record id or '*'.
 */
export function onLocalDiaryChange(listener) {
  if (typeof listener !== 'function') return () => {};
  localChangeListeners.add(listener);
  return () => localChangeListeners.delete(listener);
}

export function notifyLocalDiaryChange(recordId = '*') {
  for (const listener of Array.from(localChangeListeners)) {
    try {
      listener(recordId);
    } catch {
      // Sync listeners must never break local saving.
    }
  }
}

export function formatLocalDateISO(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatDisplayDate(isoDate) {
  if (!isoDate) return '';
  const [year, month, day] = isoDate.split('-').map(Number);
  const dateObj = new Date(year, month - 1, day);
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(dateObj);
}

export function createBlankEntry(overrides = {}) {
  const now = new Date().toISOString();
  const id =
    typeof globalThis.crypto !== 'undefined' && globalThis.crypto.randomUUID
      ? globalThis.crypto.randomUUID()
      : `entry-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

  return {
    id,
    entryDate: overrides.entryDate || formatLocalDateISO(),
    title: overrides.title || '',
    content: overrides.content || '',
    botanicalAccent: overrides.botanicalAccent || 'fern',
    isBookmarked: Boolean(overrides.isBookmarked),
    createdAt: now,
    updatedAt: now,
    syncVersion: 1,
    isDeleted: false,
  };
}

/**
 * Persists a diary entry to IndexedDB.
 * Fail-closed: refuses to save without Web Crypto and an active masterKey.
 * All private fields (title, content, botanicalAccent, isBookmarked) are encrypted.
 */
export async function saveEntry(entry, masterKey) {
  assertWebCryptoAvailable();
  if (!masterKey) {
    throw new Error('Diary is sealed. Cannot save private entry without an active key.');
  }

  const db = await getDatabase();
  const now = new Date().toISOString();
  const existing = await db.get(STORES.ENTRIES, entry.id);
  if (entry.decryptionFailed) throw new Error('Sealed page: saving is blocked.');
  if (existing) await openRecord(existing, masterKey);
  if (existing?.isDeleted) throw new Error('This page was deleted.');
  // v2 is written only after an explicit migration.
  const v2 = existing?.formatVersion === 2 || (await getMetaValue('entryFormat')) === 2;
  const nextVersion = Math.max(entry.syncVersion || 0, existing?.syncVersion || 0) + 1;

  const header = {
    id: entry.id,
    entryDate: entry.entryDate,
    createdAt: entry.createdAt || now,
    updatedAt: now,
    syncVersion: nextVersion,
    isDeleted: false,
    ...(v2 && { formatVersion: 2 }),
  };

  const { ciphertext, iv } = await encryptPayload(
    {
      title: entry.title || '',
      content: entry.content || '',
      botanicalAccent: entry.botanicalAccent || 'fern',
      isBookmarked: Boolean(entry.isBookmarked),
    },
    masterKey,
    v2 ? entryAad(header) : undefined
  );

  const encryptedRecord = { ...header, isEncrypted: true, ciphertext, iv };

  await db.put(STORES.ENTRIES, encryptedRecord);
  notifyLocalDiaryChange(entry.id);

  return {
    ...entry,
    ...encryptedRecord,
    isBookmarked: Boolean(entry.isBookmarked),
  };
}

/**
 * Loads all non-deleted entries from IndexedDB, decrypting them in memory.
 * Fail-closed: refuses to load without an active masterKey and never falls back to plaintext.
 */
export async function loadAllEntries(masterKey) {
  assertWebCryptoAvailable();
  if (!masterKey) {
    throw new Error('Diary is sealed. Cannot read entries without an active key.');
  }

  const db = await getDatabase();
  const rawRecords = await db.getAll(STORES.ENTRIES);

  const live = [];
  for (const record of rawRecords) {
    if (record.isDeleted) {
      if (record.formatVersion !== 2) continue;
      if (await openRecord(record, masterKey).then(() => true, () => false)) continue;
    }
    live.push(record);
  }

  const hydrated = await Promise.all(
    live
      .map(async (record) => {
        if (!record.isEncrypted || !record.ciphertext || !record.iv) {
          return {
            id: record.id,
            entryDate: record.entryDate || formatLocalDateISO(),
            title: 'Corrupted or Unencrypted Page',
            content: '',
            botanicalAccent: 'none',
            isBookmarked: false,
            createdAt: record.createdAt || '',
            updatedAt: record.updatedAt || '',
            syncVersion: record.syncVersion || 1,
            isEncrypted: false,
            decryptionFailed: true,
          };
        }

        try {
          const decrypted = await openRecord(record, masterKey);
          return {
            id: record.id,
            entryDate: record.entryDate,
            title: decrypted.title || '',
            content: decrypted.content || '',
            botanicalAccent: decrypted.botanicalAccent || 'fern',
            isBookmarked: Boolean(decrypted.isBookmarked),
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            syncVersion: record.syncVersion || 1,
            isEncrypted: true,
            decryptionFailed: false,
          };
        } catch {
          return {
            id: record.id,
            entryDate: record.entryDate || formatLocalDateISO(),
            title: 'Sealed Page (Unable to Decrypt)',
            content: '',
            botanicalAccent: 'none',
            isBookmarked: false,
            createdAt: record.createdAt || '',
            updatedAt: record.updatedAt || '',
            syncVersion: record.syncVersion || 1,
            isEncrypted: true,
            decryptionFailed: true,
          };
        }
      })
  );

  return hydrated.sort((a, b) => {
    if (a.entryDate !== b.entryDate) {
      return a.entryDate.localeCompare(b.entryDate);
    }
    return a.createdAt.localeCompare(b.createdAt);
  });
}

export async function deleteEntryById(id, masterKey) {
  const db = await getDatabase();
  const record = await db.get(STORES.ENTRIES, id);
  if (record?.formatVersion !== 2) {
    await db.delete(STORES.ENTRIES, id);
    notifyLocalDiaryChange(id);
    return;
  }
  await openRecord(record, masterKey);
  const header = {
    ...record,
    isDeleted: true,
    syncVersion: record.syncVersion + 1,
    updatedAt: new Date().toISOString(),
  };
  const sealed = await encryptPayload({}, masterKey, entryAad(header));
  await db.put(STORES.ENTRIES, { ...header, ...sealed });
  notifyLocalDiaryChange(id);
}

export async function seedWelcomeEntryIfEmpty(masterKey) {
  const existing = await loadAllEntries(masterKey);
  const db = await getDatabase();
  if (existing.length > 0 || (await db.count(STORES.ENTRIES)) > 0) {
    return existing;
  }
  // A device enrolled in cloud sync must never seed a synthetic welcome page:
  // it would be uploaded as a brand-new entry on every newly paired device.
  // The initial pull will populate the book (possibly empty).
  const cloudBinding = await getMetaValue('cloudBinding');
  if (cloudBinding) return existing;

  const welcomeEntry = createBlankEntry({
    title: 'The First Page',
    content:
      'The candle is lit, the desk is quiet, and the ink has not yet dried.\n\nWrite whatever you wish to keep beyond memory—a passing thought, a quiet evening, or a secret only these pages should hold.',
    botanicalAccent: 'lavender',
    isBookmarked: true,
  });

  const saved = await saveEntry(welcomeEntry, masterKey);
  return [saved];
}
