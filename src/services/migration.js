import { getDatabase, getMetaValue, STORES } from './database';
import { encryptPayload, openRecord, entryAad } from './encryption';
import { notifyLocalDiaryChange } from './diaryStorage';

const ROLLBACK = 'v1Rollback';

// Convert and verify all records before writing, so a failed migration leaves data untouched.
export async function migrateToV2(masterKey) {
  const db = await getDatabase();
  const originals = (await db.getAll(STORES.ENTRIES)).filter((record) => record.formatVersion !== 2);
  const converted = [];

  for (const record of originals) {
    try {
      const payload = await openRecord(record, masterKey);
      const header = {
        ...record,
        formatVersion: 2,
        syncVersion: record.syncVersion || 1,
      };
      const next = {
        ...header,
        ...(await encryptPayload(payload, masterKey, entryAad(header))),
      };
      if (JSON.stringify(await openRecord(next, masterKey)) !== JSON.stringify(payload)) {
        throw new Error('verify');
      }
      converted.push(next);
    } catch {
      throw new Error(`Migration stopped: entry ${record.id} failed. Nothing was changed.`);
    }
  }

  const kept = (await getMetaValue(ROLLBACK)) || [];
  const tx = db.transaction([STORES.ENTRIES, STORES.META], 'readwrite');
  const current = await tx.objectStore(STORES.ENTRIES).getAll();
  const unchanged = originals.every((original) =>
    current.some(
      (record) => record.id === original.id && record.ciphertext === original.ciphertext
    )
  );
  if (!unchanged) {
    tx.abort();
    await tx.done.catch(() => {});
    throw new Error('Diary changed during migration. Nothing was changed.');
  }

  for (const record of converted) tx.objectStore(STORES.ENTRIES).put(record);
  tx.objectStore(STORES.META).put({ key: ROLLBACK, value: [...kept, ...originals] });
  tx.objectStore(STORES.META).put({ key: 'entryFormat', value: 2 });
  await tx.done;
  notifyLocalDiaryChange('*');
  return converted.length;
}

// Restores pre-migration records; edits made since migration are lost.
export async function rollbackToV1() {
  const originals = await getMetaValue(ROLLBACK);
  if (!originals) throw new Error('No rollback copy exists.');

  const db = await getDatabase();
  const tx = db.transaction([STORES.ENTRIES, STORES.META], 'readwrite');
  for (const record of originals) tx.objectStore(STORES.ENTRIES).put(record);
  tx.objectStore(STORES.META).delete(ROLLBACK);
  tx.objectStore(STORES.META).delete('entryFormat');
  await tx.done;
  notifyLocalDiaryChange('*');
}
