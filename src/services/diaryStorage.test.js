import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  generateSalt,
  deriveKeyFromPasscode,
  hashPasscode,
  constantTimeEqual,
  encryptPayload,
  decryptPayload,
} from './encryption';
import { getDatabase, STORES } from './database';
import {
  createBlankEntry,
  saveEntry,
  loadAllEntries,
  deleteEntryById,
  seedWelcomeEntryIfEmpty,
  formatLocalDateISO,
  formatDisplayDate,
} from './diaryStorage';

describe('Web Crypto Encryption & Passcode Verification', () => {
  it('verifies correct passcodes and rejects incorrect passcodes in constant time', async () => {
    const salt = generateSalt();
    const verifier = await hashPasscode('candlelight-99', salt);
    const matching = await hashPasscode('candlelight-99', salt);
    const wrong = await hashPasscode('wrong-passcode', salt);

    expect(constantTimeEqual(verifier, matching)).toBe(true);
    expect(constantTimeEqual(verifier, wrong)).toBe(false);
  });

  it('encrypts with fresh random IVs and decrypts only with the matching key', async () => {
    const salt = generateSalt();
    const key = await deriveKeyFromPasscode('secret-ink', salt);
    const wrongKey = await deriveKeyFromPasscode('other-ink', salt);

    const payload = { title: 'Midnight', content: 'Quiet thoughts by the hearth.' };
    const enc1 = await encryptPayload(payload, key);
    const enc2 = await encryptPayload(payload, key);

    // Fresh IVs ensure distinct ciphertexts for identical plaintext
    expect(enc1.iv).not.toBe(enc2.iv);
    expect(enc1.ciphertext).not.toBe(enc2.ciphertext);

    const decrypted = await decryptPayload(enc1.ciphertext, enc1.iv, key);
    expect(decrypted).toEqual(payload);

    await expect(
      decryptPayload(enc1.ciphertext, enc1.iv, wrongKey)
    ).rejects.toThrow();
  });
});

describe('IndexedDB Diary Storage', () => {
  beforeEach(async () => {
    const db = await getDatabase();
    await db.clear(STORES.ENTRIES);
    await db.clear(STORES.META);
  });

  it('stores encrypted entries without leaking plaintext in IndexedDB', async () => {
    const salt = generateSalt();
    const key = await deriveKeyFromPasscode('diary-pass', salt);

    const entry = createBlankEntry({
      entryDate: '2026-12-26',
      title: 'Winter Solstice',
      content: 'Snow fell softly over the library roof.',
      isBookmarked: true,
    });

    await saveEntry(entry, key);

    // Inspect raw IndexedDB record directly
    const db = await getDatabase();
    const raw = await db.get(STORES.ENTRIES, entry.id);
    expect(raw.isEncrypted).toBe(true);
    expect(raw.title).toBeUndefined();
    expect(raw.content).toBeUndefined();
    expect(raw.ciphertext).toBeTruthy();
    expect(raw.iv).toBeTruthy();

    // Load & decrypt through diaryStorage
    const loaded = await loadAllEntries(key);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].title).toBe('Winter Solstice');
    expect(loaded[0].content).toBe('Snow fell softly over the library roof.');
    expect(loaded[0].isBookmarked).toBe(true);
  });

  it('updates and deletes entries cleanly', async () => {
    const salt = generateSalt();
    const key = await deriveKeyFromPasscode('diary-pass', salt);

    const seeded = await seedWelcomeEntryIfEmpty(key);
    expect(seeded).toHaveLength(1);

    const updated = await saveEntry(
      { ...seeded[0], title: 'Edited Title', content: 'Updated ink.' },
      key
    );
    expect(updated.syncVersion).toBeGreaterThan(seeded[0].syncVersion);

    const reloaded = await loadAllEntries(key);
    expect(reloaded[0].title).toBe('Edited Title');
    expect(reloaded[0].content).toBe('Updated ink.');

    await deleteEntryById(seeded[0].id);
    const afterDelete = await loadAllEntries(key);
    expect(afterDelete).toHaveLength(0);
  });

  it('formats local dates consistently without UTC off-by-one drift', () => {
    const localDate = new Date(2026, 11, 26, 23, 45);
    expect(formatLocalDateISO(localDate)).toBe('2026-12-26');
    expect(formatDisplayDate('2026-12-26')).toContain('2026');
    expect(formatDisplayDate('2026-12-26')).toContain('December');
  });
});
