import { useState, useEffect, useRef, useCallback } from 'react';
import { getMetaValue, setMetaValue } from '../services/database';
import { isWebCryptoAvailable } from '../services/encryption';
import {
  isSecurityInitialized,
  getAuthLockoutState,
  initializeDiarySecurity,
  authenticateWithPasscode,
  recoverWithRecoveryKey,
  changePasscode,
  rotateRecoveryKey,
  eraseDiaryAndReset,
} from '../services/authService';

export const INACTIVITY_OPTIONS = [
  { label: '1 min', value: 1 },
  { label: '5 min', value: 5 },
  { label: '15 min', value: 15 },
  { label: '30 min', value: 30 },
  { label: 'Never', value: 0 },
];

/**
 * Manages diary lifecycle, fail-closed Web Crypto authentication,
 * recovery key setup/rotation, passcode changes, inactivity & tab-hide locking,
 * and ambient atmosphere.
 */
export function useDiary() {
  const [webCryptoSupported] = useState(() => isWebCryptoAvailable());
  const [viewState, setViewState] = useState('desk'); // 'desk' | 'unlocking' | 'opening' | 'open' | 'closing'
  const [coverTheme, setCoverTheme] = useState('walnut');
  const [hasPasscode, setHasPasscode] = useState(false);
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [cryptoKey, setCryptoKey] = useState(null);
  const [pendingRecoveryKey, setPendingRecoveryKey] = useState(null);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [inactivityMinutes, setInactivityMinutes] = useState(15);
  const [lockOnTabHide, setLockOnTabHide] = useState(true);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 820 : false
  );

  const [ambientEnabled, setAmbientEnabled] = useState(() => {
    if (typeof window === 'undefined') return true;
    return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  const [soundEnabled, setSoundEnabled] = useState(false);
  const audioCtxRef = useRef(null);
  const audioGainRef = useRef(null);
  const closeTimerRef = useRef(null);
  const openTimerRef = useRef(null);

  const refreshSecurityMeta = useCallback(async () => {
    const [storedTheme, initialized, lockout, storedTimeout, storedTabHide] =
      await Promise.all([
        getMetaValue('coverTheme'),
        isSecurityInitialized(),
        getAuthLockoutState(),
        getMetaValue('inactivityMinutes'),
        getMetaValue('lockOnTabHide'),
      ]);

    if (storedTheme === 'walnut' || storedTheme === 'forest') {
      setCoverTheme(storedTheme);
    }
    setHasPasscode(initialized);
    setLockedUntil(lockout.lockedUntil || 0);
    if (typeof storedTimeout === 'number') {
      setInactivityMinutes(storedTimeout);
    }
    if (typeof storedTabHide === 'boolean') {
      setLockOnTabHide(storedTabHide);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    refreshSecurityMeta().finally(() => {
      if (mounted) setMetaLoaded(true);
    });
    return () => {
      mounted = false;
    };
  }, [refreshSecurityMeta]);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 820px)');
    const handleChange = (e) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  useEffect(() => {
    return () => {
      if (openTimerRef.current) window.clearTimeout(openTimerRef.current);
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, []);

  const focusDiary = useCallback(() => {
    setViewState((prev) => (prev === 'desk' ? 'unlocking' : prev));
  }, []);

  const cancelUnlock = useCallback(() => {
    // Do not leave partial recovery state or key if user cancels
    if (!pendingRecoveryKey) {
      setCryptoKey(null);
      setViewState('desk');
    }
  }, [pendingRecoveryKey]);

  const beginOpeningAnimation = useCallback(() => {
    if (openTimerRef.current) window.clearTimeout(openTimerRef.current);
    setViewState('opening');
    openTimerRef.current = window.setTimeout(() => {
      setViewState('open');
    }, 920);
  }, []);

  const setupPasscode = useCallback(async (passcode) => {
    try {
      const result = await initializeDiarySecurity(passcode);
      if (!result.ok) {
        return result;
      }
      setHasPasscode(true);
      setCryptoKey(result.masterKey);
      setPendingRecoveryKey(result.recoveryKey);
      setLockedUntil(0);
      return { ok: true, recoveryKey: result.recoveryKey };
    } catch (err) {
      return { ok: false, error: err?.message || 'Secure initialization failed.' };
    }
  }, []);

  const confirmRecoverySaved = useCallback(() => {
    setPendingRecoveryKey(null);
    beginOpeningAnimation();
  }, [beginOpeningAnimation]);

  const unlockWithPasscode = useCallback(
    async (passcode) => {
      try {
        const result = await authenticateWithPasscode(passcode);
        if (!result.ok) {
          if (result.lockedUntil) setLockedUntil(result.lockedUntil);
          return result;
        }
        setLockedUntil(0);
        setCryptoKey(result.masterKey);
        beginOpeningAnimation();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message || 'Unable to unseal diary.' };
      }
    },
    [beginOpeningAnimation]
  );

  const recoverDiary = useCallback(
    async (recoveryKeyInput, newPasscode) => {
      try {
        const result = await recoverWithRecoveryKey(recoveryKeyInput, newPasscode);
        if (!result.ok) {
          if (result.lockedUntil) setLockedUntil(result.lockedUntil);
          return result;
        }
        setLockedUntil(0);
        setCryptoKey(result.masterKey);
        beginOpeningAnimation();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message || 'Recovery failed.' };
      }
    },
    [beginOpeningAnimation]
  );

  const handleChangePasscode = useCallback(async (currentPasscode, newPasscode) => {
    try {
      const result = await changePasscode(currentPasscode, newPasscode);
      if (!result.ok) return result;
      setCryptoKey(result.masterKey);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Could not update passcode.' };
    }
  }, []);

  const handleRotateRecoveryKey = useCallback(async (currentPasscode) => {
    try {
      return await rotateRecoveryKey(currentPasscode);
    } catch (err) {
      return { ok: false, error: err?.message || 'Could not rotate recovery key.' };
    }
  }, []);

  /** Adopts a master key installed via cloud recovery or device pairing. */
  const adoptEnrolledSession = useCallback((masterKey) => {
    if (!masterKey) return;
    setHasPasscode(true);
    setLockedUntil(0);
    setCryptoKey(masterKey);
    beginOpeningAnimation();
  }, [beginOpeningAnimation]);

  /** Replaces the in-memory runtime key after a successful key rotation. */
  const replaceCryptoKey = useCallback((masterKey) => {
    if (!masterKey) return;
    setCryptoKey(masterKey);
  }, []);

  const lockDiary = useCallback((immediate = false) => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    setCryptoKey(null);
    setPendingRecoveryKey(null);
    if (immediate) {
      setViewState('desk');
      return;
    }
    setViewState('closing');
    closeTimerRef.current = window.setTimeout(() => {
      setViewState('desk');
    }, 820);
  }, []);

  const handleEraseDiary = useCallback(async () => {
    await eraseDiaryAndReset();
    setCryptoKey(null);
    setPendingRecoveryKey(null);
    setHasPasscode(false);
    setLockedUntil(0);
    setViewState('desk');
  }, []);

  const updateInactivityMinutes = useCallback(async (minutes) => {
    const numeric = Number(minutes);
    setInactivityMinutes(numeric);
    await setMetaValue('inactivityMinutes', numeric);
  }, []);

  const toggleLockOnTabHide = useCallback(async () => {
    const next = !lockOnTabHide;
    setLockOnTabHide(next);
    await setMetaValue('lockOnTabHide', next);
  }, [lockOnTabHide]);

  const toggleCoverTheme = useCallback(async () => {
    const next = coverTheme === 'walnut' ? 'forest' : 'walnut';
    setCoverTheme(next);
    await setMetaValue('coverTheme', next);
  }, [coverTheme]);

  const toggleAmbient = useCallback(() => {
    setAmbientEnabled((prev) => !prev);
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      if (next) {
        try {
          if (!audioCtxRef.current) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            const ctx = new AudioCtx();
            const bufferSize = ctx.sampleRate * 3;
            const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
            const data = buffer.getChannelData(0);
            let lastOut = 0;
            for (let i = 0; i < bufferSize; i += 1) {
              const white = Math.random() * 2 - 1;
              data[i] = (lastOut + 0.02 * white) / 1.02;
              lastOut = data[i];
              data[i] *= 1.8;
            }
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.loop = true;

            const filter = ctx.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = 340;

            const gain = ctx.createGain();
            gain.gain.value = 0.05;

            source.connect(filter);
            filter.connect(gain);
            gain.connect(ctx.destination);
            source.start();

            audioCtxRef.current = ctx;
            audioGainRef.current = gain;
          } else if (audioCtxRef.current.state === 'suspended') {
            audioCtxRef.current.resume();
          }
          if (audioGainRef.current) {
            audioGainRef.current.gain.setTargetAtTime(0.05, audioCtxRef.current.currentTime, 0.3);
          }
        } catch {
          return false;
        }
      } else if (audioCtxRef.current && audioGainRef.current) {
        audioGainRef.current.gain.setTargetAtTime(0, audioCtxRef.current.currentTime, 0.2);
      }
      return next;
    });
  }, []);

  return {
    webCryptoSupported,
    viewState,
    coverTheme,
    hasPasscode,
    metaLoaded,
    cryptoKey,
    pendingRecoveryKey,
    lockedUntil,
    inactivityMinutes,
    lockOnTabHide,
    isMobile,
    ambientEnabled,
    soundEnabled,
    focusDiary,
    cancelUnlock,
    setupPasscode,
    confirmRecoverySaved,
    unlockWithPasscode,
    recoverDiary,
    handleChangePasscode,
    handleRotateRecoveryKey,
    adoptEnrolledSession,
    replaceCryptoKey,
    lockDiary,
    handleEraseDiary,
    refreshSecurityMeta,
    updateInactivityMinutes,
    toggleLockOnTabHide,
    toggleCoverTheme,
    toggleAmbient,
    toggleSound,
  };
}
