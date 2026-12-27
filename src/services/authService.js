import {
  getMetaValue,
  setMetaValue,
  eraseAllDatabaseData,
} from './database';
import {
  assertWebCryptoAvailable,
  generateMasterKey,
  generateRecoveryKey,
  normalizeRecoveryKey,
  wrapMasterKey,
  unwrapMasterKey,
} from './encryption';

export const META_KEYS = {
  WRAPPED_BY_PASSCODE: 'wrappedMasterByPasscode',
  WRAPPED_BY_RECOVERY: 'wrappedMasterByRecovery',
  AUTH_FAILURE_STATE: 'authFailureState',
  DEVICE_IDENTITY: 'deviceIdentity',
  CLOUD_BINDING: 'cloudBinding',
  LOCAL_KEY_EPOCH: 'localKeyEpoch',
  PENDING_EPOCH_PUBLISH: 'pendingEpochPublish',
  PENDING_ENROLLMENT_CONFIRM: 'pendingEnrollmentConfirm',
};

const MIN_PASSCODE_LENGTH = 6;

export function getProgressiveDelayMs(failureCount) {
  if (failureCount <= 3) return 0;
  if (failureCount === 4) return 15_000;
  if (failureCount === 5) return 30_000;
  if (failureCount === 6) return 60_000;
  return 120_000;
}

export async function isSecurityInitialized() {
  const wrapped = await getMetaValue(META_KEYS.WRAPPED_BY_PASSCODE);
  return Boolean(wrapped && wrapped.wrappedKey && wrapped.iv && wrapped.salt);
}

export async function getAuthLockoutState() {
  const state = await getMetaValue(META_KEYS.AUTH_FAILURE_STATE);
  if (!state) return { count: 0, lockedUntil: 0 };
  return {
    count: Number(state.count) || 0,
    lockedUntil: Number(state.lockedUntil) || 0,
  };
}

async function recordFailedAttempt() {
  const current = await getAuthLockoutState();
  const nextCount = current.count + 1;
  const delayMs = getProgressiveDelayMs(nextCount);
  const lockedUntil = delayMs > 0 ? Date.now() + delayMs : 0;
  const nextState = { count: nextCount, lockedUntil };
  await setMetaValue(META_KEYS.AUTH_FAILURE_STATE, nextState);
  return nextState;
}

async function resetFailedAttempts() {
  await setMetaValue(META_KEYS.AUTH_FAILURE_STATE, { count: 0, lockedUntil: 0 });
}

export function validatePasscodeStrength(passcode) {
  if (typeof passcode !== 'string' || passcode.length < MIN_PASSCODE_LENGTH) {
    return {
      ok: false,
      error: `Please choose a passcode or passphrase of at least ${MIN_PASSCODE_LENGTH} characters.`,
    };
  }
  return { ok: true };
}

/**
 * Initial setup:
 * 1. Generates random 256-bit AES-GCM Master Key.
 * 2. Generates high-entropy Recovery Key.
 * 3. Wraps Master Key independently with passcode and recovery key.
 * 4. Returns non-extractable runtime Master Key + one-time display Recovery Key.
 */
export async function initializeDiarySecurity(passcode) {
  assertWebCryptoAvailable();

  const check = validatePasscodeStrength(passcode);
  if (!check.ok) return check;

  const existing = await isSecurityInitialized();
  if (existing) {
    return { ok: false, error: 'Diary security is already initialized.' };
  }

  const extractableMaster = await generateMasterKey(true);
  const recoveryKey = generateRecoveryKey();

  const [wrappedByPasscode, wrappedByRecovery] = await Promise.all([
    wrapMasterKey(extractableMaster, passcode),
    wrapMasterKey(extractableMaster, recoveryKey),
  ]);

  await Promise.all([
    setMetaValue(META_KEYS.WRAPPED_BY_PASSCODE, wrappedByPasscode),
    setMetaValue(META_KEYS.WRAPPED_BY_RECOVERY, wrappedByRecovery),
    resetFailedAttempts(),
  ]);

  const runtimeMasterKey = await unwrapMasterKey(wrappedByPasscode, passcode, false);

  return {
    ok: true,
    masterKey: runtimeMasterKey,
    recoveryKey,
  };
}

/**
 * Verifies passcode by unwrapping the Master Key with AES-GCM authentication.
 * Enforces progressive delay on repeated failures.
 */
export async function authenticateWithPasscode(passcode) {
  assertWebCryptoAvailable();

  if (!passcode) {
    return { ok: false, error: 'Please enter your passcode.' };
  }

  const lockout = await getAuthLockoutState();
  const now = Date.now();
  if (lockout.lockedUntil > now) {
    return {
      ok: false,
      lockedUntil: lockout.lockedUntil,
      error: 'Too many failed attempts. Please wait before trying again.',
    };
  }

  const wrappedByPasscode = await getMetaValue(META_KEYS.WRAPPED_BY_PASSCODE);
  if (!wrappedByPasscode) {
    return { ok: false, error: 'Diary security is not initialized.' };
  }

  try {
    const masterKey = await unwrapMasterKey(wrappedByPasscode, passcode, false);
    await resetFailedAttempts();
    return { ok: true, masterKey };
  } catch {
    const nextLockout = await recordFailedAttempt();
    return {
      ok: false,
      lockedUntil: nextLockout.lockedUntil,
      error:
        nextLockout.lockedUntil > Date.now()
          ? 'The clasp did not yield. Too many attempts—please wait before trying again.'
          : 'The clasp did not yield. Please check your passcode.',
    };
  }
}

/**
 * Recovers the Master Key using the user's Recovery Key and rewraps it
 * with a new passcode, preserving all existing encrypted diary entries.
 */
export async function recoverWithRecoveryKey(rawRecoveryKey, newPasscode) {
  assertWebCryptoAvailable();

  const lockout = await getAuthLockoutState();
  if (lockout.lockedUntil > Date.now()) {
    return {
      ok: false,
      lockedUntil: lockout.lockedUntil,
      error: 'Too many failed attempts. Please wait before trying again.',
    };
  }

  const normalized = normalizeRecoveryKey(rawRecoveryKey);
  if (!normalized) {
    return { ok: false, error: 'Please enter a valid 32-character recovery key.' };
  }

  const check = validatePasscodeStrength(newPasscode);
  if (!check.ok) return check;

  const wrappedByRecovery = await getMetaValue(META_KEYS.WRAPPED_BY_RECOVERY);
  if (!wrappedByRecovery) {
    return { ok: false, error: 'Recovery metadata is unavailable.' };
  }

  let extractableMaster;
  try {
    extractableMaster = await unwrapMasterKey(wrappedByRecovery, normalized, true);
  } catch {
    const nextLockout = await recordFailedAttempt();
    return {
      ok: false,
      lockedUntil: nextLockout.lockedUntil,
      error: 'The recovery key could not unseal this diary.',
    };
  }

  const newWrappedByPasscode = await wrapMasterKey(extractableMaster, newPasscode);
  await setMetaValue(META_KEYS.WRAPPED_BY_PASSCODE, newWrappedByPasscode);
  await resetFailedAttempts();

  const runtimeMasterKey = await unwrapMasterKey(
    newWrappedByPasscode,
    newPasscode,
    false
  );

  return { ok: true, masterKey: runtimeMasterKey };
}

/**
 * Verifies current passcode, unwraps Master Key, and rewraps it under newPasscode.
 * Existing diary entries remain untouched and readable.
 */
export async function changePasscode(currentPasscode, newPasscode) {
  assertWebCryptoAvailable();

  if (!currentPasscode) {
    return { ok: false, error: 'Please enter your current passcode.' };
  }

  const check = validatePasscodeStrength(newPasscode);
  if (!check.ok) return check;

  const wrappedByPasscode = await getMetaValue(META_KEYS.WRAPPED_BY_PASSCODE);
  if (!wrappedByPasscode) {
    return { ok: false, error: 'Diary security is not initialized.' };
  }

  let extractableMaster;
  try {
    extractableMaster = await unwrapMasterKey(
      wrappedByPasscode,
      currentPasscode,
      true
    );
  } catch {
    return { ok: false, error: 'Current passcode is incorrect.' };
  }

  const nextWrapped = await wrapMasterKey(extractableMaster, newPasscode);
  await setMetaValue(META_KEYS.WRAPPED_BY_PASSCODE, nextWrapped);

  const runtimeMasterKey = await unwrapMasterKey(nextWrapped, newPasscode, false);
  return { ok: true, masterKey: runtimeMasterKey };
}

/**
 * Generates a fresh Recovery Key and rewraps the Master Key with it.
 * Requires verifying the user's current passcode.
 */
export async function rotateRecoveryKey(currentPasscode) {
  assertWebCryptoAvailable();

  if (!currentPasscode) {
    return { ok: false, error: 'Please enter your current passcode to rotate the recovery key.' };
  }

  const wrappedByPasscode = await getMetaValue(META_KEYS.WRAPPED_BY_PASSCODE);
  if (!wrappedByPasscode) {
    return { ok: false, error: 'Diary security is not initialized.' };
  }

  let extractableMaster;
  try {
    extractableMaster = await unwrapMasterKey(
      wrappedByPasscode,
      currentPasscode,
      true
    );
  } catch {
    return { ok: false, error: 'Current passcode is incorrect.' };
  }

  const newRecoveryKey = generateRecoveryKey();
  const nextWrappedByRecovery = await wrapMasterKey(
    extractableMaster,
    newRecoveryKey
  );
  await setMetaValue(META_KEYS.WRAPPED_BY_RECOVERY, nextWrappedByRecovery);

  return { ok: true, recoveryKey: newRecoveryKey };
}

/**
 * Unwraps the master key as extractable so a trusted, unlocked device can
 * transfer it through an authenticated device-to-device channel. Requires
 * the local passcode and respects the existing progressive lockout.
 */
export async function unlockMasterKeyForDevicePairing(passcode) {
  assertWebCryptoAvailable();
  if (!passcode) {
    return { ok: false, error: 'Enter this device passcode to approve pairing.' };
  }

  const lockout = await getAuthLockoutState();
  if (lockout.lockedUntil > Date.now()) {
    return {
      ok: false,
      lockedUntil: lockout.lockedUntil,
      error: 'Too many failed attempts. Please wait before trying again.',
    };
  }

  const wrappedByPasscode = await getMetaValue(META_KEYS.WRAPPED_BY_PASSCODE);
  if (!wrappedByPasscode) {
    return { ok: false, error: 'Diary security is not initialized on this device.' };
  }

  try {
    const extractableMasterKey = await unwrapMasterKey(
      wrappedByPasscode,
      passcode,
      true
    );
    await resetFailedAttempts();
    return { ok: true, extractableMasterKey };
  } catch {
    const nextLockout = await recordFailedAttempt();
    return {
      ok: false,
      lockedUntil: nextLockout.lockedUntil,
      error:
        nextLockout.lockedUntil > Date.now()
          ? 'The clasp did not yield. Too many attempts—please wait before trying again.'
          : 'The device passcode is incorrect.',
    };
  }
}

/** Returns the locally stored recovery-wrapped master key envelope. */
export async function getLocalRecoveryEnvelope() {
  return getMetaValue(META_KEYS.WRAPPED_BY_RECOVERY);
}

/**
 * Stores a recovery envelope downloaded from the user's cloud account so the
 * device can perform offline recovery later. The envelope is already wrapped
 * under the recovery key; no plaintext key material is stored.
 */
export async function storeLocalRecoveryEnvelope(envelope) {
  await setMetaValue(META_KEYS.WRAPPED_BY_RECOVERY, envelope);
}

/**
 * Installs an enrollable master key on a newly authorized device. The device
 * chooses its own local passcode; the passcode wrap never leaves the device.
 */
export async function installEnrolledMasterKey(
  extractableMasterKey,
  newLocalPasscode,
  { recoveryEnvelope, keyEpoch = 0 } = {}
) {
  assertWebCryptoAvailable();
  const check = validatePasscodeStrength(newLocalPasscode);
  if (!check.ok) return check;
  if (!extractableMasterKey) {
    return { ok: false, error: 'No master key available for enrollment.' };
  }

  const wrappedByPasscode = await wrapMasterKey(
    extractableMasterKey,
    newLocalPasscode
  );

  const writes = [
    setMetaValue(META_KEYS.WRAPPED_BY_PASSCODE, wrappedByPasscode),
    setMetaValue('entryFormat', 2),
    setMetaValue(META_KEYS.LOCAL_KEY_EPOCH, Number(keyEpoch) || 0),
    resetFailedAttempts(),
  ];
  if (recoveryEnvelope) {
    writes.push(setMetaValue(META_KEYS.WRAPPED_BY_RECOVERY, recoveryEnvelope));
  }
  await Promise.all(writes);

  const runtimeMasterKey = await unwrapMasterKey(
    wrappedByPasscode,
    newLocalPasscode,
    false
  );
  return { ok: true, masterKey: runtimeMasterKey };
}

/**
 * Destructively erases all encrypted entries and cryptographic metadata.
 */
export async function eraseDiaryAndReset() {
  await eraseAllDatabaseData();
}
