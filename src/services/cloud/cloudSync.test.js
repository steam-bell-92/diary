import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryCloudService } from './memoryBackend';
import { STORES, getMetaValue, deleteMetaValue } from '../database';
import { base64ToBytes, bytesToBase64, generateMasterKey } from '../encryption';
import {
  setupFirstDevice,
  pairSecondDevice,
  createSyncedEntry,
  loadEntriesOn,
  removeEntryOn,
  actOn,
  activate,
  uniqueDbName,
  USER_A,
  USER_B,
} from './cloudTestHelpers';
import {
  authenticateWithPasscode,
  isSecurityInitialized,
  initializeDiarySecurity,
  rotateRecoveryKey,
} from '../authService';
import {
  rotateMasterKeyLocal,
  publishPendingKeyEpoch,
  getCloudBinding,
} from '../keyRotation';
import {
  beginDevicePairing,
  approvePairingFromCode,
  completeDevicePairing,
  enrollFromRecoveryKey,
  retryPendingEnrollmentConfirm,
} from './enrollmentService';
import { decodePairingCode, encodePairingCode } from '../keyTransfer';
import { ensureDeviceIdentity, publicDeviceInfo } from '../deviceIdentity';
import { createSyncEngine } from '../syncEngine';
import { exportEncryptedBackup, restoreEncryptedBackup } from '../backupService';
import { decryptRevisionEnvelope } from '../syncRecord';
import { saveEntry, createBlankEntry, loadAllEntries } from '../diaryStorage';
import { migrateToV2 } from '../migration';

const TITLE_MARKER = 'A private title 92817';
const CONTENT_MARKER = 'skylark-secret-2817';

async function editEntryOn(device, entryId, patch) {
  await actOn(device);
  const entries = await loadAllEntries(device.key);
  const target = entries.find((e) => e.id === entryId);
  if (!target) throw new Error('entry not found for edit');
  return saveEntry({ ...target, ...patch }, device.key);
}

async function freshDevice(service, label, userId = USER_A) {
  const dbName = uniqueDbName(label);
  const db = await activate(dbName);
  const identity = await ensureDeviceIdentity();
  const backend = service.forUser(userId);
  return {
    db,
    dbName,
    identity,
    deviceId: identity.id,
    backend,
    dbHandle: db,
    userId,
    email: 'synthetic@example.test',
  };
}

describe('device pairing, key transfer, revocation checks', () => {
  let service;
  let first;

  beforeEach(async () => {
    service = new MemoryCloudService();
    first = await setupFirstDevice({
      service,
      dbName: uniqueDbName('first'),
      entries: [
        {
          entryDate: '2026-01-01',
          title: TITLE_MARKER,
          content: CONTENT_MARKER,
          botanicalAccent: 'rose',
          isBookmarked: true,
        },
      ],
    });
    await first.engine.syncNow();
    expect(first.engine.getStatus().pendingCount).toBe(0);
  });

  it('pairs a fresh device end-to-end and keeps plaintext and secrets off the server', async () => {
    const second = await pairSecondDevice({
      service,
      first,
      dbName: uniqueDbName('second'),
    });
    await second.engine.syncNow();

    const entries = await loadEntriesOn(second);
    expect(entries).toHaveLength(1);
    expect(entries[0].title).toBe(TITLE_MARKER);
    expect(entries[0].content).toBe(CONTENT_MARKER);
    expect(entries[0].botanicalAccent).toBe('rose');
    expect(entries[0].isBookmarked).toBe(true);

    // Each device has its own independent local passcode wrap.
    expect((await authenticateWithPasscode(second.passcode)).ok).toBe(true);
    expect((await authenticateWithPasscode(first.passcode)).ok).toBe(false);

    // Inspect everything the server ever received/stored.
    const dump = JSON.stringify({
      calls: service.calls,
      revisions: service.revisions,
      devices: [...service.devices.values()],
      envelopes: [...service.keyEnvelopes.values()],
      pairing: [...service.pairingRequests.values()],
      accounts: [...service.accounts.values()],
    });
    for (const secret of [
      TITLE_MARKER,
      CONTENT_MARKER,
      'private title',
      'skylark',
      first.passcode,
      second.passcode,
      first.recoveryKey,
      first.identity.privateKeyJwk.d,
      second.identity.privateKeyJwk.d,
    ]) {
      expect(dump).not.toContain(secret);
    }
    // Recovery envelope is wrapped, never plaintext.
    expect(JSON.stringify([...service.accounts.values()])).toContain('wrappedKey');

    // Every stored revision row is ciphertext-only with graph metadata.
    expect(service.revisions.length).toBeGreaterThan(0);
    for (const row of service.revisions) {
      expect(typeof row.ciphertext).toBe('string');
      expect(row.ciphertext.length).toBeGreaterThan(30);
    }
    // Revoked device cannot sync.
    await first.backend.revokeDevice(first.deviceId, second.deviceId);
    const status = await second.engine.syncNow();
    expect(status.blockedReason).toBe('revoked');
  });

  it('rejects tampered ciphertext, wrong keys and mismatched AAD bindings', async () => {
    const row = service.revisions[0];
    const revision = {
      id: row.id,
      recordId: row.recordId,
      parentRevisionId: row.parentRevisionId,
      deviceId: row.deviceId,
      keyEpoch: row.keyEpoch,
      ciphertext: row.ciphertext,
      iv: row.iv,
    };
    const decoded = await decryptRevisionEnvelope({
      revision,
      masterKey: first.key,
      userId: first.userId,
    });
    expect(decoded.record.id).toBe(revision.recordId);

    // Ciphertext bit-flip must fail authentication.
    const bytes = base64ToBytes(row.ciphertext);
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    await expect(
      decryptRevisionEnvelope({
        revision: { ...revision, ciphertext: bytesToBase64(bytes) },
        masterKey: first.key,
        userId: first.userId,
      })
    ).rejects.toThrow();

    // IV tamper must fail authentication.
    const ivBytes = base64ToBytes(row.iv);
    ivBytes[0] ^= 0x01;
    await expect(
      decryptRevisionEnvelope({
        revision: { ...revision, iv: bytesToBase64(ivBytes) },
        masterKey: first.key,
        userId: first.userId,
      })
    ).rejects.toThrow();

    // Same ciphertext under a different account AAD (cross-account transplant) fails.
    await expect(
      decryptRevisionEnvelope({
        revision,
        masterKey: first.key,
        userId: USER_B,
      })
    ).rejects.toThrow();

    // Spoofed sender device id in the outer AAD fails.
    await expect(
      decryptRevisionEnvelope({
        revision: { ...revision, deviceId: 'spoofed-device-id' },
        masterKey: first.key,
        userId: first.userId,
      })
    ).rejects.toThrow();

    // A different random master key cannot decrypt.
    const otherKey = await generateMasterKey(true);
    await expect(
      decryptRevisionEnvelope({
        revision,
        masterKey: otherKey,
        userId: first.userId,
      })
    ).rejects.toThrow();

    // Graph metadata tampering (record id) fails inner authenticated metadata.
    await expect(
      decryptRevisionEnvelope({
        revision: { ...revision, recordId: 'f0000000-0000-4000-8000-000000000000' },
        masterKey: first.key,
        userId: first.userId,
      })
    ).rejects.toThrow();
  });

  it('rejects tampered tokens, expired requests, wrong passcodes and code reuse', async () => {
    const third = await freshDevice(service, 'third');
    const deviceInfo = publicDeviceInfo(third.identity);

    // Tampered token inside a structurally valid QR payload.
    const begun = await beginDevicePairing({ backend: third.backend, deviceInfo });
    expect(begun.ok).toBe(true);
    const payload = decodePairingCode(begun.code);
    expect(payload).toBeTruthy();
    const tamperedCode = encodePairingCode({
      ...payload,
      token: `${payload.token.slice(0, -4)}AAAA`,
    });
    await actOn(first);
    const tampered = await approvePairingFromCode({
      backend: first.backend,
      trustedDeviceId: first.deviceId,
      userId: first.userId,
      code: tamperedCode,
      passcode: first.passcode,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.error).toMatch(/token/i);

    // Expired request (server clock says past).
    service.pairingRequests.get(begun.requestId).expiresAt = Date.now() - 1000;
    const expired = await approvePairingFromCode({
      backend: first.backend,
      trustedDeviceId: first.deviceId,
      userId: first.userId,
      code: begun.code,
      passcode: first.passcode,
    });
    expect(expired.ok).toBe(false);
    expect(expired.error).toMatch(/expired/i);

    // Fresh request for the wrong-passcode and happy-path checks.
    await actOn(third);
    const begun2 = await beginDevicePairing({ backend: third.backend, deviceInfo });
    expect(begun2.ok).toBe(true);

    await actOn(first);
    const wrongPass = await approvePairingFromCode({
      backend: first.backend,
      trustedDeviceId: first.deviceId,
      userId: first.userId,
      code: begun2.code,
      passcode: 'not-the-passcode',
    });
    expect(wrongPass.ok).toBe(false);

    const approved = await approvePairingFromCode({
      backend: first.backend,
      trustedDeviceId: first.deviceId,
      userId: first.userId,
      code: begun2.code,
      passcode: first.passcode,
    });
    expect(approved.ok).toBe(true);

    // Same code cannot be approved twice (single-use server request).
    const replay = await approvePairingFromCode({
      backend: first.backend,
      trustedDeviceId: first.deviceId,
      userId: first.userId,
      code: begun2.code,
      passcode: first.passcode,
    });
    expect(replay.ok).toBe(false);

    await actOn(third);
    const completed = await completeDevicePairing({
      backend: third.backend,
      requestId: begun2.requestId,
      ephemeralPrivateKeyJwk: begun2.ephemeralPrivateKeyJwk,
      userId: first.userId,
      email: first.email,
      deviceInfo,
      newPasscode: 'third-passcode-123',
    });
    expect(completed.ok).toBe(true);
    expect(await isSecurityInitialized()).toBe(true);

    // A device with an existing local diary cannot start pairing again.
    const rebegin = await beginDevicePairing({ backend: third.backend, deviceInfo });
    expect(rebegin.ok).toBe(false);
    expect(rebegin.code).toBe('local-diary-exists');

    // Envelope is single-use: complete cannot be replayed on a fresh profile
    // with the same request either (device is no longer pending).
    const list = await third.backend.listPendingKeyEnvelopes(third.deviceId);
    expect(list).toHaveLength(0);
  });

  it('enforces single-use enrollment at the backend and exposes retryable confirm', async () => {
    const third = await freshDevice(service, 'retry-confirm');
    const deviceInfo = publicDeviceInfo(third.identity);
    const begun = await beginDevicePairing({ backend: third.backend, deviceInfo });
    await actOn(first);
    const approved = await approvePairingFromCode({
      backend: first.backend,
      trustedDeviceId: first.deviceId,
      userId: first.userId,
      code: begun.code,
      passcode: first.passcode,
    });
    expect(approved.ok).toBe(true);

    // Simulate a transient failure confirming enrollment after local install.
    await actOn(third);
    const realConfirm = third.backend.confirmDeviceEnrollment.bind(third.backend);
    let failOnce = true;
    third.backend.confirmDeviceEnrollment = async (args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Network unavailable.');
      }
      return realConfirm(args);
    };
    const result = await completeDevicePairing({
      backend: third.backend,
      requestId: begun.requestId,
      ephemeralPrivateKeyJwk: begun.ephemeralPrivateKeyJwk,
      userId: first.userId,
      email: first.email,
      deviceInfo,
      newPasscode: 'retry-passcode-123',
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('confirm-pending');
    // Local key was installed, but no binding exists yet.
    expect(await isSecurityInitialized()).toBe(true);
    expect(await getCloudBinding()).toBeNull();

    // Envelope still pending server-side: a second confirm attempt works once.
    const retried = await retryPendingEnrollmentConfirm({
      backend: third.backend,
      deviceInfo,
    });
    expect(retried.ok).toBe(true);
    expect((await getCloudBinding()).userId).toBe(first.userId);
    const again = await retryPendingEnrollmentConfirm({
      backend: third.backend,
      deviceInfo,
    });
    expect(again.nothingPending).toBe(true);
  });

  it('isolates accounts and blocks cross-account binding or approval', async () => {
    const otherBackend = service.forUser(USER_B);
    expect(await otherBackend.listDevices()).toEqual([]);
    expect(await otherBackend.getAccountKey()).toBeNull();
    await expect(
      otherBackend.syncPull({ deviceId: first.deviceId, afterSeq: 0 })
    ).rejects.toThrow(/not registered/i);

    // Another account cannot approve or read the first account's pairing request.
    const third = await freshDevice(service, 'isolated', USER_A);
    const begun = await beginDevicePairing({
      backend: third.backend,
      deviceInfo: publicDeviceInfo(third.identity),
    });
    expect(begun.ok).toBe(true);
    expect(await otherBackend.getPairingRequest(begun.requestId)).toBeNull();
    await expect(
      otherBackend.approvePairingRequest({
        requestId: begun.requestId,
        trustedDeviceId: first.deviceId,
        envelope: {},
      })
    ).rejects.toThrow();

    // Another Google account cannot reuse the same device id.
    const otherIdentity = {
      ...publicDeviceInfo(first.identity),
      publicKeyJwk: third.identity.publicKeyJwk,
    };
    await expect(otherBackend.registerDevice(otherIdentity)).rejects.toThrow(
      /another account/i
    );

    // Binding mismatch: a diary bound to USER_A refuses USER_B.
    await actOn(first);
    const mismatch = await (await import('./enrollmentService')).initializeCloudAccount({
      backend: otherBackend,
      userId: USER_B,
      email: 'other@example.test',
      deviceId: first.deviceId,
      deviceInfo: publicDeviceInfo(first.identity),
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe('binding-mismatch');

    // A separate local diary refuses to upload into an account that already
    // holds a different encrypted diary.
    const localOnly = await freshDevice(service, 'local-only', USER_A);
    await actOn(localOnly);
    const init = await initializeDiarySecurity('local-only-pass-123');
    const localEntry = createBlankEntry({
      entryDate: '2026-04-01',
      title: 'Local only page',
      content: 'must not upload',
    });
    await saveEntry(localEntry, init.masterKey);
    await migrateToV2(init.masterKey);
    const revisionsBefore = service.revisions.length;
    const conflictBind = await (await import('./enrollmentService')).initializeCloudAccount({
      backend: localOnly.backend,
      userId: first.userId,
      email: first.email,
      deviceId: localOnly.deviceId,
      deviceInfo: publicDeviceInfo(localOnly.identity),
    });
    expect(conflictBind.ok).toBe(false);
    expect(conflictBind.code).toBe('account-exists');
    expect(service.revisions.length).toBe(revisionsBefore);
  });

  it('recovers on a fresh device only with the recovery key', async () => {
    const fresh = await freshDevice(service, 'recover');
    const deviceInfo = publicDeviceInfo(fresh.identity);

    const wrong = await enrollFromRecoveryKey({
      backend: fresh.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo,
      recoveryKeyInput: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH',
      newPasscode: 'recover-pass-123',
    });
    expect(wrong.ok).toBe(false);
    expect(await isSecurityInitialized()).toBe(false);

    const recovered = await enrollFromRecoveryKey({
      backend: fresh.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo,
      recoveryKeyInput: first.recoveryKey.toLowerCase(),
      newPasscode: 'recover-pass-123',
    });
    expect(recovered.ok).toBe(true);
    const engine = createSyncEngine({
      db: fresh.dbHandle,
      backend: fresh.backend,
      userId: first.userId,
      deviceId: fresh.deviceId,
      masterKey: recovered.masterKey,
      keyEpoch: 0,
    });
    await engine.syncNow();
    const entries = await loadAllEntries(recovered.masterKey);
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe(CONTENT_MARKER);

    // A different Google account has no cloud diary to recover even with the same key.
    const other = await freshDevice(service, 'recover-other', USER_B);
    const otherAttempt = await enrollFromRecoveryKey({
      backend: other.backend,
      userId: USER_B,
      email: 'other@example.test',
      deviceInfo: publicDeviceInfo(other.identity),
      recoveryKeyInput: first.recoveryKey,
      newPasscode: 'other-pass-123',
    });
    expect(otherAttempt.ok).toBe(false);
    expect(otherAttempt.error).toMatch(/no encrypted diary/i);
  });

  it('publishes a rotated local recovery envelope so only the new key recovers', async () => {
    await actOn(first);
    const rotated = await rotateRecoveryKey(first.passcode);
    expect(rotated.ok).toBe(true);
    expect(rotated.recoveryKey).not.toBe(first.recoveryKey);

    // The hook's publishRecoveryKey action performs these two steps: read the
    // freshly rotated local wrap, then publish it for the current epoch.
    const recoveryEnvelope = await getMetaValue('wrappedMasterByRecovery');
    await first.backend.publishRecoveryEnvelope({
      deviceId: first.deviceId,
      keyEpoch: 0,
      recoveryEnvelope,
    });
    expect(service.accounts.get(first.userId).recoveryEnvelope).toEqual(recoveryEnvelope);

    const oldKeyDevice = await freshDevice(service, 'recover-old-wrap');
    const oldAttempt = await enrollFromRecoveryKey({
      backend: oldKeyDevice.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo: publicDeviceInfo(oldKeyDevice.identity),
      recoveryKeyInput: first.recoveryKey,
      newPasscode: 'old-wrap-pass-123',
    });
    expect(oldAttempt.ok).toBe(false);
    expect(await isSecurityInitialized()).toBe(false);

    const newKeyDevice = await freshDevice(service, 'recover-new-wrap');
    const newAttempt = await enrollFromRecoveryKey({
      backend: newKeyDevice.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo: publicDeviceInfo(newKeyDevice.identity),
      recoveryKeyInput: rotated.recoveryKey,
      newPasscode: 'new-wrap-pass-123',
    });
    expect(newAttempt.ok).toBe(true);
    expect(newAttempt.masterKey).toBeTruthy();
  });

  it('removes only revoked devices without cryptographic history', async () => {
    const extra = await freshDevice(service, 'removable');
    await extra.backend.registerDevice(publicDeviceInfo(extra.identity));

    // Active devices cannot be pruned (Sign out disconnects locally).
    await expect(first.backend.removeDevice(extra.deviceId)).rejects.toThrow(/revoked/i);

    await first.backend.revokeDevice(first.deviceId, extra.deviceId);
    await first.backend.removeDevice(extra.deviceId);
    expect(await first.backend.getDevice(extra.deviceId)).toBeNull();

    // A device with key-envelope/revision history stays for audit integrity.
    const paired = await pairSecondDevice({
      service,
      first,
      dbName: uniqueDbName('paired-remove'),
    });
    await first.backend.revokeDevice(first.deviceId, paired.deviceId);
    await expect(first.backend.removeDevice(paired.deviceId)).rejects.toThrow(
      /cannot be removed/i
    );
  });
});

describe('two-device encrypted sync', () => {
  let service;
  let first;
  let second;

  beforeEach(async () => {
    service = new MemoryCloudService();
    first = await setupFirstDevice({
      service,
      dbName: uniqueDbName('sync-a'),
      entries: [
        {
          entryDate: '2026-02-01',
          title: TITLE_MARKER,
          content: CONTENT_MARKER,
        },
      ],
    });
    await first.engine.syncNow();
    second = await pairSecondDevice({
      service,
      first,
      dbName: uniqueDbName('sync-b'),
    });
    await second.engine.syncNow();
  });

  it('propagates create, edit, delete and tombstone across devices', async () => {
    // Create on first → second receives it.
    const created = await createSyncedEntry(
      first,
      { title: 'Second page', content: 'second page secret', botanicalAccent: 'fern' },
      '2026-02-02'
    );
    await first.engine.syncNow();
    await second.engine.syncNow();
    let secondEntries = await loadEntriesOn(second);
    expect(secondEntries.map((e) => e.title)).toEqual([TITLE_MARKER, 'Second page']);

    // Edit on second → first receives it.
    const firstEntry = secondEntries.find((e) => e.title === TITLE_MARKER);
    await editEntryOn(second, firstEntry.id, {
      title: 'Edited remotely',
      content: 'edited on second device',
    });
    await second.engine.syncNow();
    await first.engine.syncNow();
    let firstEntries = await loadEntriesOn(first);
    expect(
      firstEntries.find((e) => e.id === firstEntry.id).content
    ).toBe('edited on second device');

    // Delete on first → tombstone reaches second and hides the page.
    await removeEntryOn(first, created.id);
    await first.engine.syncNow();
    await second.engine.syncNow();
    secondEntries = await loadEntriesOn(second);
    expect(secondEntries.map((e) => e.id)).toEqual([firstEntry.id]);
    const tombstone = await second.db.get(STORES.ENTRIES, created.id);
    expect(tombstone.isDeleted).toBe(true);
    expect(tombstone.ciphertext).toBeTruthy();

    // Revision graph is append-only with valid parent links.
    const rows = service.revisions;
    const ids = new Set(rows.map((r) => r.id));
    for (const row of rows) {
      if (row.parentRevisionId) expect(ids.has(row.parentRevisionId)).toBe(true);
    }
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });

  it('keeps offline changes locally and retries idempotently after a lost acknowledgement', async () => {
    service.offline = true;
    const created = await createSyncedEntry(
      second,
      { title: 'Offline page', content: 'offline content stays safe' },
      '2026-02-03'
    );
    await second.engine.handleLocalChange(created.id);
    let status = await second.engine.syncNow();
    expect(status.phase).toBe('offline');
    expect(status.pendingCount).toBe(1);
    expect(status.online).toBe(false);
    // Editing again while offline coalesces into the single unsent revision.
    await editEntryOn(second, created.id, {
      title: 'Offline page v2',
      content: 'offline content edited before sync',
    });
    await second.engine.handleLocalChange(created.id);
    expect(await second.db.count(STORES.OUTBOX)).toBe(1);
    status = await second.engine.syncNow();
    expect(status.pendingCount).toBe(1);
    // Local content is intact and readable without any server.
    const localEntries = await loadEntriesOn(second);
    expect(localEntries.find((e) => e.id === created.id).content).toBe(
      'offline content edited before sync'
    );
    expect(service.revisions.some((r) => r.ciphertext.includes('offline'))).toBe(false);

    // Reconnect, but lose the server's acknowledgment the first time.
    service.offline = false;
    const realPush = second.backend.syncPush.bind(second.backend);
    let dropOnce = true;
    const sentEnvelopes = [];
    second.backend.syncPush = async (args) => {
      sentEnvelopes.push({ id: args.revision.id, ciphertext: args.revision.ciphertext, iv: args.revision.iv });
      const res = await realPush(args);
      if (dropOnce) {
        dropOnce = false;
        throw new Error('Network unavailable.');
      }
      return res;
    };
    status = await second.engine.syncNow();
    expect(status.pendingCount).toBe(1);
    expect(status.phase).toBe('offline');
    expect(service.revisions.filter((r) => r.recordId === created.id)).toHaveLength(1);

    // Retry reuses the exact frozen envelope → server treats it as duplicate.
    status = await second.engine.syncNow();
    expect(status.pendingCount).toBe(0);
    expect(sentEnvelopes).toHaveLength(2);
    expect(sentEnvelopes[1]).toEqual(sentEnvelopes[0]);
    expect(service.revisions.filter((r) => r.recordId === created.id)).toHaveLength(1);

    // No-op sync does not upload duplicates.
    const countBefore = service.revisions.length;
    await second.engine.syncNow();
    expect(service.revisions.length).toBe(countBefore);

    // First device receives the page.
    await first.engine.syncNow();
    const firstEntries = await loadEntriesOn(first);
    expect(firstEntries.find((e) => e.id === created.id)?.content).toBe(
      'offline content edited before sync'
    );
  });

  it('blocks sync for legacy v1 pages and resumes after an explicit v2 upgrade', async () => {
    // Simulate an older diary that still writes legacy v1 records on this device.
    await actOn(first);
    await deleteMetaValue('entryFormat');
    const legacy = createBlankEntry({
      entryDate: '2026-01-05',
      title: 'Legacy page',
      content: 'legacy v1 content',
    });
    await saveEntry(legacy, first.key);
    const rawLegacy = await first.db.get(STORES.ENTRIES, legacy.id);
    expect(rawLegacy.formatVersion).toBeUndefined();

    let status = await first.engine.syncNow();
    expect(status.blockedReason).toBe('needs-migration');
    expect(status.phase).toBe('blocked');
    expect(service.revisions.some((r) => r.recordId === legacy.id)).toBe(false);

    const converted = await migrateToV2(first.key);
    expect(converted).toBeGreaterThan(0);

    // Retrying on the same engine clears the retryable block and uploads v2.
    status = await first.engine.syncNow();
    expect(status.blockedReason).toBeNull();
    expect(status.phase).toBe('synced');
    expect(service.revisions.some((r) => r.recordId === legacy.id)).toBe(true);

    await second.engine.syncNow();
    const entries = await loadEntriesOn(second);
    expect(entries.find((e) => e.id === legacy.id)?.content).toBe('legacy v1 content');
    expect((await second.db.get(STORES.ENTRIES, legacy.id)).formatVersion).toBe(2);
  });

  it('defers applying a remote revision while the same page has unsaved in-memory edits', async () => {
    const entryId = (await loadEntriesOn(first))[0].id;
    await editEntryOn(first, entryId, { content: 'remote edit while second typing' });
    await first.engine.syncNow();

    let typing = true;
    const cursorBefore = second.engine.getStatus().cursor;
    await second.engine.dispose();
    const guarded = createSyncEngine({
      db: second.db,
      backend: second.backend,
      userId: first.userId,
      deviceId: second.deviceId,
      masterKey: second.key,
      keyEpoch: 0,
      hasUnsavedLocalEdit: (id) => typing && id === entryId,
    });
    let status = await guarded.syncNow();
    // The pull cursor does not advance past a deferred revision.
    expect(status.cursor).toBe(cursorBefore);
    // Remote edit has not overwritten the local page while typing.
    expect((await loadEntriesOn(second))[0].content).toBe(CONTENT_MARKER);

    typing = false;
    status = await guarded.syncNow();
    expect((await loadEntriesOn(second))[0].content).toBe(
      'remote edit while second typing'
    );
    second.engine = guarded;
  });
});

describe('conflict preservation and resolution', () => {
  let service;
  let first;
  let second;
  let entryId;

  beforeEach(async () => {
    service = new MemoryCloudService();
    first = await setupFirstDevice({
      service,
      dbName: uniqueDbName('conf-a'),
      entries: [
        {
          entryDate: '2026-02-10',
          title: 'Base title',
          content: 'base content',
          isBookmarked: true,
        },
      ],
    });
    await first.engine.syncNow();
    second = await pairSecondDevice({
      service,
      first,
      dbName: uniqueDbName('conf-b'),
    });
    await second.engine.syncNow();
    entryId = (await loadEntriesOn(first))[0].id;
  });

  async function makeConcurrentEdits() {
    await editEntryOn(first, entryId, {
      title: 'First device title',
      content: 'first device content',
    });
    await first.engine.syncNow();
    await editEntryOn(second, entryId, {
      title: 'Second device title',
      content: 'second device content',
    });
    await second.engine.syncNow();
    const conflicts = await second.engine.getConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].recordId).toBe(entryId);
    expect(second.engine.getStatus().conflictCount).toBe(1);
    // Neither side pushed yet; first still sees its own content.
    await first.engine.syncNow();
    expect((await loadEntriesOn(first))[0].content).toBe('first device content');
  }

  it('review both preserves local and remote without mutating anything', async () => {
    await makeConcurrentEdits();
    const detail = await second.engine.describeConflict(entryId);
    expect(detail.local.content).toBe('second device content');
    expect(detail.local.title).toBe('Second device title');
    expect(detail.remotes).toHaveLength(1);
    expect(detail.remotes[0].record.content).toBe('first device content');
    expect(detail.remotes[0].record.title).toBe('First device title');
    // Review-only resolution returns the same description and keeps the conflict.
    const reviewed = await second.engine.resolveConflict(entryId, { choice: 'review' });
    expect(reviewed.local.content).toBe('second device content');
    expect((await second.engine.getConflicts())).toHaveLength(1);
    expect((await loadEntriesOn(second))[0].content).toBe('second device content');
  });

  it('keep-remote discards local pending cleanly and adopts the cloud version', async () => {
    await makeConcurrentEdits();
    await second.engine.resolveConflict(entryId, { choice: 'keep-remote' });
    const status = await second.engine.syncNow();
    expect(status.conflictCount).toBe(0);
    expect(status.pendingCount).toBe(0);
    const secondEntries = await loadEntriesOn(second);
    expect(secondEntries[0].title).toBe('First device title');
    expect(secondEntries[0].content).toBe('first device content');
    expect(secondEntries[0].isBookmarked).toBe(true);

    // First device remains on its own content with no extra revisions needed.
    await first.engine.syncNow();
    expect((await loadEntriesOn(first))[0].content).toBe('first device content');
  });

  it('keep-local publishes a new revision over the chosen remote head', async () => {
    await makeConcurrentEdits();
    await second.engine.resolveConflict(entryId, { choice: 'keep-local' });
    let status = await second.engine.syncNow();
    expect(status.conflictCount).toBe(0);
    expect(status.pendingCount).toBe(0);
    expect((await loadEntriesOn(second))[0].content).toBe('second device content');

    // First device fast-forwards to the resolved revision (a descendant of its head).
    await first.engine.syncNow();
    expect(first.engine.getStatus().conflictCount).toBe(0);
    const firstEntries = await loadEntriesOn(first);
    expect(firstEntries[0].title).toBe('Second device title');
    expect(firstEntries[0].content).toBe('second device content');
  });

  it('manual merge writes the merged page and resolves both devices to it', async () => {
    await makeConcurrentEdits();
    const before = (await loadEntriesOn(second))[0].syncVersion;
    await second.engine.resolveConflict(entryId, {
      choice: 'merge',
      mergedFields: {
        entryDate: '2026-02-10',
        title: 'Merged title',
        content: 'first paragraph\n\nsecond paragraph',
        botanicalAccent: 'lavender',
        isBookmarked: true,
      },
    });
    const mergedLocal = await loadEntriesOn(second);
    expect(mergedLocal[0].title).toBe('Merged title');
    expect(mergedLocal[0].content).toBe('first paragraph\n\nsecond paragraph');
    expect(mergedLocal[0].syncVersion).toBeGreaterThan(before);

    await second.engine.syncNow();
    await first.engine.syncNow();
    const firstEntries = await loadEntriesOn(first);
    expect(firstEntries[0].title).toBe('Merged title');
    expect(firstEntries[0].content).toBe('first paragraph\n\nsecond paragraph');
    expect(firstEntries[0].botanicalAccent).toBe('lavender');
    expect(second.engine.getStatus().conflictCount).toBe(0);
    expect(first.engine.getStatus().conflictCount).toBe(0);

    // Further edits continue the linear history after the merge revision.
    await editEntryOn(first, entryId, { content: 'after merge edit' });
    await first.engine.syncNow();
    await second.engine.syncNow();
    expect((await loadEntriesOn(second))[0].content).toBe('after merge edit');
  });

  it('treats delete versus offline edit as a conflict and can resurrect or accept deletion', async () => {
    await removeEntryOn(first, entryId);
    await first.engine.syncNow();
    // Second edits while offline, then discovers the tombstone.
    await editEntryOn(second, entryId, { content: 'second edits before learning of delete' });
    await second.engine.syncNow();
    const conflicts = await second.engine.getConflicts();
    expect(conflicts).toHaveLength(1);
    const detail = await second.engine.describeConflict(entryId);
    expect(detail.local.content).toBe('second edits before learning of delete');
    expect(detail.remotes[0].isDeleted).toBe(true);

    // Keep local resurrects the page with a new revision over the tombstone.
    await second.engine.resolveConflict(entryId, { choice: 'keep-local' });
    await second.engine.syncNow();
    await first.engine.syncNow();
    const firstEntries = await loadEntriesOn(first);
    expect(firstEntries).toHaveLength(1);
    expect(firstEntries[0].content).toBe('second edits before learning of delete');
    expect(second.engine.getStatus().conflictCount).toBe(0);
    expect(first.engine.getStatus().conflictCount).toBe(0);

    // Now delete on second, first learns the tombstone, then conflict + keep remote.
    await removeEntryOn(second, entryId);
    await second.engine.syncNow();
    await first.engine.syncNow();
    expect(await loadEntriesOn(first)).toHaveLength(0);
    expect((await first.engine.getStatus()).conflictCount).toBe(0);
  });
});

describe('backup, tombstone safety and stale restore conflict', () => {
  let service;
  let first;
  let second;
  let entryId;

  beforeEach(async () => {
    service = new MemoryCloudService();
    first = await setupFirstDevice({
      service,
      dbName: uniqueDbName('backup-a'),
      entries: [
        {
          entryDate: '2026-03-01',
          title: 'Original title',
          content: 'original content',
          isBookmarked: true,
        },
      ],
    });
    await first.engine.syncNow();
    second = await pairSecondDevice({
      service,
      first,
      dbName: uniqueDbName('backup-b'),
    });
    await second.engine.syncNow();
    entryId = (await loadEntriesOn(first))[0].id;
  });

  it('restoring a stale encrypted backup surfaces a conflict instead of overwriting newer cloud content', async () => {
    await actOn(second);
    const staleBackup = await exportEncryptedBackup();

    // Newer edit on first reaches second.
    await editEntryOn(first, entryId, {
      title: 'Newer cloud title',
      content: 'newer cloud content must survive',
    });
    await first.engine.syncNow();
    await second.engine.syncNow();
    expect((await loadEntriesOn(second))[0].content).toBe('newer cloud content must survive');

    // Restore the older backup on second.
    await actOn(second);
    await restoreEncryptedBackup(staleBackup);
    expect((await loadEntriesOn(second))[0].content).toBe('original content');

    // Second uploads restored content as a separate root; first detects the fork.
    await second.engine.syncNow();
    await first.engine.syncNow();
    expect(first.engine.getStatus().conflictCount).toBe(1);
    // First's local newer content is still intact while unresolved.
    expect((await loadEntriesOn(first))[0].content).toBe('newer cloud content must survive');

    // Keep the newer content on first and publish; second fast-forwards to it.
    await first.engine.resolveConflict(entryId, { choice: 'keep-local' });
    await first.engine.syncNow();
    await second.engine.syncNow();
    expect((await loadEntriesOn(second))[0].content).toBe('newer cloud content must survive');
    expect(second.engine.getStatus().conflictCount).toBe(0);
    expect(first.engine.getStatus().conflictCount).toBe(0);
  });

  it('restored tombstones stay tombstones and do not resurrect pages', async () => {
    await actOn(first);
    const tombstoneBackup = await exportEncryptedBackup();
    await removeEntryOn(second, entryId);
    await second.engine.syncNow();
    await first.engine.syncNow();
    expect(await loadEntriesOn(first)).toHaveLength(0);

    // Restoring the pre-delete backup on second re-uploads the page as a new
    // root; first receives it as a conflict against its tombstone and can
    // keep the deletion, which tombstones the restored page again everywhere.
    await actOn(second);
    await restoreEncryptedBackup(tombstoneBackup);
    await second.engine.syncNow();
    await first.engine.syncNow();
    expect(first.engine.getStatus().conflictCount).toBe(1);
    const detail = await first.engine.describeConflict(entryId);
    expect(detail.local.isDeleted).toBe(true);
    expect(detail.remotes[0].isDeleted).toBe(false);
    await first.engine.resolveConflict(entryId, { choice: 'keep-local' });
    await first.engine.syncNow();
    await second.engine.syncNow();
    expect(await loadEntriesOn(first)).toHaveLength(0);
    expect(await loadEntriesOn(second)).toHaveLength(0);
    const rawOnSecond = await second.db.get(STORES.ENTRIES, entryId);
    expect(rawOnSecond.isDeleted).toBe(true);
    expect(first.engine.getStatus().conflictCount).toBe(0);
    expect(second.engine.getStatus().conflictCount).toBe(0);
  });
});

describe('master key rotation and epoch enforcement', () => {
  let service;
  let first;
  let second;

  beforeEach(async () => {
    service = new MemoryCloudService();
    first = await setupFirstDevice({
      service,
      dbName: uniqueDbName('rot-a'),
      entries: [
        {
          entryDate: '2026-04-01',
          title: 'Before rotation',
          content: 'content before key rotation',
        },
      ],
    });
    await first.engine.syncNow();
    second = await pairSecondDevice({
      service,
      first,
      dbName: uniqueDbName('rot-b'),
    });
    await second.engine.syncNow();
  });

  async function recreateEngine(device, key, keyEpoch) {
    device.engine.dispose();
    device.key = key;
    device.masterKey = key;
    device.engine = createSyncEngine({
      db: device.db,
      backend: device.backend,
      userId: device.userId,
      deviceId: device.deviceId,
      masterKey: key,
      keyEpoch,
    });
    return device.engine;
  }

  it('re-encrypts all pages atomically, publishes the new epoch and locks out stale devices', async () => {
    await actOn(first);
    const rawBefore = await first.db.getAll(STORES.ENTRIES);
    const oldKey = first.key;

    // Rotating requires the current recovery key (or generating a new one).
    const missingRecovery = await rotateMasterKeyLocal({
      currentPasscode: first.passcode,
    });
    expect(missingRecovery.ok).toBe(false);
    const wrongRecovery = await rotateMasterKeyLocal({
      currentPasscode: first.passcode,
      currentRecoveryKey: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH',
    });
    expect(wrongRecovery.ok).toBe(false);
    const wrongPass = await rotateMasterKeyLocal({
      currentPasscode: 'wrong-pass-123',
      currentRecoveryKey: first.recoveryKey,
    });
    expect(wrongPass.ok).toBe(false);
    expect(await first.db.getAll(STORES.ENTRIES)).toEqual(rawBefore);

    // Offline rotation: local commit succeeds, publication waits.
    service.offline = true;
    const rotated = await rotateMasterKeyLocal({
      currentPasscode: first.passcode,
      currentRecoveryKey: first.recoveryKey,
    });
    expect(rotated.ok).toBe(true);
    expect(rotated.keyEpoch).toBe(1);
    expect(rotated.recoveryKey).toBe(first.recoveryKey);
    expect(rotated.entryCount).toBe(1);

    const rawAfter = await first.db.getAll(STORES.ENTRIES);
    expect(rawAfter[0].ciphertext).not.toBe(rawBefore[0].ciphertext);
    // Old key no longer decrypts the re-encrypted local page.
    await expect(
      decryptRevisionEnvelope({
        revision: {
          id: 'x',
          recordId: rawAfter[0].id,
          deviceId: first.deviceId,
          parentRevisionId: null,
          keyEpoch: 1,
          ciphertext: rawBefore[0].ciphertext,
          iv: rawBefore[0].iv,
        },
        masterKey: oldKey,
        userId: first.userId,
      })
    ).rejects.toThrow();
    const entriesWithNewKey = await loadAllEntries(rotated.masterKey);
    expect(entriesWithNewKey[0].content).toBe('content before key rotation');
    // Passcode still unlocks the rotated local diary.
    expect((await authenticateWithPasscode(first.passcode)).ok).toBe(true);

    const publishOffline = await publishPendingKeyEpoch({
      backend: first.backend,
      userId: first.userId,
      deviceId: first.deviceId,
    });
    expect(publishOffline.ok).toBe(false);
    expect(publishOffline.pending).toBe(true);
    expect(service.accounts.get(first.userId).keyEpoch).toBe(0);

    service.offline = false;
    const published = await publishPendingKeyEpoch({
      backend: first.backend,
      userId: first.userId,
      deviceId: first.deviceId,
    });
    expect(published.ok).toBe(true);
    expect(service.accounts.get(first.userId).keyEpoch).toBe(1);
    const binding = await getCloudBinding();
    expect(binding.keyEpoch).toBe(1);
    expect(await getMetaValue('pendingEpochPublish')).toBeNull();

    // New engine for first re-uploads every page under epoch 1 as fresh roots.
    const engineA = await recreateEngine(first, rotated.masterKey, 1);
    const statusA = await engineA.syncNow();
    expect(statusA.pendingCount).toBe(0);
    expect(statusA.blockedReason).toBeNull();
    const epoch1Revisions = service.revisions.filter((r) => r.keyEpoch === 1);
    expect(epoch1Revisions).toHaveLength(1);
    expect(epoch1Revisions[0].parentRevisionId).toBeNull();

    // Stale device B (still epoch 0, not revoked) cannot apply epoch 1 rows.
    const statusB = await second.engine.syncNow();
    expect(statusB.blockedReason).toBe('rekey-required');
    expect(statusB.phase).toBe('blocked');

    // A stale device id cannot use its still-active registration to hijack the
    // account: re-registering must not promote it, and it cannot overwrite the
    // recovery envelope, advance the epoch, approve a pairing at the new epoch,
    // or push claimed new-epoch revisions. (Registering a brand-new device id
    // with the same Google session remains a documented nuisance/DoS limit.)
    await second.backend.registerDevice(publicDeviceInfo(second.identity));
    expect((await second.backend.getDevice(second.deviceId)).keyEpoch).toBe(0);
    const currentEnvelope = service.accounts.get(first.userId).recoveryEnvelope;
    await expect(
      second.backend.publishRecoveryEnvelope({
        deviceId: second.deviceId,
        keyEpoch: 1,
        recoveryEnvelope: currentEnvelope,
      })
    ).rejects.toThrow(/stale/i);
    await expect(
      second.backend.rotateAccountKey({
        deviceId: second.deviceId,
        expectedKeyEpoch: 1,
        recoveryEnvelope: currentEnvelope,
      })
    ).rejects.toThrow(/stale/i);
    await expect(
      second.backend.syncPush({
        deviceId: second.deviceId,
        revision: {
          id: globalThis.crypto.randomUUID(),
          recordId: 'stale-record',
          parentRevisionId: null,
          deviceId: second.deviceId,
          keyEpoch: 1,
          ciphertext: 'x'.repeat(64),
          iv: 'y'.repeat(16),
          clientCreatedAt: new Date().toISOString(),
        },
      })
    ).rejects.toThrow(/stale/i);

    const pendingPeer = await freshDevice(service, 'stale-approval-peer');
    const peerInfo = publicDeviceInfo(pendingPeer.identity);
    const requestId = globalThis.crypto.randomUUID();
    await pendingPeer.backend.createPairingRequest({
      requestId,
      deviceId: pendingPeer.deviceId,
      deviceName: peerInfo.name,
      platform: peerInfo.platform,
      devicePublicKeyJwk: peerInfo.publicKeyJwk,
      ephemeralPublicKeyJwk: peerInfo.publicKeyJwk,
      tokenHash: 'a'.repeat(64),
      expiresAt: service.now() + 5 * 60 * 1000,
    });
    await expect(
      second.backend.approvePairingRequest({
        requestId,
        trustedDeviceId: second.deviceId,
        envelope: {
          id: globalThis.crypto.randomUUID(),
          ephemeralPublicKeyJwk: peerInfo.publicKeyJwk,
          salt: 's'.repeat(24),
          iv: 'i'.repeat(16),
          ciphertext: 'c'.repeat(64),
          keyEpoch: 1,
        },
      })
    ).rejects.toThrow(/stale/i);

    // B's local page remains readable offline with its old key.
    expect((await loadEntriesOn(second))[0].content).toBe('content before key rotation');
    // B's old key cannot decrypt the epoch 1 ciphertext.
    await expect(
      decryptRevisionEnvelope({
        revision: {
          id: epoch1Revisions[0].id,
          recordId: epoch1Revisions[0].recordId,
          deviceId: epoch1Revisions[0].deviceId,
          parentRevisionId: null,
          keyEpoch: 1,
          ciphertext: epoch1Revisions[0].ciphertext,
          iv: epoch1Revisions[0].iv,
        },
        masterKey: second.key,
        userId: second.userId,
      })
    ).rejects.toThrow();

    // Fresh device recovers with the recovery key at epoch 1 and gets the data.
    const recovered = await freshDevice(service, 'rot-recover');
    const enrolled = await enrollFromRecoveryKey({
      backend: recovered.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo: publicDeviceInfo(recovered.identity),
      recoveryKeyInput: first.recoveryKey,
      newPasscode: 'recovered-pass-123',
    });
    expect(enrolled.ok).toBe(true);
    expect(enrolled.binding.keyEpoch).toBe(1);
    const engineC = createSyncEngine({
      db: recovered.dbHandle,
      backend: recovered.backend,
      userId: first.userId,
      deviceId: recovered.deviceId,
      masterKey: enrolled.masterKey,
      keyEpoch: 1,
    });
    await engineC.syncNow();
    const recoveredEntries = await loadAllEntries(enrolled.masterKey);
    expect(recoveredEntries).toHaveLength(1);
    expect(recoveredEntries[0].content).toBe('content before key rotation');
  });

  it('can generate a new recovery key during rotation and invalidates the old one', async () => {
    await actOn(first);
    const rotated = await rotateMasterKeyLocal({
      currentPasscode: first.passcode,
      generateNewRecoveryKey: true,
    });
    expect(rotated.ok).toBe(true);
    expect(rotated.recoveryKey).not.toBe(first.recoveryKey);
    expect(rotated.generatedNewRecoveryKey).toBe(true);
    expect(rotated.recoveryKey).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/);

    const published = await publishPendingKeyEpoch({
      backend: first.backend,
      userId: first.userId,
      deviceId: first.deviceId,
    });
    expect(published.ok).toBe(true);
    await recreateEngine(first, rotated.masterKey, 1);
    await first.engine.syncNow();

    const oldRecoveryDevice = await freshDevice(service, 'rot-old-recovery');
    const oldAttempt = await enrollFromRecoveryKey({
      backend: oldRecoveryDevice.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo: publicDeviceInfo(oldRecoveryDevice.identity),
      recoveryKeyInput: first.recoveryKey,
      newPasscode: 'old-recovery-pass-123',
    });
    expect(oldAttempt.ok).toBe(false);

    const newRecoveryDevice = await freshDevice(service, 'rot-new-recovery');
    const newAttempt = await enrollFromRecoveryKey({
      backend: newRecoveryDevice.backend,
      userId: first.userId,
      email: first.email,
      deviceInfo: publicDeviceInfo(newRecoveryDevice.identity),
      recoveryKeyInput: rotated.recoveryKey,
      newPasscode: 'new-recovery-pass-123',
    });
    expect(newAttempt.ok).toBe(true);
    const engine = createSyncEngine({
      db: newRecoveryDevice.dbHandle,
      backend: newRecoveryDevice.backend,
      userId: first.userId,
      deviceId: newRecoveryDevice.deviceId,
      masterKey: newAttempt.masterKey,
      keyEpoch: 1,
    });
    await engine.syncNow();
    const entries = await loadAllEntries(newAttempt.masterKey);
    expect(entries[0].content).toBe('content before key rotation');
  });

  it('refuses rotation when a v1 page exists and leaves data untouched', async () => {
    // Create a separate local-only v1 diary (not synced).
    const local = await freshDevice(service, 'rot-v1', USER_B);
    await actOn(local);
    const init = await initializeDiarySecurity('v1-passcode-123');
    const blank = createBlankEntry({ entryDate: '2026-05-01', title: 'Legacy', content: 'v1' });
    await saveEntry(blank, init.masterKey); // stays format v1
    const before = await local.dbHandle.getAll(STORES.ENTRIES);
    const attempt = await rotateMasterKeyLocal({
      currentPasscode: 'v1-passcode-123',
      currentRecoveryKey: init.recoveryKey,
    });
    expect(attempt.ok).toBe(false);
    expect(attempt.needsMigration).toBe(true);
    expect(await local.dbHandle.getAll(STORES.ENTRIES)).toEqual(before);
    expect(await getMetaValue('localKeyEpoch')).toBeNull();
  });
});
