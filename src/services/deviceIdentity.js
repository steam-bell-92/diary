import { getMetaValue, setMetaValue } from './database';
import { META_KEYS } from './authService';
import { generateEcdhKeyPair } from './keyTransfer';

export function getPlatformLabel() {
  if (typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent || '';
  const touch = navigator.maxTouchPoints || 0;
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/windows/i.test(ua)) return 'windows';
  if (/macintosh|mac os x/i.test(ua)) return 'macos';
  if (/linux/i.test(ua)) return 'linux';
  return touch > 0 ? 'mobile' : 'web';
}

export function defaultDeviceName() {
  const platform = getPlatformLabel();
  const labels = {
    android: 'Android phone',
    ios: 'iPhone or iPad',
    windows: 'Windows device',
    macos: 'Mac',
    linux: 'Linux device',
    mobile: 'Mobile device',
    web: 'Browser device',
  };
  return labels[platform] || 'Browser device';
}

function newDeviceId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `dev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns (and lazily creates) this browser's device identity. The ECDH
 * private key is stored only in this browser profile and is never uploaded.
 * Only the public JWK is sent to the sync server.
 */
export async function ensureDeviceIdentity() {
  const existing = await getMetaValue(META_KEYS.DEVICE_IDENTITY);
  if (
    existing &&
    existing.id &&
    existing.publicKeyJwk &&
    existing.privateKeyJwk
  ) {
    return existing;
  }

  const pair = await generateEcdhKeyPair();
  const identity = {
    id: newDeviceId(),
    name: defaultDeviceName(),
    platform: getPlatformLabel(),
    publicKeyJwk: pair.publicKeyJwk,
    privateKeyJwk: pair.privateKeyJwk,
    createdAt: new Date().toISOString(),
  };
  await setMetaValue(META_KEYS.DEVICE_IDENTITY, identity);
  return identity;
}

export async function saveDeviceIdentityName(name) {
  const identity = await ensureDeviceIdentity();
  const trimmed = String(name || '').trim().slice(0, 80) || identity.name;
  const next = { ...identity, name: trimmed };
  await setMetaValue(META_KEYS.DEVICE_IDENTITY, next);
  return next;
}

export function publicDeviceInfo(identity) {
  return {
    id: identity.id,
    name: identity.name,
    platform: identity.platform,
    publicKeyJwk: identity.publicKeyJwk,
  };
}
