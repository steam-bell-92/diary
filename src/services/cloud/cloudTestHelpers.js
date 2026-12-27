import {
  getDatabase,
  setActiveDatabaseForTests,
  resetActiveDatabaseForTests,
} from '../database';

export async function activate(dbName) {
  setActiveDatabaseForTests(dbName);
  return getDatabase();
}
import {
  initializeDiarySecurity,
  eraseDiaryAndReset,
  authenticateWithPasscode,
} from '../authService';
import {
  createBlankEntry,
  saveEntry,
  loadAllEntries,
  deleteEntryById,
  formatLocalDateISO,
} from '../diaryStorage';
import { migrateToV2 } from '../migration';
import { ensureDeviceIdentity, publicDeviceInfo } from '../deviceIdentity';
import { initializeCloudAccount } from './enrollmentService';
import { createSyncEngine } from '../syncEngine';

let counter = 0;
export function uniqueDbName(label) {
  counter += 1;
  return `qp-test-${label}-${Date.now()}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
}

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';

/**
 * Creates a first device with a v2 local diary bound to a cloud account.
 */
export async function setupFirstDevice({
  service,
  dbName,
  userId = USER_A,
  email = 'synthetic@example.test',
  passcode = 'first-passcode-123',
  entries = [],
}) {
  const db = await activate(dbName);
  await eraseDiaryAndReset();
  const init = await initializeDiarySecurity(passcode);
  if (!init.ok) throw new Error(init.error);
  const key = init.masterKey;
  for (const entry of entries) {
    const blank = createBlankEntry(entry);
    await saveEntry(blank, key);
  }
  await migrateToV2(key);
  const identity = await ensureDeviceIdentity();
  const backend = service.forUser(userId);
  const binding = await initializeCloudAccount({
    backend,
    userId,
    email,
    deviceId: identity.id,
    deviceInfo: publicDeviceInfo(identity),
  });
  if (!binding.ok) throw new Error(binding.error);
  const engine = createSyncEngine({
    db,
    backend,
    userId,
    deviceId: identity.id,
    masterKey: key,
    keyEpoch: 0,
  });
  return {
    db,
    dbName,
    identity,
    deviceId: identity.id,
    backend,
    key,
    masterKey: key,
    recoveryKey: init.recoveryKey,
    passcode,
    email,
    userId,
    engine,
  };
}

/**
 * Enrolls a fresh second device via the full QR pairing flow.
 */
export async function pairSecondDevice({
  service,
  first,
  dbName,
  passcode = 'second-passcode-123',
}) {
  const db = await activate(dbName);
  await eraseDiaryAndReset();
  const identity = await ensureDeviceIdentity();
  const backend = service.forUser(first.userId);
  const deviceInfo = publicDeviceInfo(identity);

  const { beginDevicePairing, approvePairingFromCode, completeDevicePairing } =
    await import('./enrollmentService');

  const begun = await beginDevicePairing({ backend, deviceInfo });
  if (!begun.ok) throw new Error(begun.error);

  await activate(first.dbName);
  const approved = await approvePairingFromCode({
    backend: first.backend,
    trustedDeviceId: first.deviceId,
    userId: first.userId,
    code: begun.code,
    passcode: first.passcode,
  });
  if (!approved.ok) throw new Error(approved.error);

  await activate(dbName);
  const completed = await completeDevicePairing({
    backend,
    requestId: begun.requestId,
    ephemeralPrivateKeyJwk: begun.ephemeralPrivateKeyJwk,
    userId: first.userId,
    email: first.email,
    deviceInfo,
    newPasscode: passcode,
  });
  if (!completed.ok) throw new Error(completed.error);

  const device = {
    db,
    dbName,
    identity,
    deviceId: identity.id,
    backend,
    key: completed.masterKey,
    masterKey: completed.masterKey,
    passcode,
    email: first.email,
    userId: first.userId,
    engine: null,
  };
  device.engine = createSyncEngine({
    db,
    backend,
    userId: first.userId,
    deviceId: device.deviceId,
    masterKey: device.key,
    keyEpoch: 0,
  });
  return device;
}

export async function actOn(device) {
  await activate(device.dbName);
  return device.db;
}

export async function createSyncedEntry(device, fields, date = '2026-03-01') {
  await actOn(device);
  const entry = createBlankEntry({ entryDate: date, ...fields });
  await saveEntry(entry, device.key);
  return entry;
}

export async function loadEntriesOn(device) {
  await actOn(device);
  return loadAllEntries(device.key);
}

export async function removeEntryOn(device, id) {
  await actOn(device);
  await deleteEntryById(id, device.key);
}

export async function unlockOn(device) {
  await actOn(device);
  return authenticateWithPasscode(device.passcode);
}

export async function resetActive() {
  resetActiveDatabaseForTests();
}

export { formatLocalDateISO };
