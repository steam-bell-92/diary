import { getDatabase, STORES } from './database';
import {
  assertWebCryptoAvailable,
  encryptPayload,
  decryptPayload,
} from './encryption';

export const BOTANICAL_ACCENTS = ['fern', 'lavender', 'rose', 'ginkgo', 'none'];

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
  const nextVersion = (entry.syncVersion || 0) + 1;

  const { ciphertext, iv } = await encryptPayload(
    {
      title: entry.title || '',
      content: entry.content || '',
      botanicalAccent: entry.botanicalAccent || 'fern',
      isBookmarked: Boolean(entry.isBookmarked),
    },
    masterKey
  );

  const encryptedRecord = {
    id: entry.id,
    entryDate: entry.entryDate,
    createdAt: entry.createdAt || now,
    updatedAt: now,
    syncVersion: nextVersion,
    isDeleted: false,
    isEncrypted: true,
    ciphertext,
    iv,
  };

  await db.put(STORES.ENTRIES, encryptedRecord);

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

  const hydrated = await Promise.all(
    rawRecords
      .filter((record) => !record.isDeleted)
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
          const decrypted = await decryptPayload(record.ciphertext, record.iv, masterKey);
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

export async function deleteEntryById(id) {
  const db = await getDatabase();
  await db.delete(STORES.ENTRIES, id);
}

export async function seedWelcomeEntryIfEmpty(masterKey) {
  const existing = await loadAllEntries(masterKey);
  if (existing.length > 0) {
    return existing;
  }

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
