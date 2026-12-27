import { getDatabase, getMetaValue, STORES } from './database';
import { notifyLocalDiaryChange } from './diaryStorage';

export const BACKUP_FORMAT = 'the-quiet-pages-encrypted-backup';
export const BACKUP_VERSION = 1;

function isValidWrappedKey(obj) {
  return Boolean(
    obj &&
      typeof obj.wrappedKey === 'string' &&
      typeof obj.iv === 'string' &&
      typeof obj.salt === 'string' &&
      typeof obj.iterations === 'number'
  );
}

/**
 * Exports all encrypted diary records and key-wrapping metadata.
 * Refuses to export any unencrypted records.
 */
export async function exportEncryptedBackup() {
  const db = await getDatabase();
  const [wrappedByPasscode, wrappedByRecovery, rawEntries] = await Promise.all([
    getMetaValue('wrappedMasterByPasscode'),
    getMetaValue('wrappedMasterByRecovery'),
    db.getAll(STORES.ENTRIES),
  ]);

  if (!isValidWrappedKey(wrappedByPasscode) || !isValidWrappedKey(wrappedByRecovery)) {
    throw new Error('Cannot export backup: cryptographic metadata is incomplete.');
  }

  const encryptedEntries = rawEntries
    .filter((e) => !e.isDeleted || e.formatVersion === 2)
    .map((entry) => {
      if (!entry.isEncrypted || !entry.ciphertext || !entry.iv) {
        throw new Error('Refusing to export unencrypted or corrupted entry.');
      }
      return {
        id: entry.id,
        entryDate: entry.entryDate,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        syncVersion: entry.syncVersion || 1,
        isDeleted: Boolean(entry.isDeleted),
        ...(entry.formatVersion === 2 && { formatVersion: 2 }),
        isEncrypted: true,
        ciphertext: entry.ciphertext,
        iv: entry.iv,
      };
    });

  return {
    format: BACKUP_FORMAT,
    version: encryptedEntries.some((e) => e.formatVersion === 2) ? 2 : BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    crypto: {
      wrappedMasterByPasscode: wrappedByPasscode,
      wrappedMasterByRecovery: wrappedByRecovery,
    },
    entries: encryptedEntries,
  };
}

/**
 * Validates backup structure, version, and cryptographic fields before import.
 */
export function validateEncryptedBackup(data) {
  if (!data || typeof data !== 'object') {
    return { valid: false, error: 'Backup file is not a valid JSON object.' };
  }
  if (data.format !== BACKUP_FORMAT) {
    return { valid: false, error: 'Unrecognized backup format.' };
  }
  if (![BACKUP_VERSION, 2].includes(data.version)) {
    return {
      valid: false,
      error: `Unsupported backup version (${String(data.version)}).`,
    };
  }
  if (
    !data.crypto ||
    !isValidWrappedKey(data.crypto.wrappedMasterByPasscode) ||
    !isValidWrappedKey(data.crypto.wrappedMasterByRecovery)
  ) {
    return { valid: false, error: 'Backup is missing valid encryption key metadata.' };
  }
  if (!Array.isArray(data.entries)) {
    return { valid: false, error: 'Backup entries list is invalid.' };
  }

  for (const entry of data.entries) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      typeof entry.entryDate !== 'string' ||
      entry.isEncrypted !== true ||
      typeof entry.ciphertext !== 'string' ||
      typeof entry.iv !== 'string'
    ) {
      return {
        valid: false,
        error: 'Backup contains corrupted or unencrypted entry records.',
      };
    }
  }

  return {
    valid: true,
    summary: {
      entryCount: data.entries.length,
      exportedAt: data.exportedAt || null,
    },
  };
}

/**
 * Replaces current IndexedDB entries and cryptographic metadata with the validated backup.
 * Caller must obtain explicit user confirmation before invoking this.
 */
export async function restoreEncryptedBackup(data) {
  const check = validateEncryptedBackup(data);
  if (!check.valid) {
    throw new Error(check.error);
  }

  const db = await getDatabase();
  // Restoring a backup replaces local content. Any pending outbox/conflict
  // state for the previous content is invalidated; record sync baselines are
  // cleared so restored pages are uploaded as new roots rather than silently
  // extending the current cloud head (which would overwrite newer pages on
  // other devices). The pull cursor is intentionally retained so older cloud
  // revisions are not re-applied over the restored backup; other devices
  // will surface a conflict if their head is newer.
  const tx = db.transaction(
    [
      STORES.ENTRIES,
      STORES.META,
      STORES.OUTBOX,
      STORES.CONFLICTS,
      STORES.RECORD_STATE,
    ],
    'readwrite'
  );
  const entryStore = tx.objectStore(STORES.ENTRIES);
  const metaStore = tx.objectStore(STORES.META);
  await tx.objectStore(STORES.OUTBOX).clear();
  await tx.objectStore(STORES.CONFLICTS).clear();
  await tx.objectStore(STORES.RECORD_STATE).clear();

  await entryStore.clear();
  for (const entry of data.entries) {
    await entryStore.put({
      id: entry.id,
      entryDate: entry.entryDate,
      createdAt: entry.createdAt || new Date().toISOString(),
      updatedAt: entry.updatedAt || new Date().toISOString(),
      syncVersion: entry.syncVersion || 1,
      isDeleted: Boolean(entry.isDeleted),
      ...(entry.formatVersion === 2 && { formatVersion: 2 }),
      isEncrypted: true,
      ciphertext: entry.ciphertext,
      iv: entry.iv,
    });
  }

  const now = new Date().toISOString();
  await metaStore.put({
    key: 'wrappedMasterByPasscode',
    value: data.crypto.wrappedMasterByPasscode,
    updatedAt: now,
  });
  await metaStore.put({
    key: 'wrappedMasterByRecovery',
    value: data.crypto.wrappedMasterByRecovery,
    updatedAt: now,
  });
  await metaStore.delete('v1Rollback');
  await metaStore.put({ key: 'entryFormat', value: data.version, updatedAt: now });
  await metaStore.put({
    key: 'authFailureState',
    value: { count: 0, lockedUntil: 0 },
    updatedAt: now,
  });

  await tx.done;
  notifyLocalDiaryChange('*');
  return check.summary;
}
