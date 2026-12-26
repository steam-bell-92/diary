import { useState, useEffect, useRef, useCallback } from 'react';
import { getMetaValue, setMetaValue } from '../services/database';
import {
  isWebCryptoAvailable,
  generateSalt,
  deriveKeyFromPasscode,
  hashPasscode,
  constantTimeEqual,
} from '../services/encryption';

export const INACTIVITY_OPTIONS = [
  { label: '1 min', value: 1 },
  { label: '5 min', value: 5 },
  { label: '15 min', value: 15 },
  { label: '30 min', value: 30 },
  { label: 'Never', value: 0 },
];

/**
 * Manages the diary's lifecycle ('desk' -> 'unlocking' -> 'opening' -> 'open' -> 'closing' -> 'desk'),
 * in-memory Web Crypto key, cover theme, configurable inactivity auto-lock,
 * responsive breakpoint, and optional ambient visual/audio atmosphere.
 */
export function useDiary() {
  const [viewState, setViewState] = useState('desk');
  const [coverTheme, setCoverTheme] = useState('walnut'); // 'walnut' | 'forest'
  const [hasPasscode, setHasPasscode] = useState(false);
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [cryptoKey, setCryptoKey] = useState(null);
  const [inactivityMinutes, setInactivityMinutes] = useState(15);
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

  // Load non-sensitive metadata from IndexedDB
  useEffect(() => {
    let mounted = true;
    async function loadMeta() {
      try {
        const [storedTheme, verifier, storedTimeout] = await Promise.all([
          getMetaValue('coverTheme'),
          getMetaValue('passcodeVerifier'),
          getMetaValue('inactivityMinutes'),
        ]);
        if (!mounted) return;
        if (storedTheme === 'walnut' || storedTheme === 'forest') {
          setCoverTheme(storedTheme);
        }
        setHasPasscode(Boolean(verifier));
        if (typeof storedTimeout === 'number') {
          setInactivityMinutes(storedTimeout);
        }
      } finally {
        if (mounted) setMetaLoaded(true);
      }
    }
    loadMeta();
    return () => {
      mounted = false;
    };
  }, []);

  // Responsive viewport listener
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 820px)');
    const handleChange = (e) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  // Clean up Web Audio & transition timers on unmount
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
    setViewState('desk');
  }, []);

  const beginOpeningAnimation = useCallback(() => {
    if (openTimerRef.current) window.clearTimeout(openTimerRef.current);
    setViewState('opening');
    openTimerRef.current = window.setTimeout(() => {
      setViewState('open');
    }, 920);
  }, []);

  const setupPasscode = useCallback(
    async (passcode) => {
      if (!passcode || passcode.trim().length < 4) {
        return { ok: false, error: 'Please choose a passcode of at least 4 characters.' };
      }

      if (!isWebCryptoAvailable()) {
        setHasPasscode(true);
        setCryptoKey(null);
        beginOpeningAnimation();
        return { ok: true };
      }

      const salt = generateSalt();
      const [verifier, key] = await Promise.all([
        hashPasscode(passcode, salt),
        deriveKeyFromPasscode(passcode, salt),
      ]);

      await Promise.all([
        setMetaValue('passcodeSalt', salt),
        setMetaValue('passcodeVerifier', verifier),
      ]);

      setHasPasscode(true);
      setCryptoKey(key);
      beginOpeningAnimation();
      return { ok: true };
    },
    [beginOpeningAnimation]
  );

  const unlockWithPasscode = useCallback(
    async (passcode) => {
      if (!passcode) {
        return { ok: false, error: 'Please enter your passcode.' };
      }

      if (!isWebCryptoAvailable()) {
        beginOpeningAnimation();
        return { ok: true };
      }

      const [salt, storedVerifier] = await Promise.all([
        getMetaValue('passcodeSalt'),
        getMetaValue('passcodeVerifier'),
      ]);

      if (!salt || !storedVerifier) {
        return setupPasscode(passcode);
      }

      const candidateVerifier = await hashPasscode(passcode, salt);
      if (!constantTimeEqual(candidateVerifier, storedVerifier)) {
        return { ok: false, error: 'The clasp did not yield. Please check your passcode.' };
      }

      const key = await deriveKeyFromPasscode(passcode, salt);
      setCryptoKey(key);
      beginOpeningAnimation();
      return { ok: true };
    },
    [beginOpeningAnimation, setupPasscode]
  );

  const lockDiary = useCallback(() => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    setCryptoKey(null);
    setViewState('closing');
    closeTimerRef.current = window.setTimeout(() => {
      setViewState('desk');
    }, 820);
  }, []);

  const updateInactivityMinutes = useCallback(async (minutes) => {
    const numeric = Number(minutes);
    setInactivityMinutes(numeric);
    await setMetaValue('inactivityMinutes', numeric);
  }, []);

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
    viewState,
    coverTheme,
    hasPasscode,
    metaLoaded,
    cryptoKey,
    inactivityMinutes,
    isMobile,
    ambientEnabled,
    soundEnabled,
    focusDiary,
    cancelUnlock,
    setupPasscode,
    unlockWithPasscode,
    lockDiary,
    updateInactivityMinutes,
    toggleCoverTheme,
    toggleAmbient,
    toggleSound,
  };
}
