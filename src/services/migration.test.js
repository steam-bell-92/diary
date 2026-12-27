import 'fake-indexeddb/auto';
import { it, expect, beforeEach } from 'vitest';
import { getDatabase, STORES } from './database';
import { createBlankEntry, saveEntry, loadAllEntries, deleteEntryById } from './diaryStorage';
import { initializeDiarySecurity, eraseDiaryAndReset } from './authService';
import { migrateToV2, rollbackToV1 } from './migration';
import { exportEncryptedBackup, restoreEncryptedBackup } from './backupService';

let key;
let db;
let first;
let second;

const raw = (entry) => db.get(STORES.ENTRIES, entry.id);

beforeEach(async () => {
  await eraseDiaryAndReset();
  db = await getDatabase();
  key = (await initializeDiarySecurity('synthetic-pass')).masterKey;
  first = createBlankEntry({
    entryDate: '2026-01-01',
    content: 'alpha',
    isBookmarked: true,
  });
  second = createBlankEntry({ entryDate: '2026-01-02', content: 'beta' });
  await saveEntry(first, key);
  await saveEntry(second, key);
});

it('migrates, preserves content and rolls back', async () => {
  const before = await raw(first);
  expect(await migrateToV2(key)).toBe(2);
  expect(await migrateToV2(key)).toBe(0);
  expect((await loadAllEntries(key)).map((entry) => entry.content)).toEqual(['alpha', 'beta']);
  await rollbackToV1();
  expect(await raw(first)).toEqual(before);
});

it('changes nothing when any record is corrupt', async () => {
  await db.put(STORES.ENTRIES, { ...(await raw(second)), ciphertext: 'AAAA' });
  const before = await db.getAll(STORES.ENTRIES);
  await expect(migrateToV2(key)).rejects.toThrow('Nothing was changed');
  expect(await db.getAll(STORES.ENTRIES)).toEqual(before);
});

it('detects swapped ciphertext, altered dates and forged deletion', async () => {
  await migrateToV2(key);
  const firstRecord = await raw(first);
  const secondRecord = await raw(second);
  for (const bad of [
    { ciphertext: secondRecord.ciphertext, iv: secondRecord.iv },
    { entryDate: '1999-01-01' },
    { isDeleted: true },
  ]) {
    await db.put(STORES.ENTRIES, { ...firstRecord, ...bad });
    expect(
      (await loadAllEntries(key)).find((entry) => entry.id === first.id).decryptionFailed
    ).toBe(true);
  }
});

it('keeps deletions through backup and restore', async () => {
  await migrateToV2(key);
  await deleteEntryById(first.id, key);
  await expect(saveEntry(first, key)).rejects.toThrow('deleted');
  const backup = await exportEncryptedBackup();
  expect(backup.version).toBe(2);
  await eraseDiaryAndReset();
  await restoreEncryptedBackup(backup);
  expect((await loadAllEntries(key)).map((entry) => entry.content)).toEqual(['beta']);
});
