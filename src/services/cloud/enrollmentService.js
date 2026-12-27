import { getDatabase, STORES, setMetaValue, getMetaValue, deleteMetaValue } from '../database';
import {
  META_KEYS,
  installEnrolledMasterKey,
  isSecurityInitialized,
  unlockMasterKeyForDevicePairing,
  validatePasscodeStrength,
} from '../authService';
import { normalizeRecoveryKey, unwrapMasterKey } from '../encryption';
import {
  createPairingRequestData,
  decodePairingCode,
  verifyPairingPayload,
  wrapMasterKeyForDevice,
  unwrapMasterKeyFromDeviceEnvelope,
} from '../keyTransfer';
import {
  getCloudBinding,
  getLocalKeyEpoch,
  setCloudBinding,
  getPendingEpochPublish,
  publishPendingKeyEpoch,
} from '../keyRotation';

function newUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function assertFreshLocalDiary() {
  const initialized = await isSecurityInitialized();
  const db = await getDatabase();
  const anyEntries = (await db.count(STORES.ENTRIES)) > 0;
  if (initialized || anyEntries) {
    return {
      ok: false,
      code: 'local-diary-exists',
      error:
        'This browser already holds a diary. Pairing and cloud recovery are only allowed on a fresh profile so existing pages are never overwritten. Erase this diary first if it is safe to do so.',
    };
  }
  return { ok: true };
}

/**
 * First device for a Google account: binds the existing local v2 diary to the
 * cloud account and publishes its recovery-wrapped master key envelope. Refuses
 * to bind if the Google account already has an encrypted diary belonging to a
 * different key (preventing accidental cross-key merging), or if the local
 * diary belongs to a different Google account.
 */
export async function initializeCloudAccount({
  backend,
  userId,
  email,
  deviceId,
  deviceInfo,
  allowCreate = false,
}) {
  const binding = await getCloudBinding();
  if (binding && binding.userId !== userId) {
    return {
      ok: false,
      code: 'binding-mismatch',
      error:
        'This diary is already bound to a different Google account. Sign in with that account, or erase this browser diary before binding another.',
    };
  }

  const db = await getDatabase();
  const allEntries = await db.getAll(STORES.ENTRIES);
  if (allEntries.some((r) => r.formatVersion !== 2)) {
    return {
      ok: false,
      code: 'needs-migration',
      needsMigration: true,
      error:
        'Your local diary contains v1 pages. Upgrade to the authenticated v2 format in Security → Cloud & Keys before enabling sync.',
    };
  }

  try {
    const account = await backend.getAccountKey();
    if (account && !binding) {
      return {
        ok: false,
        code: 'account-exists',
        error:
          'This Google account already has an encrypted diary. To add this browser, use “Pair a trusted device” or “Recover with recovery key” on a fresh profile. This device’s local diary was not uploaded.',
      };
    }

    await backend.registerDevice(deviceInfo);

    if (!account) {
      if (!allowCreate && binding) {
        // Bound binding without server account: initialize on retry.
      }
      const recoveryEnvelope = await getMetaValue(META_KEYS.WRAPPED_BY_RECOVERY);
      if (!recoveryEnvelope) {
        return {
          ok: false,
          error: 'Local recovery envelope is missing. Cannot initialize cloud backup.',
        };
      }
      await backend.publishRecoveryEnvelope(
        { deviceId, keyEpoch: 0, recoveryEnvelope },
        { allowCreate: true }
      );

      // If the local device was rotated offline before ever binding, advance
      // the fresh cloud account to the same local epoch.
      const localEpoch = await getLocalKeyEpoch();
      if (localEpoch > 0) {
        const pending = await getPendingEpochPublish();
        if (pending && pending.keyEpoch === localEpoch) {
          const published = await publishPendingKeyEpoch({
            backend,
            userId,
            deviceId,
          });
          if (!published.ok) return published;
        }
      }
    } else {
      // Existing binding: ensure local epoch and account epoch are congruent.
      const localEpoch = await getLocalKeyEpoch();
      if (account.keyEpoch !== localEpoch) {
        return {
          ok: false,
          code: account.keyEpoch > localEpoch ? 'rekey-required' : 'epoch-pending',
          error:
            account.keyEpoch > localEpoch
              ? 'The cloud diary was rotated to a newer key on another device. This device must re-enroll.'
              : 'A local key rotation still needs to be published to the cloud.',
        };
      }
    }

    const updated = {
      userId,
      email: email || binding?.email || '',
      keyEpoch: await getLocalKeyEpoch(),
      boundAt: binding?.boundAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await setCloudBinding(updated);
    return { ok: true, binding: updated };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to initialize cloud backup.' };
  }
}

/**
 * New device, step 1: creates a short-lived single-use pairing request and
 * returns a QR payload/string. The ephemeral private key stays in memory on
 * the calling device (the hook keeps it for this pairing session only).
 */
export async function beginDevicePairing({ backend, deviceInfo }) {
  const fresh = await assertFreshLocalDiary();
  if (!fresh.ok) return fresh;

  try {
    const account = await backend.getAccountKey();
    if (!account) {
      return {
        ok: false,
        error:
          'This Google account has no encrypted diary yet. Enable cloud backup on your first device before pairing another.',
      };
    }
    const data = await createPairingRequestData({
      deviceId: deviceInfo.id,
      deviceName: deviceInfo.name,
      platform: deviceInfo.platform,
      devicePublicKeyJwk: deviceInfo.publicKeyJwk,
    });
    const serverRequest = await backend.createPairingRequest({
      requestId: data.requestId,
      deviceId: deviceInfo.id,
      deviceName: deviceInfo.name,
      platform: deviceInfo.platform,
      devicePublicKeyJwk: deviceInfo.publicKeyJwk,
      ephemeralPublicKeyJwk: data.payload.ephemeralPublicKeyJwk,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
    });
    return {
      ok: true,
      requestId: serverRequest.id,
      expiresAt: serverRequest.expiresAt,
      code: data.code,
      payload: data.payload,
      // Kept only in memory by the UI hook; never persisted or transmitted.
      ephemeralPrivateKeyJwk: data.ephemeralPrivateKeyJwk,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to create a pairing code.' };
  }
}

/**
 * Trusted device: scans/pastes a pairing code, verifies it against the
 * server-side request (single-use, expiry, token hash, key binding), requires
 * the local passcode (respecting lockout), unwraps the master key, wraps it to
 * the new device's ephemeral ECDH key with HKDF + AES-GCM + AAD, and submits
 * the envelope. The Google session alone never unlocks the diary.
 */
export async function approvePairingFromCode({
  backend,
  trustedDeviceId,
  userId,
  code,
  passcode,
}) {
  if (!passcode) {
    return { ok: false, error: 'Enter this device’s passcode to approve the new device.' };
  }
  const payload = decodePairingCode(code);
  if (!payload) {
    return { ok: false, error: 'This pairing code is not readable. Scan the QR again.' };
  }
  if (payload.expiresAt <= Date.now()) {
    return { ok: false, error: 'This pairing code has expired. Generate a new one.' };
  }

  try {
    const binding = await getCloudBinding();
    if (binding && binding.userId !== userId) {
      return {
        ok: false,
        code: 'binding-mismatch',
        error:
          'This diary is bound to a different Google account. Sign in with that account to approve new devices.',
      };
    }

    const serverRequest = await backend.getPairingRequest(payload.requestId);
    if (!serverRequest) {
      return { ok: false, error: 'Pairing request not found for this Google account.' };
    }
    const verification = await verifyPairingPayload(payload, serverRequest);
    if (!verification.ok) return verification;

    const localEpoch = await getLocalKeyEpoch();
    if (localEpoch !== serverRequest.keyEpoch) {
      return {
        ok: false,
        error:
          'Your diary key epoch is out of date. Sync or publish your key rotation first, then generate a new pairing code on the new device.',
      };
    }

    const unlocked = await unlockMasterKeyForDevicePairing(passcode);
    if (!unlocked.ok) return unlocked;

    const wrapped = await wrapMasterKeyForDevice({
      extractableMasterKey: unlocked.extractableMasterKey,
      userId,
      requestId: serverRequest.id,
      senderDeviceId: trustedDeviceId,
      targetDeviceId: serverRequest.deviceId,
      keyEpoch: serverRequest.keyEpoch,
      targetEphemeralPublicKeyJwk: payload.ephemeralPublicKeyJwk,
    });

    const envelope = await backend.approvePairingRequest({
      requestId: serverRequest.id,
      trustedDeviceId,
      envelope: {
        id: newUuid(),
        ...wrapped,
      },
    });
    return {
      ok: true,
      requestId: serverRequest.id,
      deviceName: serverRequest.deviceName,
      envelopeId: envelope.id,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to approve pairing.' };
  }
}

/**
 * New device, step 2: polls for the approved key envelope, unwraps the master
 * key with the in-memory ephemeral private key, installs a device-local
 * passcode wrap, confirms single-use enrollment, and binds the account.
 */
export async function completeDevicePairing({
  backend,
  requestId,
  ephemeralPrivateKeyJwk,
  userId,
  email,
  deviceInfo,
  newPasscode,
}) {
  const passCheck = validatePasscodeStrength(newPasscode);
  if (!passCheck.ok) return passCheck;
  if (!ephemeralPrivateKeyJwk) {
    return { ok: false, error: 'The pairing session key is missing. Generate a new QR code.' };
  }

  const fresh = await assertFreshLocalDiary();
  if (!fresh.ok) return fresh;

  try {
    const envelopes = await backend.listPendingKeyEnvelopes(deviceInfo.id);
    const envelope = envelopes.find((env) => env.requestId === requestId) || envelopes[0];
    if (!envelope) {
      return {
        ok: false,
        pending: true,
        error: 'Waiting for your trusted device to approve this pairing code…',
      };
    }
    if (envelope.requestId !== requestId) {
      return {
        ok: false,
        error: 'This key envelope belongs to a different pairing request. Generate a new code.',
      };
    }

    const account = await backend.getAccountKey();
    if (!account) {
      return { ok: false, error: 'The cloud diary account no longer exists.' };
    }
    if (account.keyEpoch !== envelope.keyEpoch) {
      return {
        ok: false,
        error: 'The diary key was rotated while pairing. Generate a new pairing code.',
      };
    }

    const masterKey = await unwrapMasterKeyFromDeviceEnvelope({
      envelope,
      userId,
      requestId: envelope.requestId,
      senderDeviceId: envelope.sourceDeviceId,
      targetDeviceId: deviceInfo.id,
      targetEphemeralPrivateKeyJwk: ephemeralPrivateKeyJwk,
      expectedKeyEpoch: account.keyEpoch,
    });

    const installed = await installEnrolledMasterKey(masterKey, newPasscode, {
      recoveryEnvelope: account.recoveryEnvelope,
      keyEpoch: account.keyEpoch,
    });
    if (!installed.ok) return installed;

    try {
      await backend.confirmDeviceEnrollment({
        deviceId: deviceInfo.id,
        envelopeId: envelope.id,
      });
    } catch (confirmError) {
      // The key is installed locally, but the server has not activated this
      // device. Remember the exact envelope so the hook can retry confirmation
      // once connectivity returns; the envelope stays single-use server-side.
      await setMetaValue(META_KEYS.PENDING_ENROLLMENT_CONFIRM, {
        envelopeId: envelope.id,
        deviceId: deviceInfo.id,
        userId,
        email: email || '',
        keyEpoch: account.keyEpoch,
        requestedAt: new Date().toISOString(),
      });
      return {
        ok: false,
        code: 'confirm-pending',
        error:
          confirmError?.message ||
          'Enrollment was approved, but activation could not be confirmed. Reconnect and retry.',
      };
    }

    const binding = {
      userId,
      email: email || '',
      keyEpoch: account.keyEpoch,
      boundAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await setCloudBinding(binding);
    return { ok: true, masterKey: installed.masterKey, binding };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to complete pairing enrollment.' };
  }
}

/**
 * Retries a pending enrollment confirmation after a transient failure. Returns
 * { ok:true, nothingPending:true } when there is nothing to confirm.
 */
export async function retryPendingEnrollmentConfirm({ backend, deviceInfo }) {
  const pending = await getMetaValue(META_KEYS.PENDING_ENROLLMENT_CONFIRM);
  if (!pending) return { ok: true, nothingPending: true };
  if (pending.deviceId !== deviceInfo.id) {
    await deleteMetaValue(META_KEYS.PENDING_ENROLLMENT_CONFIRM);
    return { ok: true, nothingPending: true };
  }
  try {
    await backend.confirmDeviceEnrollment({
      deviceId: pending.deviceId,
      envelopeId: pending.envelopeId,
    });
    await setCloudBinding({
      userId: pending.userId,
      email: pending.email || '',
      keyEpoch: pending.keyEpoch,
      boundAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await deleteMetaValue(META_KEYS.PENDING_ENROLLMENT_CONFIRM);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Enrollment confirmation is still pending.' };
  }
}

/**
 * Fresh device recovery: downloads the account's recovery-wrapped master key
 * envelope, unwraps it locally with the recovery key, registers this device,
 * and installs a device-local passcode wrap. Google login alone is insufficient
 * because the unwrap fails without the recovery key.
 */
export async function enrollFromRecoveryKey({
  backend,
  userId,
  email,
  deviceInfo,
  recoveryKeyInput,
  newPasscode,
}) {
  const passCheck = validatePasscodeStrength(newPasscode);
  if (!passCheck.ok) return passCheck;
  const normalizedKey = normalizeRecoveryKey(recoveryKeyInput || '');
  if (!normalizedKey) {
    return { ok: false, error: 'Enter a valid 32-character recovery key.' };
  }

  const fresh = await assertFreshLocalDiary();
  if (!fresh.ok) return fresh;

  try {
    const account = await backend.getAccountKey();
    if (!account) {
      return { ok: false, error: 'This Google account has no encrypted diary to recover.' };
    }
    const recoveryEnvelope = account.recoveryEnvelope;
    if (!recoveryEnvelope?.wrappedKey || !recoveryEnvelope?.iv || !recoveryEnvelope?.salt) {
      return { ok: false, error: 'Cloud recovery envelope is missing or invalid.' };
    }

    let masterKey;
    try {
      masterKey = await unwrapMasterKey(recoveryEnvelope, normalizedKey, true);
    } catch {
      return { ok: false, error: 'The recovery key could not unseal this cloud diary.' };
    }

    await backend.registerDevice(deviceInfo);

    const installed = await installEnrolledMasterKey(masterKey, newPasscode, {
      recoveryEnvelope,
      keyEpoch: account.keyEpoch,
    });
    if (!installed.ok) return installed;

    // Keep a locally wrapped copy under a fresh local recovery wrap? The cloud
    // envelope is already wrapped under the SAME recovery key, so storing it
    // locally keeps offline recovery working on this device.
    const binding = {
      userId,
      email: email || '',
      keyEpoch: account.keyEpoch,
      boundAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      enrolledVia: 'recovery-key',
    };
    await setCloudBinding(binding);
    return { ok: true, masterKey: installed.masterKey, binding };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to recover the cloud diary.' };
  }
}

export { newUuid };
