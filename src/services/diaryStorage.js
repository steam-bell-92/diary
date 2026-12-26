import { getDatabase, STORES } from './database';
import { encryptPayload, decryptPayload } from './encryption';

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
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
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
 * When a Web Crypto key is present, title & content are encrypted with AES-GCM before storage.
 * Sync-ready metadata (id, entryDate, updatedAt, syncVersion) remains indexed for future sync.
 */
export async function saveEntry(entry, cryptoKey) {
  const db = await getDatabase();
  const now = new Date().toISOString();
  const nextVersion = (entry.syncVersion || 0) + 1;

  const baseRecord = {
    id: entry.id,
    entryDate: entry.entryDate,
    botanicalAccent: entry.botanicalAccent || 'fern',
    isBookmarked: entry.isBookmarked ? 1 : 0,
    createdAt: entry.createdAt || now,
    updatedAt: now,
    syncVersion: nextVersion,
    isDeleted: false,
  };

  if (cryptoKey) {
    const { ciphertext, iv } = await encryptPayload(
      { title: entry.title || '', content: entry.content || '' },
      cryptoKey
    );
    await db.put(STORES.ENTRIES, {
      ...baseRecord,
      isEncrypted: true,
      ciphertext,
      iv,
    });
  } else {
    await db.put(STORES.ENTRIES, {
      ...baseRecord,
      isEncrypted: false,
      title: entry.title || '',
      content: entry.content || '',
    });
  }

  return {
    ...entry,
    ...baseRecord,
    isBookmarked: Boolean(baseRecord.isBookmarked),
  };
}

/**
 * Loads all non-deleted entries from IndexedDB, decrypting any encrypted records in memory.
 */
export async function loadAllEntries(cryptoKey) {
  const db = await getDatabase();
  const rawRecords = await db.getAll(STORES.ENTRIES);

  const hydrated = await Promise.all(
    rawRecords
      .filter((record) => !record.isDeleted)
      .map(async (record) => {
        let title = record.title || '';
        let content = record.content || '';
        let decryptionFailed = false;

        if (record.isEncrypted) {
          if (cryptoKey && record.ciphertext && record.iv) {
            try {
              const decrypted = await decryptPayload(record.ciphertext, record.iv, cryptoKey);
              title = decrypted.title || '';
              content = decrypted.content || '';
            } catch {
              decryptionFailed = true;
              title = 'Sealed Page';
              content = '';
            }
          } else {
            decryptionFailed = true;
          }
        }

        return {
          id: record.id,
          entryDate: record.entryDate,
          title,
          content,
          botanicalAccent: record.botanicalAccent || 'fern',
          isBookmarked: Boolean(record.isBookmarked),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          syncVersion: record.syncVersion || 1,
          isEncrypted: Boolean(record.isEncrypted),
          decryptionFailed,
        };
      })
  );

  // Sort chronologically (oldest first so turning pages forward moves through time)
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

export async function seedWelcomeEntryIfEmpty(cryptoKey) {
  const existing = await loadAllEntries(cryptoKey);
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

  const saved = await saveEntry(welcomeEntry, cryptoKey);
  return [saved];
}
