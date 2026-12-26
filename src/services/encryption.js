/**
 * Web Crypto API encryption & key derivation utilities for The Quiet Pages.
 *
 * Security notes:
 * - Encryption keys are derived in-memory using PBKDF2 (SHA-256, 120,000 iterations)
 *   and are NEVER persisted to IndexedDB, localStorage, or cookies.
 * - Passcodes are verified against a salted PBKDF2 verifier hash; raw passcodes are never stored.
 * - Diary titles and contents are encrypted with AES-GCM (256-bit) and unique 96-bit IVs per save.
 */

const PBKDF2_ITERATIONS = 120000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isWebCryptoAvailable() {
  return Boolean(typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle);
}

export function generateSalt() {
  const salt = new Uint8Array(16);
  globalThis.crypto.getRandomValues(salt);
  return bytesToBase64(salt);
}

async function importPasscodeMaterial(passcode) {
  return globalThis.crypto.subtle.importKey(
    'raw',
    textEncoder.encode(passcode),
    { name: 'PBKDF2' },
    false,
    ['deriveKey', 'deriveBits']
  );
}

/**
 * Derives an in-memory AES-GCM 256-bit CryptoKey from the user's passcode and stored salt.
 */
export async function deriveKeyFromPasscode(passcode, saltBase64) {
  const keyMaterial = await importPasscodeMaterial(passcode);
  const saltBytes = base64ToBytes(saltBase64);

  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Produces a salted verifier hash for passcode checking without storing the passcode or key.
 * Uses a domain-separated salt suffix so the verifier is distinct from the encryption key.
 */
export async function hashPasscode(passcode, saltBase64) {
  const keyMaterial = await importPasscodeMaterial(passcode);
  const verifierSalt = textEncoder.encode(`quiet-pages-verifier:${saltBase64}`);

  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: verifierSalt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );

  return bytesToBase64(new Uint8Array(bits));
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function encryptPayload(payloadObj, cryptoKey) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const encoded = textEncoder.encode(JSON.stringify(payloadObj));

  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    cryptoKey,
    encoded
  );

  return {
    ciphertext: bytesToBase64(new Uint8Array(encryptedBuffer)),
    iv: bytesToBase64(iv),
  };
}

export async function decryptPayload(ciphertextBase64, ivBase64, cryptoKey) {
  const ciphertext = base64ToBytes(ciphertextBase64);
  const iv = base64ToBytes(ivBase64);

  const decryptedBuffer = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    cryptoKey,
    ciphertext
  );

  return JSON.parse(textDecoder.decode(decryptedBuffer));
}
