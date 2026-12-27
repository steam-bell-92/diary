import {
  assertWebCryptoAvailable,
  base64ToBytes,
  bytesToBase64,
  exportMasterKeyBytes,
  importMasterKeyBytes,
  keyEnvelopeAad,
  randomBytes,
  sha256Base64,
} from './encryption';

export const PAIRING_REQUEST_TTL_MS = 10 * 60 * 1000;
export const PAIRING_CODE_PREFIX = 'QP-PAIR-1:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export async function generateEcdhKeyPair() {
  assertWebCryptoAvailable();
  const pair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  return {
    publicKeyJwk: await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey),
    privateKeyJwk: await globalThis.crypto.subtle.exportKey('jwk', pair.privateKey),
  };
}

export function generatePairingToken() {
  return bytesToBase64(randomBytes(24)).replace(/\+/g, '-').replace(/\//g, '_');
}

export async function hashPairingToken(token) {
  return sha256Base64(token);
}

async function importPublicKey(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new Error('Invalid device public key.');
  }
  return globalThis.crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
}

async function importPrivateKey(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) {
    throw new Error('Invalid device private key.');
  }
  return globalThis.crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
}

async function deriveTransferKey({
  privateKeyJwk,
  peerPublicKeyJwk,
  saltBase64,
  info,
}) {
  assertWebCryptoAvailable();
  const privateKey = await importPrivateKey(privateKeyJwk);
  const peerPublicKey = await importPublicKey(peerPublicKeyJwk);
  const sharedBits = await globalThis.crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256
  );
  const hkdfKey = await globalThis.crypto.subtle.importKey(
    'raw',
    sharedBits,
    { name: 'HKDF' },
    false,
    ['deriveKey']
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: base64ToBytes(saltBase64),
      info: textEncoder.encode(info),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function transferInfo({ userId, requestId, senderDeviceId, targetDeviceId, keyEpoch }) {
  return [
    'the-quiet-pages/pairing-key-transfer/v1',
    userId,
    requestId,
    senderDeviceId,
    targetDeviceId,
    String(keyEpoch),
  ].join('|');
}

/**
 * Creates a short-lived pairing request for a new device. The returned payload
 * contains only public keys and a one-time token. The private keys never leave
 * the new device.
 */
export async function createPairingRequestData({
  deviceId,
  deviceName,
  platform,
  devicePublicKeyJwk,
  now = Date.now(),
}) {
  const requestId =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `pair-${now}-${bytesToBase64(randomBytes(9)).replace(/[^a-zA-Z0-9]/g, '')}`;
  const token = generatePairingToken();
  const ephemeral = await generateEcdhKeyPair();
  const expiresAt = now + PAIRING_REQUEST_TTL_MS;

  const payload = {
    v: 1,
    requestId,
    token,
    deviceId,
    deviceName: deviceName || 'New device',
    platform: platform || 'unknown',
    devicePublicKeyJwk,
    ephemeralPublicKeyJwk: ephemeral.publicKeyJwk,
    expiresAt,
  };

  return {
    requestId,
    tokenHash: await hashPairingToken(token),
    expiresAt,
    payload,
    ephemeralPrivateKeyJwk: ephemeral.privateKeyJwk,
    code: encodePairingCode(payload),
  };
}

export function encodePairingCode(payload) {
  const json = JSON.stringify(payload);
  return `${PAIRING_CODE_PREFIX}${bytesToBase64(textEncoder.encode(json))}`;
}

export function decodePairingCode(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith(PAIRING_CODE_PREFIX)) return null;
  try {
    const bytes = base64ToBytes(trimmed.slice(PAIRING_CODE_PREFIX.length));
    const parsed = JSON.parse(textDecoder.decode(bytes));
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.requestId !== 'string' ||
      typeof parsed.token !== 'string' ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.expiresAt !== 'number' ||
      !parsed.devicePublicKeyJwk ||
      !parsed.ephemeralPublicKeyJwk
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Verifies a scanned QR pairing payload against the server-side request row,
 * checking single-use state, expiry, token hash, and key binding.
 */
export async function verifyPairingPayload(payload, serverRequest, now = Date.now()) {
  if (!payload || !serverRequest) {
    return { ok: false, error: 'Pairing request is missing or unreadable.' };
  }
  if (payload.requestId !== serverRequest.id) {
    return { ok: false, error: 'Pairing request identifier does not match.' };
  }
  if (payload.deviceId !== serverRequest.deviceId) {
    return { ok: false, error: 'Pairing request device does not match.' };
  }
  if (serverRequest.status === 'approved' || serverRequest.consumedAt) {
    return { ok: false, error: 'This pairing request has already been used.' };
  }
  const expiresAt = Math.min(
    Number(payload.expiresAt) || 0,
    Number(serverRequest.expiresAt) || 0
  );
  if (!expiresAt || expiresAt <= now) {
    return { ok: false, error: 'This pairing request has expired. Generate a new code.' };
  }
  const tokenHash = await hashPairingToken(payload.token);
  if (tokenHash !== serverRequest.tokenHash) {
    return { ok: false, error: 'Pairing token is invalid.' };
  }
  if (
    JSON.stringify(payload.devicePublicKeyJwk) !==
    JSON.stringify(serverRequest.devicePublicKeyJwk)
  ) {
    return { ok: false, error: 'Pairing device key does not match the request.' };
  }
  if (
    JSON.stringify(payload.ephemeralPublicKeyJwk) !==
    JSON.stringify(serverRequest.ephemeralPublicKeyJwk)
  ) {
    return { ok: false, error: 'Pairing ephemeral key does not match the request.' };
  }
  return { ok: true };
}

/**
 * Trusted-device side: wraps the 256-bit master key to the new device's
 * ephemeral ECDH public key using HKDF-SHA-256 + AES-256-GCM with AAD.
 */
export async function wrapMasterKeyForDevice({
  extractableMasterKey,
  userId,
  requestId,
  senderDeviceId,
  targetDeviceId,
  keyEpoch,
  targetEphemeralPublicKeyJwk,
}) {
  assertWebCryptoAvailable();
  if (!extractableMasterKey) {
    throw new Error('An unlocked master key is required to approve pairing.');
  }

  const ephemeral = await generateEcdhKeyPair();
  const salt = bytesToBase64(randomBytes(16));
  const iv = randomBytes(12);
  const transferKey = await deriveTransferKey({
    privateKeyJwk: ephemeral.privateKeyJwk,
    peerPublicKeyJwk: targetEphemeralPublicKeyJwk,
    saltBase64: salt,
    info: transferInfo({
      userId,
      requestId,
      senderDeviceId,
      targetDeviceId,
      keyEpoch,
    }),
  });

  const rawMaster = await exportMasterKeyBytes(extractableMasterKey);
  const aad = keyEnvelopeAad({
    userId,
    requestId,
    targetDeviceId,
    senderDeviceId,
    keyEpoch,
  });
  try {
    const ciphertext = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      transferKey,
      rawMaster
    );
    return {
      ephemeralPublicKeyJwk: ephemeral.publicKeyJwk,
      salt,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
      keyEpoch,
    };
  } finally {
    rawMaster.fill(0);
  }
}

/**
 * New-device side: derives the same transfer key with the one-time ephemeral
 * private key, authenticates the envelope metadata via AAD, and imports the
 * master key as extractable (it is immediately rewrapped under the device's
 * own local passcode and never persisted in plaintext).
 */
export async function unwrapMasterKeyFromDeviceEnvelope({
  envelope,
  userId,
  requestId,
  senderDeviceId,
  targetDeviceId,
  targetEphemeralPrivateKeyJwk,
  expectedKeyEpoch,
}) {
  assertWebCryptoAvailable();
  if (!envelope || !envelope.ciphertext || !envelope.iv || !envelope.salt) {
    throw new Error('Key envelope is incomplete.');
  }
  const keyEpoch =
    expectedKeyEpoch === undefined ? envelope.keyEpoch : expectedKeyEpoch;
  if (envelope.keyEpoch !== undefined && envelope.keyEpoch !== keyEpoch) {
    throw new Error('Key envelope epoch does not match this account.');
  }

  const transferKey = await deriveTransferKey({
    privateKeyJwk: targetEphemeralPrivateKeyJwk,
    peerPublicKeyJwk: envelope.ephemeralPublicKeyJwk,
    saltBase64: envelope.salt,
    info: transferInfo({
      userId,
      requestId,
      senderDeviceId,
      targetDeviceId,
      keyEpoch,
    }),
  });

  const aad = keyEnvelopeAad({
    userId,
    requestId,
    targetDeviceId,
    senderDeviceId,
    keyEpoch,
  });
  const raw = await globalThis.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: base64ToBytes(envelope.iv),
      additionalData: aad,
    },
    transferKey,
    base64ToBytes(envelope.ciphertext)
  );
  const rawBytes = new Uint8Array(raw);
  try {
    return await importMasterKeyBytes(rawBytes, true);
  } finally {
    rawBytes.fill(0);
  }
}
