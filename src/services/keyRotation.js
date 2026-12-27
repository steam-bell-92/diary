import {
  getDatabase,
  getMetaValue,
  setMetaValue,
  deleteMetaValue,
  STORES,
} from './database';
import { META_KEYS } from './authService';
import {
  encryptPayload,
  exportMasterKeyBytes,
  entryAad,
  generateMasterKey,
  generateRecoveryKey,
  normalizeRecoveryKey,
  openRecord,
  unwrapMasterKey,
  wrapMasterKey,
} from './encryption';
import { validatePasscodeStrength } from './authService';

export async function getLocalKeyEpoch() {
  const value = await getMetaValue(META_KEYS.LOCAL_KEY_EPOCH);
  return Number(value) || 0;
}

export async function getCloudBinding() {
  return getMetaValue(META_KEYS.CLOUD_BINDING);
}

export async function setCloudBinding(binding) {
  await setMetaValue(META_KEYS.CLOUD_BINDING, binding);
}

export async function clearCloudBinding() {
  await deleteMetaValue(META_KEYS.CLOUD_BINDING);
}

export async function getPendingEpochPublish() {
  return getMetaValue(META_KEYS.PENDING_EPOCH_PUBLISH);
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function verifyRecoveryKeyMatchesMaster(recoveryEnvelope, normalizedKey, masterBytes) {
  try {
    const candidate = await unwrapMasterKey(recoveryEnvelope, normalizedKey, true);
    const candidateBytes = await exportMasterKeyBytes(candidate);
    try {
      return sameBytes(candidateBytes, masterBytes);
    } finally {
      candidateBytes.fill(0);
    }
  } catch {
    return false;
  }
}

/**
 * Master-key epoch rotation.
 *
 * Phase 1 (this function) is a single atomic IndexedDB transaction:
 *   - verify current passcode + current recovery key (or generate a new one)
 *   - generate a fresh 256-bit master key
 *   - re-wrap it under the passcode and recovery key
 *   - re-encrypt EVERY v2 entry and tombstone under the new key, verifying
 *     every record can be decrypted before committing
 *   - bump localKeyEpoch, record pendingEpochPublish, and clear all sync DAG
 *     state (the new epoch starts a fresh append-only graph)
 * An interruption before commit leaves the old state completely untouched.
 *
 * Phase 2 (publishPendingKeyEpoch) tells the cloud account about the new epoch
 * and recovery envelope. Until that succeeds, sync stays paused in a clear
 * 'epoch pending' state; other devices remain on the old epoch and cannot
 * decrypt anything uploaded under the new epoch.
 */
export async function rotateMasterKeyLocal({
  currentPasscode,
  currentRecoveryKey = null,
  generateNewRecoveryKey = false,
  newPasscode = null,
}) {
  if (!currentPasscode) {
    return { ok: false, error: 'Enter your current passcode to rotate the master key.' };
  }
  const passcodeToSet = newPasscode || currentPasscode;
  const passCheck = validatePasscodeStrength(passcodeToSet);
  if (!passCheck.ok) return passCheck;

  const db = await getDatabase();
  const [wrappedByPasscode, wrappedByRecovery] = await Promise.all([
    getMetaValue(META_KEYS.WRAPPED_BY_PASSCODE),
    getMetaValue(META_KEYS.WRAPPED_BY_RECOVERY),
  ]);
  if (!wrappedByPasscode || !wrappedByRecovery) {
    return { ok: false, error: 'Diary security is not initialized on this device.' };
  }

  let oldMaster;
  try {
    oldMaster = await unwrapMasterKey(wrappedByPasscode, currentPasscode, true);
  } catch {
    return { ok: false, error: 'Current passcode is incorrect.' };
  }

  const oldMasterBytes = await exportMasterKeyBytes(oldMaster);
  let nextRecoveryKey;
  try {
    if (generateNewRecoveryKey) {
      nextRecoveryKey = generateRecoveryKey();
    } else {
      const normalized = normalizeRecoveryKey(currentRecoveryKey || '');
      if (!normalized) {
        return {
          ok: false,
          error: 'Enter your current recovery key, or choose to generate a new one.',
        };
      }
      const matches = await verifyRecoveryKeyMatchesMaster(
        wrappedByRecovery,
        normalized,
        oldMasterBytes
      );
      if (!matches) {
        return { ok: false, error: 'Current recovery key is incorrect.' };
      }
      nextRecoveryKey = normalized;
    }

    const originals = await db.getAll(STORES.ENTRIES);
    const reencrypted = [];
    for (const record of originals) {
      if (record.formatVersion !== 2) {
        return {
          ok: false,
          needsMigration: true,
          error:
            'This diary still contains v1 pages. Upgrade to v2 in Security before rotating the master key.',
        };
      }
      // Verify every existing record under the old key before changing anything.
      let payload;
      try {
        payload = await openRecord(record, oldMaster);
      } catch {
        return {
          ok: false,
          error: 'A page could not be verified with the current key. Rotation was cancelled.',
        };
      }
      if (record.isDeleted) payload = {};
      reencrypted.push({ record, payload });
    }

    const newMaster = await generateMasterKey(true);
    const [nextWrappedByPasscode, nextWrappedByRecovery] = await Promise.all([
      wrapMasterKey(newMaster, passcodeToSet),
      wrapMasterKey(newMaster, nextRecoveryKey),
    ]);

    const nextRecords = [];
    for (const { record, payload } of reencrypted) {
      const header = {
        id: record.id,
        entryDate: record.entryDate,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        syncVersion: record.syncVersion || 1,
        isDeleted: Boolean(record.isDeleted),
        formatVersion: 2,
      };
      const sealed = await encryptPayload(payload, newMaster, entryAad(header));
      const next = { ...header, isEncrypted: true, ...sealed };
      // Verify the new ciphertext before any commit.
      const reopened = await openRecord(next, newMaster);
      if (JSON.stringify(reopened) !== JSON.stringify(payload)) {
        return { ok: false, error: 'Re-encryption verification failed. Nothing was changed.' };
      }
      nextRecords.push({ originalCiphertext: record.ciphertext, next });
    }

    const previousEpoch = await getLocalKeyEpoch();
    const nextEpoch = previousEpoch + 1;
    const runtimeMasterKey = await unwrapMasterKey(
      nextWrappedByPasscode,
      passcodeToSet,
      false
    );

    const allStores = Object.values(STORES);
    const tx = db.transaction(allStores, 'readwrite');
    const entryStore = tx.objectStore(STORES.ENTRIES);
    const metaStore = tx.objectStore(STORES.META);

    // Optimistic concurrency check: abort if any record changed mid-rotation.
    const current = await entryStore.getAll();
    const unchanged =
      current.length === originals.length &&
      reencrypted.every(({ record }) =>
        current.some(
          (row) => row.id === record.id && row.ciphertext === record.ciphertext
        )
      );
    if (!unchanged) {
      tx.abort();
      await tx.done.catch(() => {});
      return {
        ok: false,
        error: 'The diary changed while rotating. Close edits and try again. Nothing was changed.',
      };
    }

    for (const { next } of nextRecords) {
      await entryStore.put(next);
    }
    const nowIso = new Date().toISOString();
    await metaStore.put({
      key: META_KEYS.WRAPPED_BY_PASSCODE,
      value: nextWrappedByPasscode,
      updatedAt: nowIso,
    });
    await metaStore.put({
      key: META_KEYS.WRAPPED_BY_RECOVERY,
      value: nextWrappedByRecovery,
      updatedAt: nowIso,
    });
    await metaStore.put({
      key: META_KEYS.LOCAL_KEY_EPOCH,
      value: nextEpoch,
      updatedAt: nowIso,
    });
    await metaStore.put({
      key: META_KEYS.PENDING_EPOCH_PUBLISH,
      value: {
        keyEpoch: nextEpoch,
        previousKeyEpoch: previousEpoch,
        recoveryEnvelope: nextWrappedByRecovery,
        createdAt: nowIso,
      },
      updatedAt: nowIso,
    });
    await metaStore.put({
      key: META_KEYS.AUTH_FAILURE_STATE,
      value: { count: 0, lockedUntil: 0 },
      updatedAt: nowIso,
    });
    await metaStore.put({
      key: 'syncPullCursor',
      value: 0,
      updatedAt: nowIso,
    });

    // New epoch = fresh append-only graph and fresh outbox for all records.
    for (const store of [
      STORES.OUTBOX,
      STORES.REVISIONS,
      STORES.INCOMING,
      STORES.CONFLICTS,
      STORES.RECORD_STATE,
    ]) {
      await tx.objectStore(store).clear();
    }
    await tx.done;

    return {
      ok: true,
      masterKey: runtimeMasterKey,
      recoveryKey: nextRecoveryKey,
      generatedNewRecoveryKey: Boolean(generateNewRecoveryKey),
      keyEpoch: nextEpoch,
      entryCount: nextRecords.length,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'Master key rotation failed. Nothing was changed.',
    };
  } finally {
    oldMasterBytes.fill(0);
  }
}

/**
 * Phase 2: publishes the pending epoch to the cloud. Idempotent and safe to
 * retry after network failures. Requires an active registered device.
 */
export async function publishPendingKeyEpoch({ backend, userId, deviceId }) {
  const pending = await getPendingEpochPublish();
  if (!pending) return { ok: true, nothingPending: true };

  try {
    const account = await backend.getAccountKey();
    let serverEpoch = account?.keyEpoch ?? null;

    if (serverEpoch === null) {
      // Account was never published before an offline rotation. Create at 0
      // and advance until the server epoch matches the rotated local epoch.
      await backend.registerDevice(
        await buildRegisterPayloadForPublish(backend, deviceId)
      );
      let envelopeForCreate = pending.recoveryEnvelope;
      await backend.publishRecoveryEnvelope(
        { deviceId, keyEpoch: 0, recoveryEnvelope: envelopeForCreate },
        { allowCreate: true }
      );
      serverEpoch = 0;
    }

    while (serverEpoch < pending.keyEpoch) {
      const res = await backend.rotateAccountKey({
        deviceId,
        expectedKeyEpoch: serverEpoch,
        recoveryEnvelope: pending.recoveryEnvelope,
      });
      serverEpoch = Number(res?.keyEpoch ?? serverEpoch + 1);
    }

    if (serverEpoch !== pending.keyEpoch) {
      return {
        ok: false,
        error: 'The cloud account key epoch is ahead of this device. Re-enroll to synchronize.',
      };
    }

    await deleteMetaValue(META_KEYS.PENDING_EPOCH_PUBLISH);
    const binding = await getCloudBinding();
    if (binding && binding.userId === userId) {
      await setCloudBinding({
        ...binding,
        keyEpoch: pending.keyEpoch,
        updatedAt: new Date().toISOString(),
      });
    }
    return { ok: true, keyEpoch: pending.keyEpoch };
  } catch (err) {
    return {
      ok: false,
      pending: true,
      error: err?.message || 'Unable to publish the new key epoch yet. It will retry.',
    };
  }
}

// Minimal device payload helper used only when publishing an offline-rotated
// account for the very first time.
async function buildRegisterPayloadForPublish(_backend, deviceId) {
  const identity = await getMetaValue(META_KEYS.DEVICE_IDENTITY);
  if (!identity || identity.id !== deviceId) {
    throw new Error('Device identity is missing.');
  }
  return {
    id: identity.id,
    name: identity.name,
    platform: identity.platform,
    publicKeyJwk: identity.publicKeyJwk,
  };
}
