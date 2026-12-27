import {
  encryptPayload,
  decryptPayload,
  openRecord,
  entryAad,
  syncEnvelopeAad,
} from './encryption';

export const SYNC_ENVELOPE_FORMAT = 'qp-sync-record';
export const SYNC_ENVELOPE_VERSION = 1;

export function isV2Record(record) {
  return Boolean(
    record &&
      record.formatVersion === 2 &&
      record.isEncrypted &&
      typeof record.ciphertext === 'string' &&
      typeof record.iv === 'string'
  );
}

export function recordSignature(record) {
  if (!record) return '';
  return JSON.stringify([
    record.id,
    record.formatVersion || 1,
    record.entryDate || '',
    record.createdAt || '',
    record.updatedAt || '',
    record.syncVersion || 0,
    Boolean(record.isDeleted),
    record.isEncrypted,
    record.ciphertext || '',
    record.iv || '',
  ]);
}

export function pickStoredRecordFields(record) {
  return {
    id: record.id,
    entryDate: record.entryDate,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    syncVersion: record.syncVersion || 1,
    isDeleted: Boolean(record.isDeleted),
    ...(record.formatVersion === 2 && { formatVersion: 2 }),
    isEncrypted: true,
    ciphertext: record.ciphertext,
    iv: record.iv,
  };
}

/**
 * Builds and authenticates a v2 local record from plaintext entry fields.
 * Used only during explicit conflict resolution (merge/keep) while the diary
 * is unlocked; the plaintext exists only in memory and the persisted record
 * contains ciphertext plus AAD-bound header fields.
 */
export async function buildV2RecordFromFields(fields, masterKey) {
  const header = {
    id: fields.id,
    entryDate: fields.entryDate,
    createdAt: fields.createdAt || new Date().toISOString(),
    updatedAt: fields.updatedAt || new Date().toISOString(),
    syncVersion: fields.syncVersion || 1,
    isDeleted: Boolean(fields.isDeleted),
    formatVersion: 2,
  };
  const encrypted = await encryptPayload(
    {
      title: fields.title || '',
      content: fields.content || '',
      botanicalAccent: fields.botanicalAccent || 'fern',
      isBookmarked: Boolean(fields.isBookmarked),
    },
    masterKey,
    entryAad(header)
  );
  return {
    ...header,
    isEncrypted: true,
    ...encrypted,
  };
}

export async function encryptSyncEnvelope({
  record,
  masterKey,
  userId,
  deviceId,
  recordId,
  revisionId,
  parentRevisionId,
  keyEpoch,
  resolves = [],
}) {
  const payload = {
    format: SYNC_ENVELOPE_FORMAT,
    v: SYNC_ENVELOPE_VERSION,
    record,
    resolves: Array.isArray(resolves) ? resolves : [],
  };
  const aad = syncEnvelopeAad({
    userId,
    deviceId,
    recordId,
    revisionId,
    parentRevisionId,
    keyEpoch,
  });
  return encryptPayload(payload, masterKey, aad);
}

/**
 * Decrypts and verifies an outer sync envelope AND the inner v2 record's
 * authenticated ciphertext. Returns the inner encrypted record (safe to store)
 * plus the optional resolves list, or throws if any metadata was tampered.
 */
export async function decryptSyncEnvelope({
  revision,
  masterKey,
  userId,
  deviceId,
  recordId,
  revisionId,
  parentRevisionId,
  keyEpoch,
}) {
  const aad = syncEnvelopeAad({
    userId,
    deviceId,
    recordId,
    revisionId,
    parentRevisionId,
    keyEpoch,
  });
  const decoded = await decryptPayload(
    revision.ciphertext,
    revision.iv,
    masterKey,
    aad
  );

  if (
    !decoded ||
    decoded.format !== SYNC_ENVELOPE_FORMAT ||
    decoded.v !== SYNC_ENVELOPE_VERSION ||
    !isV2Record(decoded.record)
  ) {
    throw new Error('Sync envelope payload is invalid.');
  }
  const record = pickStoredRecordFields(decoded.record);
  if (record.id !== recordId) {
    throw new Error('Sync envelope record identity mismatch.');
  }
  // Verify the inner authenticated v2 record now; rejects tampered ciphertext
  // before it can replace any local entry.
  await openRecord(record, masterKey);
  const resolves = Array.isArray(decoded.resolves)
    ? decoded.resolves.filter((id) => typeof id === 'string')
    : [];
  return { record, resolves };
}

/**
 * Safely decrypts a raw stored record for display (conflict review) or sync
 * validation. Throws on authentication failure.
 */
export async function decryptStoredRecord(record, masterKey) {
  if (!record) return null;
  const plain = await openRecord(record, masterKey);
  return {
    ...plain,
    id: record.id,
    entryDate: record.entryDate,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    syncVersion: record.syncVersion,
    isDeleted: Boolean(record.isDeleted),
  };
}

export async function decryptRevisionEnvelope({
  revision,
  masterKey,
  userId,
}) {
  return decryptSyncEnvelope({
    revision,
    masterKey,
    userId,
    deviceId: revision.deviceId,
    recordId: revision.recordId,
    revisionId: revision.id,
    parentRevisionId: revision.parentRevisionId ?? null,
    keyEpoch: revision.keyEpoch,
  });
}

export async function buildSyncEnvelopeForOutbox({
  outbox,
  masterKey,
  userId,
  deviceId,
}) {
  return encryptSyncEnvelope({
    record: outbox.record,
    masterKey,
    userId,
    deviceId,
    recordId: outbox.recordId,
    revisionId: outbox.revisionId,
    parentRevisionId: outbox.parentRevisionId ?? null,
    keyEpoch: outbox.keyEpoch,
    resolves: outbox.resolves || [],
  });
}
