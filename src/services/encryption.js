/**
 * Web Crypto API key hierarchy & encryption utilities for The Quiet Pages.
 *
 * Architecture:
 * - Fail-closed: if window.crypto.subtle is unavailable, all operations throw and refuse plaintext fallback.
 * - Key hierarchy:
 *   1. A random 256-bit AES-GCM Master Key encrypts all diary entries.
 *   2. The user's passcode derives a PBKDF2-SHA256 wrapping key (210,000 iterations, versioned)
 *      which wraps (encrypts) the Master Key via AES-GCM.
 *   3. A separate 160-bit random Recovery Key (formatted in Crockford Base32) independently
 *      wraps the same Master Key via PBKDF2-SHA256 + AES-GCM.
 * - Fresh 96-bit random IVs are generated for every encryption and key-wrapping operation.
 * - Raw passcodes and recovery keys are never stored.
 */

export const KDF_VERSION = 1;
export const PBKDF2_ITERATIONS = 210000;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function randomBytes(length) {
  assertWebCryptoAvailable();
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export function isWebCryptoAvailable() {
  return Boolean(
    typeof globalThis !== 'undefined' &&
      globalThis.crypto &&
      globalThis.crypto.subtle &&
      typeof globalThis.crypto.getRandomValues === 'function'
  );
}

export function assertWebCryptoAvailable() {
  if (!isWebCryptoAvailable()) {
    throw new Error(
      'Secure cryptography (Web Crypto API) is unavailable in this browser context. Please use HTTPS or localhost.'
    );
  }
}

export function generateSalt() {
  assertWebCryptoAvailable();
  const salt = new Uint8Array(16);
  globalThis.crypto.getRandomValues(salt);
  return bytesToBase64(salt);
}

/**
 * Generates a 160-bit cryptographically random recovery key formatted as
 * 8 groups of 4 Crockford Base32 characters (32 characters total).
 */
export function generateRecoveryKey() {
  assertWebCryptoAvailable();
  const bytes = new Uint8Array(20);
  globalThis.crypto.getRandomValues(bytes);

  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output.match(/.{1,4}/g).join('-');
}

export function normalizeRecoveryKey(input) {
  if (typeof input !== 'string') return '';
  const cleaned = input
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (cleaned.length !== 32) return '';
  return cleaned.match(/.{1,4}/g).join('-');
}

export async function generateMasterKey(extractable = true) {
  assertWebCryptoAvailable();
  return globalThis.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

export async function importMasterKeyBytes(rawBytes, extractable = false) {
  assertWebCryptoAvailable();
  if (!(rawBytes instanceof Uint8Array) || rawBytes.length !== 32) {
    throw new Error('Invalid master key length.');
  }
  return globalThis.crypto.subtle.importKey(
    'raw',
    rawBytes,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

export async function exportMasterKeyBytes(masterKey) {
  assertWebCryptoAvailable();
  if (!masterKey) throw new Error('Missing master key.');
  const raw = await globalThis.crypto.subtle.exportKey('raw', masterKey);
  return new Uint8Array(raw);
}

export async function sha256Base64(input) {
  assertWebCryptoAvailable();
  const data =
    typeof input === 'string' ? textEncoder.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return bytesToBase64(new Uint8Array(digest));
}

/**
 * Domain-separated AAD for outer sync envelopes. Binds the encrypted local
 * record to its account, device, record identity, parent revision, and key epoch.
 */
export function syncEnvelopeAad(r) {
  return textEncoder.encode(
    JSON.stringify([
      'qp-sync-envelope',
      1,
      r.userId,
      r.deviceId,
      r.recordId,
      r.revisionId,
      r.parentRevisionId ?? null,
      r.keyEpoch,
    ])
  );
}

/**
 * Domain-separated AAD for device-to-device master-key transfer envelopes.
 */
export function keyEnvelopeAad(r) {
  return textEncoder.encode(
    JSON.stringify([
      'qp-device-key-envelope',
      1,
      r.userId,
      r.requestId,
      r.targetDeviceId,
      r.senderDeviceId,
      r.keyEpoch,
    ])
  );
}

async function deriveWrappingKey(secret, saltBase64, iterations = PBKDF2_ITERATIONS) {
  assertWebCryptoAvailable();
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: base64ToBytes(saltBase64),
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey']
  );
}

/**
 * Wraps (encrypts) the Master Key using a PBKDF2-derived wrapping key.
 */
export async function wrapMasterKey(
  masterKey,
  secret,
  iterations = PBKDF2_ITERATIONS
) {
  assertWebCryptoAvailable();
  const salt = generateSalt();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);

  const wrappingKey = await deriveWrappingKey(secret, salt, iterations);
  const wrappedBuffer = await globalThis.crypto.subtle.wrapKey(
    'raw',
    masterKey,
    wrappingKey,
    { name: 'AES-GCM', iv }
  );

  return {
    wrappedKey: bytesToBase64(new Uint8Array(wrappedBuffer)),
    iv: bytesToBase64(iv),
    salt,
    iterations,
    kdfVersion: KDF_VERSION,
  };
}

/**
 * Unwraps (decrypts) the Master Key using the user's passcode or recovery key.
 * Throws if the secret is incorrect or the wrapped key was tampered with.
 */
export async function unwrapMasterKey(wrappedRecord, secret, extractable = false) {
  assertWebCryptoAvailable();
  if (
    !wrappedRecord ||
    !wrappedRecord.wrappedKey ||
    !wrappedRecord.iv ||
    !wrappedRecord.salt
  ) {
    throw new Error('Missing cryptographic key metadata.');
  }

  const iterations = wrappedRecord.iterations || PBKDF2_ITERATIONS;
  const wrappingKey = await deriveWrappingKey(
    secret,
    wrappedRecord.salt,
    iterations
  );

  return globalThis.crypto.subtle.unwrapKey(
    'raw',
    base64ToBytes(wrappedRecord.wrappedKey),
    wrappingKey,
    { name: 'AES-GCM', iv: base64ToBytes(wrappedRecord.iv) },
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts a JSON-serializable payload with the Master Key and a fresh 96-bit IV.
 */
export async function encryptPayload(payloadObj, masterKey, aad) {
  assertWebCryptoAvailable();
  if (!masterKey) {
    throw new Error('Cannot encrypt without an active master key.');
  }

  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const encoded = textEncoder.encode(JSON.stringify(payloadObj));

  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    gcm(iv, aad),
    masterKey,
    encoded
  );

  return {
    ciphertext: bytesToBase64(new Uint8Array(encryptedBuffer)),
    iv: bytesToBase64(iv),
  };
}

/**
 * Decrypts and authenticates an AES-GCM payload using the Master Key.
 */
export async function decryptPayload(ciphertextBase64, ivBase64, masterKey, aad) {
  assertWebCryptoAvailable();
  if (!masterKey) {
    throw new Error('Cannot decrypt without an active master key.');
  }
  if (!ciphertextBase64 || !ivBase64) {
    throw new Error('Corrupted encrypted record.');
  }

  const ciphertext = base64ToBytes(ciphertextBase64);
  const iv = base64ToBytes(ivBase64);

  const decryptedBuffer = await globalThis.crypto.subtle.decrypt(
    gcm(iv, aad),
    masterKey,
    ciphertext
  );

  return JSON.parse(textDecoder.decode(decryptedBuffer));
}

// Authenticated data for v2 records: changing any of these fields breaks decryption.
export function entryAad(r) {
  return textEncoder.encode(
    JSON.stringify([
      'qp-entry',
      2,
      r.id,
      r.entryDate,
      r.createdAt,
      r.updatedAt,
      r.syncVersion,
      Boolean(r.isDeleted),
    ])
  );
}

const gcm = (iv, aad) =>
  aad ? { name: 'AES-GCM', iv, additionalData: aad } : { name: 'AES-GCM', iv };

export const openRecord = (record, key) =>
  decryptPayload(
    record.ciphertext,
    record.iv,
    key,
    record.formatVersion === 2 ? entryAad(record) : undefined
  );
