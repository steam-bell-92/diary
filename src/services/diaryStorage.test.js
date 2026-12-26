import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  generateMasterKey,
  generateRecoveryKey,
  normalizeRecoveryKey,
  wrapMasterKey,
  unwrapMasterKey,
  encryptPayload,
  decryptPayload,
  assertWebCryptoAvailable,
} from './encryption';
import { getDatabase, STORES } from './database';
import {
  createBlankEntry,
  saveEntry,
  loadAllEntries,
  deleteEntryById,
  formatLocalDateISO,
} from './diaryStorage';
import {
  initializeDiarySecurity,
  authenticateWithPasscode,
  recoverWithRecoveryKey,
  changePasscode,
  rotateRecoveryKey,
  getAuthLockoutState,
  eraseDiaryAndReset,
} from './authService';
import {
  exportEncryptedBackup,
  validateEncryptedBackup,
  restoreEncryptedBackup,
  BACKUP_FORMAT,
  BACKUP_VERSION,
} from './backupService';

describe('Key Hierarchy & AES-GCM Encryption', () => {
  it('wraps and unwraps a random Master Key with passcode and recovery key', async () => {
    const master = await generateMasterKey(true);
    const recovery = generateRecoveryKey();

    const wrappedPass = await wrapMasterKey(master, 'velvet-candle-42', 1000);
    const wrappedRec = await wrapMasterKey(master, recovery, 1000);

    const unwrappedFromPass = await unwrapMasterKey(wrappedPass, 'velvet-candle-42', false);
    const unwrappedFromRec = await unwrapMasterKey(wrappedRec, recovery, false);

    const enc = await encryptPayload({ secret: 'hello' }, unwrappedFromPass);
    const dec = await decryptPayload(enc.ciphertext, enc.iv, unwrappedFromRec);
    expect(dec.secret).toBe('hello');
  });

  it('uses a fresh unique IV for every encryption operation', async () => {
    const master = await generateMasterKey(false);
    const payload = { title: 'Same', content: 'Identical text' };

    const enc1 = await encryptPayload(payload, master);
    const enc2 = await encryptPayload(payload, master);

    expect(enc1.iv).not.toBe(enc2.iv);
    expect(enc1.ciphertext).not.toBe(enc2.ciphertext);
  });

  it('rejects tampered ciphertext and never falls back to plaintext', async () => {
    const master = await generateMasterKey(false);
    const enc = await encryptPayload({ title: 'Secret', content: 'Private' }, master);
    const tampered = 'A' + enc.ciphertext.slice(1);

    await expect(decryptPayload(tampered, enc.iv, master)).rejects.toThrow();
  });

  it('fails closed when Web Crypto API is unavailable', () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    try {
      expect(() => assertWebCryptoAvailable()).toThrow();
    } finally {
      vi.stubGlobal('crypto', originalCrypto);
    }
  });
});

describe('Authentication, Lockout, Recovery & Passcode Change', () => {
  beforeEach(async () => {
    await eraseDiaryAndReset();
  });

  it('completes setup, unlock, wrong passcode rejection, and progressive delay', async () => {
    const setup = await initializeDiarySecurity('autumn-library-99');
    expect(setup.ok).toBe(true);
    expect(setup.recoveryKey).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/);

    // Correct passcode unlocks
    const okUnlock = await authenticateWithPasscode('autumn-library-99');
    expect(okUnlock.ok).toBe(true);
    expect(okUnlock.masterKey).toBeTruthy();

    // Wrong passcodes fail and trigger progressive delay on 4th failure
    for (let i = 1; i <= 3; i += 1) {
      const fail = await authenticateWithPasscode('wrong-pass');
      expect(fail.ok).toBe(false);
      expect(fail.lockedUntil).toBe(0);
    }

    const fourthFail = await authenticateWithPasscode('wrong-pass');
    expect(fourthFail.ok).toBe(false);
    expect(fourthFail.lockedUntil).toBeGreaterThan(Date.now());

    const lockout = await getAuthLockoutState();
    expect(lockout.count).toBe(4);
    expect(lockout.lockedUntil).toBeGreaterThan(Date.now());
  });

  it('recovers access with recovery key, rejects wrong recovery key, and preserves entries', async () => {
    const setup = await initializeDiarySecurity('initial-pass-123');
    const entry = createBlankEntry({
      entryDate: '2026-12-26',
      title: 'Preserved Memory',
      content: 'Rain on the tall library windows.',
      isBookmarked: true,
    });
    await saveEntry(entry, setup.masterKey);

    // Incorrect recovery key fails
    const badRecover = await recoverWithRecoveryKey(
      '0000-0000-0000-0000-0000-0000-0000-0000',
      'new-pass-456'
    );
    expect(badRecover.ok).toBe(false);

    // Valid recovery key (even with lowercase / missing dashes) restores access
    const compactKey = setup.recoveryKey.replace(/-/g, '').toLowerCase();
    expect(normalizeRecoveryKey(compactKey)).toBe(setup.recoveryKey);

    const recovered = await recoverWithRecoveryKey(compactKey, 'new-pass-456');
    expect(recovered.ok).toBe(true);

    // Old passcode no longer works; new passcode works and entries are intact
    const oldUnlock = await authenticateWithPasscode('initial-pass-123');
    expect(oldUnlock.ok).toBe(false);

    const newUnlock = await authenticateWithPasscode('new-pass-456');
    expect(newUnlock.ok).toBe(true);

    const entries = await loadAllEntries(newUnlock.masterKey);
    expect(entries).toHaveLength(1);
    expect(entries[0].title).toBe('Preserved Memory');
    expect(entries[0].content).toBe('Rain on the tall library windows.');
  });

  it('changes passcode and rotates recovery key while preserving entries', async () => {
    const setup = await initializeDiarySecurity('first-pass-111');
    const entry = createBlankEntry({
      title: 'Quiet Tea',
      content: 'Earl grey and candlelight.',
    });
    await saveEntry(entry, setup.masterKey);

    const changed = await changePasscode('first-pass-111', 'second-pass-222');
    expect(changed.ok).toBe(true);

    const rotated = await rotateRecoveryKey('second-pass-222');
    expect(rotated.ok).toBe(true);
    expect(rotated.recoveryKey).not.toBe(setup.recoveryKey);

    // Old recovery key no longer works
    const oldRec = await recoverWithRecoveryKey(setup.recoveryKey, 'third-pass-333');
    expect(oldRec.ok).toBe(false);

    // New recovery key works
    const newRec = await recoverWithRecoveryKey(rotated.recoveryKey, 'third-pass-333');
    expect(newRec.ok).toBe(true);

    const entries = await loadAllEntries(newRec.masterKey);
    expect(entries[0].title).toBe('Quiet Tea');
  });
});

describe('Fail-Closed Storage & Encrypted Backup/Restore', () => {
  beforeEach(async () => {
    await eraseDiaryAndReset();
  });

  it('refuses to save or load entries without an active key', async () => {
    const entry = createBlankEntry({ title: 'No Key', content: 'Must fail' });
    await expect(saveEntry(entry, null)).rejects.toThrow();
    await expect(loadAllEntries(null)).rejects.toThrow();
  });

  it('encrypts all private fields in IndexedDB and handles corrupted records safely', async () => {
    const setup = await initializeDiarySecurity('secure-key-777');
    const entry = createBlankEntry({
      title: 'Hidden Title',
      content: 'Hidden Content',
      botanicalAccent: 'rose',
      isBookmarked: true,
    });
    await saveEntry(entry, setup.masterKey);

    const db = await getDatabase();
    const raw = await db.get(STORES.ENTRIES, entry.id);
    expect(raw.isEncrypted).toBe(true);
    expect(raw.title).toBeUndefined();
    expect(raw.content).toBeUndefined();
    expect(raw.isBookmarked).toBeUndefined();
    expect(raw.botanicalAccent).toBeUndefined();

    // Corrupt ciphertext and verify no plaintext fallback occurs
    await db.put(STORES.ENTRIES, { ...raw, ciphertext: 'corrupted==' });
    const loaded = await loadAllEntries(setup.masterKey);
    expect(loaded[0].decryptionFailed).toBe(true);
    expect(loaded[0].content).toBe('');

    await deleteEntryById(entry.id);
    expect(await loadAllEntries(setup.masterKey)).toHaveLength(0);
  });

  it('exports and restores encrypted backups and rejects invalid backups', async () => {
    const setup = await initializeDiarySecurity('backup-pass-999');
    const entry = createBlankEntry({
      entryDate: formatLocalDateISO(new Date(2026, 11, 26)),
      title: 'Archive Page',
      content: 'Preserved in encrypted backup.',
    });
    await saveEntry(entry, setup.masterKey);

    const backup = await exportEncryptedBackup();
    expect(backup.format).toBe(BACKUP_FORMAT);
    expect(backup.version).toBe(BACKUP_VERSION);
    expect(backup.entries).toHaveLength(1);
    expect(backup.entries[0].title).toBeUndefined();
    expect(backup.entries[0].content).toBeUndefined();

    expect(validateEncryptedBackup(backup).valid).toBe(true);
    expect(validateEncryptedBackup({ ...backup, version: 999 }).valid).toBe(false);

    // Erase database, then restore from backup
    await eraseDiaryAndReset();
    await restoreEncryptedBackup(backup);

    const unlocked = await authenticateWithPasscode('backup-pass-999');
    expect(unlocked.ok).toBe(true);
    const restoredEntries = await loadAllEntries(unlocked.masterKey);
    expect(restoredEntries).toHaveLength(1);
    expect(restoredEntries[0].title).toBe('Archive Page');
    expect(restoredEntries[0].content).toBe('Preserved in encrypted backup.');
  });
});
