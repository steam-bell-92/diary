import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getCloudSession,
  getSupabaseClient,
  isSupabaseConfigured,
  onCloudAuthStateChange,
  sessionToAccount,
  signInWithGoogle as startGoogleSignIn,
  signOutCloudAccount,
} from '../services/supabaseClient';
import { SupabaseCloudBackend } from '../services/cloud/supabaseBackend';
import { getDatabase, getMetaValue, STORES } from '../services/database';
import { isWebCryptoAvailable } from '../services/encryption';
import { ensureDeviceIdentity, publicDeviceInfo } from '../services/deviceIdentity';
import {
  getCloudBinding,
  getLocalKeyEpoch,
  getPendingEpochPublish,
  publishPendingKeyEpoch,
  rotateMasterKeyLocal,
} from '../services/keyRotation';
import {
  beginDevicePairing,
  completeDevicePairing,
  approvePairingFromCode,
  enrollFromRecoveryKey,
  initializeCloudAccount,
  retryPendingEnrollmentConfirm,
} from '../services/cloud/enrollmentService';
import { createSyncEngine } from '../services/syncEngine';
import { migrateToV2 } from '../services/migration';
import { META_KEYS } from '../services/authService';
import { onLocalDiaryChange } from '../services/diaryStorage';

const EMPTY_STATUS = {
  phase: 'idle',
  syncing: false,
  online: null,
  pendingCount: 0,
  conflictCount: 0,
  incomingCount: 0,
  needsMigration: false,
  blockedReason: null,
  lastSyncedAt: null,
  lastError: null,
  lastWarning: null,
  cursor: 0,
  keyEpoch: 0,
};

function withBusyHandlers(setBusy, setErrorMsg, setNotice) {
  const begin = () => {
    setBusy(true);
    setErrorMsg('');
    setNotice('');
  };
  const fail = (err) => {
    const message =
      typeof err === 'string'
        ? err
        : err?.error || err?.message || 'Something went wrong. Please try again.';
    setErrorMsg(message);
    return typeof err === 'object' && err !== null
      ? { ok: false, error: message, ...err }
      : { ok: false, error: message };
  };
  const finish = () => setBusy(false);
  return { begin, fail, finish };
}

/**
 * Cloud orchestration hook.
 *
 * Keeps four states explicitly separate:
 *   1. Google signed in (Supabase session)
 *   2. Diary unlocked locally (master key in memory)
 *   3. Device enrolled (bound to account + active on server)
 *   4. Cloud sync available / running
 *
 * Google sign-in never unlocks the diary and never yields the master key.
 */
export function useCloud({
  cryptoKey,
  hasLocalDiary,
  metaLoaded = true,
  flushPendingEntries,
  onEntriesChanged,
  hasPendingLocalEdit,
  onEnrolledSession,
  onMasterKeyReplaced,
  onSecurityMetaRefresh,
}) {
  const [configured] = useState(() => isSupabaseConfigured());
  const [authReady, setAuthReady] = useState(false);
  const [sessionAccount, setSessionAccount] = useState(null);
  const [identity, setIdentity] = useState(null);
  const [binding, setBinding] = useState(null);
  const [localEpoch, setLocalEpoch] = useState(0);
  const [pendingPublish, setPendingPublish] = useState(null);
  const [v1Count, setV1Count] = useState(0);
  const [engineStatus, setEngineStatus] = useState(null);
  const [engineActive, setEngineActive] = useState(false);
  const [conflicts, setConflicts] = useState([]);
  const [devices, setDevices] = useState([]);
  const [pairingSession, setPairingSession] = useState(null);
  const [pairingApproved, setPairingApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [notice, setNotice] = useState('');
  const [syncTick, setSyncTick] = useState(0);

  const engineRef = useRef(null);
  const callbacksRef = useRef({});
  callbacksRef.current = {
    onEntriesChanged,
    hasPendingLocalEdit,
    flushPendingEntries,
    onEnrolledSession,
    onMasterKeyReplaced,
    onSecurityMetaRefresh,
  };

  const refreshLocalMeta = useCallback(async () => {
    try {
      const db = await getDatabase();
      const [storedBinding, epoch, pending, rawEntries] = await Promise.all([
        getCloudBinding(),
        getLocalKeyEpoch(),
        getPendingEpochPublish(),
        db.getAll(STORES.ENTRIES),
      ]);
      setBinding(storedBinding || null);
      setLocalEpoch(Number(epoch) || 0);
      setPendingPublish(pending || null);
      setV1Count(rawEntries.filter((r) => r.formatVersion !== 2).length);
    } catch {
      // Reading local metadata is best-effort; the diary remains fully usable.
    }
  }, []);

  const refreshConflicts = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || engine.disposed) {
      setConflicts([]);
      return;
    }
    try {
      setConflicts(await engine.getConflicts());
    } catch {
      // Ignore transient read issues; next sync refreshes.
    }
  }, []);

  // Initial local meta + device identity + Supabase session.
  useEffect(() => {
    let mounted = true;
    refreshLocalMeta();

    if (isWebCryptoAvailable()) {
      ensureDeviceIdentity()
        .then((value) => {
          if (mounted) setIdentity(value);
        })
        .catch(() => {});
    }

    if (!configured) {
      setAuthReady(true);
      return () => {
        mounted = false;
      };
    }

    getCloudSession()
      .then((session) => {
        if (!mounted) return;
        setSessionAccount(sessionToAccount(session));
        setAuthReady(true);
      })
      .catch(() => {
        if (mounted) setAuthReady(true);
      });

    const unsubscribe = onCloudAuthStateChange(({ event, session }) => {
      if (!mounted) return;
      if (event === 'SIGNED_OUT') {
        setSessionAccount(null);
        setDevices([]);
        return;
      }
      setSessionAccount(sessionToAccount(session));
      setAuthReady(true);
    });

    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [configured, refreshLocalMeta]);

  // Retry an enrollment confirmation that was interrupted after local install.
  useEffect(() => {
    if (!configured || !sessionAccount || !identity?.id) return;
    let cancelled = false;
    (async () => {
      const pending = await getMetaValue(META_KEYS.PENDING_ENROLLMENT_CONFIRM);
      if (!pending || pending.deviceId !== identity.id) return;
      const client = getSupabaseClient();
      if (!client) return;
      const backend = new SupabaseCloudBackend({
        client,
        userId: sessionAccount.userId,
      });
      const res = await retryPendingEnrollmentConfirm({
        backend,
        deviceInfo: publicDeviceInfo(identity),
      });
      if (!cancelled && res.ok && !res.nothingPending) {
        await refreshLocalMeta();
        setSyncTick((t) => t + 1);
      }
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [configured, sessionAccount?.userId, identity?.id, refreshLocalMeta]);

  // Sync engine lifecycle: only exists while signed in + unlocked + bound.
  useEffect(() => {
    let cancelled = false;
    let engine = null;
    let unsubscribeLocal = null;
    let unsubscribeRealtime = null;

    const userId = sessionAccount?.userId;
    const canRun =
      configured &&
      Boolean(userId) &&
      Boolean(cryptoKey) &&
      Boolean(identity?.id) &&
      Boolean(binding) &&
      binding?.userId === userId;

    if (!canRun) {
      setEngineStatus(null);
      setEngineActive(false);
      if (engineRef.current) {
        try {
          engineRef.current.dispose();
        } catch {
          // no-op
        }
        engineRef.current = null;
      }
      setConflicts([]);
      return undefined;
    }

    const client = getSupabaseClient();
    if (!client) return undefined;
    const backend = new SupabaseCloudBackend({ client, userId });

    (async () => {
      // Publish a pending local key rotation before starting the engine.
      try {
        const pending = await getPendingEpochPublish();
        if (pending && !cancelled) {
          const published = await publishPendingKeyEpoch({
            backend,
            userId,
            deviceId: identity.id,
          });
          if (!cancelled && published.ok) {
            await refreshLocalMeta();
          }
        }
      } catch {
        // Offline: the engine will show a clear blocked/offline state.
      }
      if (cancelled) return;

      const db = await getDatabase();
      if (cancelled) return;

      engine = createSyncEngine({
        db,
        backend,
        userId,
        deviceId: identity.id,
        masterKey: cryptoKey,
        keyEpoch: localEpoch,
        autoSync: true,
        debounceMs: 800,
        onChange: () => {
          callbacksRef.current.onEntriesChanged?.();
          refreshConflicts();
        },
        onStatus: (status) => {
          if (!cancelled) setEngineStatus(status);
        },
        hasUnsavedLocalEdit: (recordId) =>
          Boolean(callbacksRef.current.hasPendingLocalEdit?.(recordId)),
      });

      if (cancelled) {
        engine.dispose();
        return;
      }

      engineRef.current = engine;
      setEngineActive(true);
      await engine.refreshStatusFromStorage();
      if (cancelled) return;

      unsubscribeLocal = onLocalDiaryChange((recordId) => {
        engine.handleLocalChange(recordId).catch(() => {});
        refreshLocalMeta();
      });

      try {
        unsubscribeRealtime = await backend.subscribeRevisions(identity.id, () => {
          engine.syncNow().catch(() => {});
        });
      } catch {
        // Realtime is optional; manual/periodic sync still works.
      }

      if (cancelled) return;
      refreshConflicts();
      await engine.syncNow().catch(() => {});
      if (!cancelled) refreshConflicts();
    })().catch((err) => {
      if (!cancelled) {
        setEngineStatus({
          ...EMPTY_STATUS,
          phase: 'error',
          lastError: err?.message || 'Unable to start cloud sync.',
        });
        setEngineActive(false);
      }
    });

    return () => {
      cancelled = true;
      if (engineRef.current === engine) engineRef.current = null;
      try {
        unsubscribeLocal?.();
      } catch {
        // no-op
      }
      try {
        unsubscribeRealtime?.();
      } catch {
        // no-op
      }
      try {
        engine?.dispose();
      } catch {
        // no-op
      }
      setEngineActive(false);
    };
  }, [
    configured,
    sessionAccount?.userId,
    cryptoKey,
    identity?.id,
    binding?.userId,
    localEpoch,
    syncTick,
    refreshLocalMeta,
    refreshConflicts,
  ]);

  // Opportunistic sync when connectivity or tab focus returns.
  useEffect(() => {
    if (!engineRef.current) return undefined;
    const trigger = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      engineRef.current?.syncNow().catch(() => {});
    };
    window.addEventListener('online', trigger);
    document.addEventListener('visibilitychange', trigger);
    return () => {
      window.removeEventListener('online', trigger);
      document.removeEventListener('visibilitychange', trigger);
    };
  }, [engineActive, sessionAccount?.userId, cryptoKey, binding?.userId]);

  const getBackend = useCallback(() => {
    const client = getSupabaseClient();
    const userId = sessionAccount?.userId;
    if (!client || !userId) return null;
    return new SupabaseCloudBackend({ client, userId });
  }, [sessionAccount?.userId]);

  const handleSuccess = useCallback((message) => {
    setNotice(message || '');
    if (message) {
      // Notices are informational; callers can clear them manually.
    }
  }, []);

  const actions = useMemo(() => {
    const run = async (fn) => {
      const { begin, fail, finish } = withBusyHandlers(
        setBusy,
        setErrorMsg,
        setNotice
      );
      begin();
      try {
        return await fn(fail);
      } catch (err) {
        return fail(err);
      } finally {
        finish();
      }
    };

    return {
      refreshMeta: async () => {
        await refreshLocalMeta();
        return { ok: true };
      },

      clearMessages: () => {
        setErrorMsg('');
        setNotice('');
      },

      signIn: () =>
        run(async (fail) => {
          const res = await startGoogleSignIn();
          if (!res.ok) return fail(res);
          return res;
        }),

      signOut: () =>
        run(async (fail) => {
          const res = await signOutCloudAccount();
          if (!res.ok) return fail(res);
          setDevices([]);
          setEngineStatus(null);
          setEngineActive(false);
          setPairingSession(null);
          setPairingApproved(false);
          return { ok: true };
        }),

      refreshDevices: () =>
        run(async (fail) => {
          const backend = getBackend();
          if (!backend) return fail('Sign in with Google first.');
          const list = await backend.listDevices();
          setDevices(list);
          return { ok: true, devices: list };
        }),

      enableCloud: () =>
        run(async (fail) => {
          if (!sessionAccount) return fail('Sign in with Google first.');
          if (!cryptoKey) {
            return fail('Unlock the diary first so its local key can authorize cloud backup.');
          }
          if (!identity?.id) return fail('Device identity is unavailable in this browser.');
          const backend = getBackend();
          if (!backend) return fail('Cloud sync is not configured on this build.');

          await callbacksRef.current.flushPendingEntries?.();
          const res = await initializeCloudAccount({
            backend,
            userId: sessionAccount.userId,
            email: sessionAccount.email,
            deviceId: identity.id,
            deviceInfo: publicDeviceInfo(identity),
          });
          if (!res.ok) return fail(res);
          await refreshLocalMeta();
          setSyncTick((t) => t + 1);
          handleSuccess(
            'Cloud backup enabled. Encrypted pages will upload in the background; writing stays local-first.'
          );
          return res;
        }),

      syncNow: () =>
        run(async (fail) => {
          await callbacksRef.current.flushPendingEntries?.();
          const engine = engineRef.current;
          if (!engine || engine.disposed) {
            await refreshLocalMeta();
            setSyncTick((t) => t + 1);
            return fail('Sync is not active yet. Unlock the diary and enable cloud backup.');
          }
          if (pendingPublish && sessionAccount && identity?.id) {
            const backend = getBackend();
            if (backend) {
              const published = await publishPendingKeyEpoch({
                backend,
                userId: sessionAccount.userId,
                deviceId: identity.id,
              });
              if (!published.ok) return fail(published);
              await refreshLocalMeta();
            }
          }
          const status = await engine.syncNow();
          await refreshConflicts();
          if (status?.blockedReason === 'rekey-required') {
            setErrorMsg(
              'This device holds an older key epoch. Its pages are still readable offline, but it must be re-enrolled to sync again.'
            );
          } else if (status?.blockedReason === 'revoked') {
            setErrorMsg('This device was revoked. Cloud sync is blocked on it.');
          } else if (status?.blockedReason === 'needs-migration') {
            setErrorMsg(
              'Upgrade your local pages to the authenticated v2 format before syncing.'
            );
          }
          return status;
        }),

      upgradeToV2: () =>
        run(async (fail) => {
          if (!cryptoKey) return fail('Unlock the diary first.');
          await callbacksRef.current.flushPendingEntries?.();
          const converted = await migrateToV2(cryptoKey);
          await refreshLocalMeta();
          callbacksRef.current.onSecurityMetaRefresh?.();
          const engine = engineRef.current;
          if (engine && !engine.disposed) {
            await engine.reconcileAllLocal();
            engine.syncNow().catch(() => {});
          } else {
            setSyncTick((t) => t + 1);
          }
          handleSuccess(
            converted > 0
              ? `Upgraded ${converted} encrypted page${converted === 1 ? '' : 's'} to the authenticated v2 format.`
              : 'All pages are already in the authenticated v2 format.'
          );
          return { ok: true, converted };
        }),

      /**
       * After the local recovery key is rotated (same master key, new
       * recovery wrap), republish the recovery envelope to the cloud so fresh
       * devices can use the new key. Safe no-op when not bound.
       */
      publishRecoveryKey: () =>
        run(async (fail) => {
          if (
            !sessionAccount ||
            !identity?.id ||
            !binding ||
            binding.userId !== sessionAccount.userId
          ) {
            return { ok: true, skipped: true };
          }
          const backend = getBackend();
          if (!backend) return { ok: true, skipped: true };
          const recoveryEnvelope = await getMetaValue(META_KEYS.WRAPPED_BY_RECOVERY);
          if (!recoveryEnvelope) {
            return fail('Local recovery envelope is missing.');
          }
          try {
            await backend.publishRecoveryEnvelope({
              deviceId: identity.id,
              keyEpoch: localEpoch,
              recoveryEnvelope,
            });
          } catch (err) {
            return fail(
              err?.message || 'Unable to publish the new recovery envelope to the cloud.'
            );
          }
          return { ok: true };
        }),

      rotateMasterKey: (params) =>
        run(async (fail) => {
          if (!cryptoKey) return fail('Unlock the diary first.');
          await callbacksRef.current.flushPendingEntries?.();
          const res = await rotateMasterKeyLocal(params);
          if (!res.ok) return fail(res);

          let published = { ok: true, skipped: true };
          if (sessionAccount && identity?.id && binding?.userId === sessionAccount.userId) {
            const backend = getBackend();
            if (backend) {
              published = await publishPendingKeyEpoch({
                backend,
                userId: sessionAccount.userId,
                deviceId: identity.id,
              });
            }
          }

          try {
            engineRef.current?.dispose();
          } catch {
            // no-op
          }
          engineRef.current = null;
          callbacksRef.current.onMasterKeyReplaced?.(res.masterKey);
          await refreshLocalMeta();
          setSyncTick((t) => t + 1);

          if (published.ok === false) {
            handleSuccess(
              'Master key rotated locally. The new key epoch will publish to the cloud on the next connection.'
            );
          } else if (!published.skipped) {
            handleSuccess(
              'Master key rotated and published. Every page was re-encrypted; other devices must pair or recover again.'
            );
          } else {
            handleSuccess(
              'Master key rotated. Every page was re-encrypted. Keep your recovery key safe.'
            );
          }
          return { ...res, publishPending: published.ok === false };
        }),

      resolveConflict: (recordId, options) =>
        run(async (fail) => {
          const engine = engineRef.current;
          if (!engine || engine.disposed) return fail('Sync is not active.');
          await callbacksRef.current.flushPendingEntries?.();
          const res = await engine.resolveConflict(recordId, options);
          await engine.syncNow().catch(() => {});
          await refreshConflicts();
          callbacksRef.current.onEntriesChanged?.();
          return res;
        }),

      describeConflict: async (recordId) => {
        const engine = engineRef.current;
        if (!engine || engine.disposed) throw new Error('Sync is not active.');
        return engine.describeConflict(recordId);
      },

      beginPairing: () =>
        run(async (fail) => {
          if (!sessionAccount) return fail('Sign in with Google first.');
          if (!identity?.id) return fail('Device identity is unavailable in this browser.');
          const backend = getBackend();
          if (!backend) return fail('Cloud sync is not configured on this build.');
          const res = await beginDevicePairing({
            backend,
            deviceInfo: publicDeviceInfo(identity),
          });
          if (!res.ok) return fail(res);
          setPairingSession(res);
          setPairingApproved(false);
          return res;
        }),

      cancelPairing: () => {
        setPairingSession(null);
        setPairingApproved(false);
      },

      checkPairingApproval: async () => {
        if (!pairingSession || !identity?.id) return false;
        const backend = getBackend();
        if (!backend) return false;
        try {
          const envelopes = await backend.listPendingKeyEnvelopes(identity.id);
          const approved = envelopes.some(
            (env) => env.requestId === pairingSession.requestId
          );
          setPairingApproved(approved);
          return approved;
        } catch {
          return false;
        }
      },

      completePairing: (newPasscode) =>
        run(async (fail) => {
          if (!pairingSession) return fail('Generate a pairing code first.');
          if (!sessionAccount || !identity?.id) {
            return fail('Sign in with Google first.');
          }
          const backend = getBackend();
          if (!backend) return fail('Cloud sync is not configured on this build.');
          const res = await completeDevicePairing({
            backend,
            requestId: pairingSession.requestId,
            ephemeralPrivateKeyJwk: pairingSession.ephemeralPrivateKeyJwk,
            userId: sessionAccount.userId,
            email: sessionAccount.email,
            deviceInfo: publicDeviceInfo(identity),
            newPasscode,
          });
          if (!res.ok) {
            if (res.pending) setNotice(res.error);
            return fail(res);
          }
          setPairingSession(null);
          setPairingApproved(false);
          await refreshLocalMeta();
          callbacksRef.current.onEnrolledSession?.(res.masterKey);
          setSyncTick((t) => t + 1);
          handleSuccess('Device paired. Opening your encrypted diary and downloading pages…');
          return res;
        }),

      approvePairing: (code, passcode) =>
        run(async (fail) => {
          if (!sessionAccount) return fail('Sign in with Google first.');
          if (!identity?.id) return fail('Device identity is unavailable in this browser.');
          const backend = getBackend();
          if (!backend) return fail('Cloud sync is not configured on this build.');
          const res = await approvePairingFromCode({
            backend,
            trustedDeviceId: identity.id,
            userId: sessionAccount.userId,
            code,
            passcode,
          });
          if (!res.ok) return fail(res);
          handleSuccess(
            `Approved pairing for “${res.deviceName || 'new device'}”. The code cannot be used again.`
          );
          return res;
        }),

      recoverWithKey: (recoveryKey, newPasscode) =>
        run(async (fail) => {
          if (!sessionAccount) return fail('Sign in with Google first.');
          if (!identity?.id) return fail('Device identity is unavailable in this browser.');
          const backend = getBackend();
          if (!backend) return fail('Cloud sync is not configured on this build.');
          const res = await enrollFromRecoveryKey({
            backend,
            userId: sessionAccount.userId,
            email: sessionAccount.email,
            deviceInfo: publicDeviceInfo(identity),
            recoveryKeyInput: recoveryKey,
            newPasscode,
          });
          if (!res.ok) return fail(res);
          await refreshLocalMeta();
          callbacksRef.current.onEnrolledSession?.(res.masterKey);
          setSyncTick((t) => t + 1);
          handleSuccess('Recovery accepted. Opening your encrypted diary and downloading pages…');
          return res;
        }),

      retryPendingConfirm: () =>
        run(async (fail) => {
          if (!identity?.id || !sessionAccount) {
            return fail('Sign in with Google first.');
          }
          const backend = getBackend();
          if (!backend) return fail('Cloud sync is not configured on this build.');
          const res = await retryPendingEnrollmentConfirm({
            backend,
            deviceInfo: publicDeviceInfo(identity),
          });
          if (!res.ok) return fail(res);
          await refreshLocalMeta();
          setSyncTick((t) => t + 1);
          return res;
        }),

      renameDevice: (deviceId, name) =>
        run(async (fail) => {
          const backend = getBackend();
          if (!backend) return fail('Sign in with Google first.');
          const res = await backend.updateDeviceName(deviceId, name);
          const list = await backend.listDevices();
          setDevices(list);
          return { ok: true, device: res };
        }),

      revokeDevice: (deviceId) =>
        run(async (fail) => {
          const backend = getBackend();
          if (!backend || !identity?.id) return fail('Sign in with Google first.');
          const res = await backend.revokeDevice(identity.id, deviceId);
          const list = await backend.listDevices();
          setDevices(list);
          handleSuccess(
            'Device revoked. If it was lost or stolen, rotate the master key next so it cannot read new pages.'
          );
          return { ok: true, device: res };
        }),

      removeDevice: (deviceId) =>
        run(async (fail) => {
          const backend = getBackend();
          if (!backend) return fail('Sign in with Google first.');
          await backend.removeDevice(deviceId);
          const list = await backend.listDevices();
          setDevices(list);
          return { ok: true };
        }),
    };
  }, [
    getBackend,
    handleSuccess,
    identity,
    pendingPublish,
    refreshConflicts,
    refreshLocalMeta,
    sessionAccount,
    binding,
    cryptoKey,
    pairingSession,
    localEpoch,
  ]);

  const status = engineStatus || EMPTY_STATUS;

  const cloudState = useMemo(() => {
    if (!configured) return 'unconfigured';
    if (!metaLoaded || !authReady) return 'loading';
    if (!sessionAccount) return 'signed-out';
    if (binding && binding.userId !== sessionAccount.userId) {
      return 'binding-mismatch';
    }
    if (!cryptoKey) {
      if (!hasLocalDiary && !binding) return 'enrollment-available';
      return 'locked';
    }
    if (v1Count > 0) return 'migration-required';
    if (!binding) return 'not-bound';
    if (pendingPublish) return 'epoch-pending';
    const blocked = engineStatus?.blockedReason;
    if (blocked === 'rekey-required') return 'rekey-required';
    if (blocked === 'revoked') return 'revoked';
    if (blocked === 'needs-migration') return 'migration-required';
    if (!engineActive && !engineStatus) return 'preparing';
    if (status.phase === 'conflict' || status.conflictCount > 0) return 'conflict';
    if (status.phase === 'syncing' || status.syncing) return 'syncing';
    if (status.phase === 'offline') return 'offline';
    if (status.phase === 'error') return 'error';
    if (status.phase === 'blocked') return 'blocked';
    return 'synced';
  }, [
    configured,
    metaLoaded,
    authReady,
    sessionAccount,
    binding,
    cryptoKey,
    hasLocalDiary,
    v1Count,
    pendingPublish,
    engineStatus,
    engineActive,
    status,
  ]);

  return {
    configured,
    authReady,
    sessionAccount,
    signedIn: Boolean(sessionAccount),
    identity,
    binding,
    boundToCurrentUser: Boolean(
      binding && sessionAccount && binding.userId === sessionAccount.userId
    ),
    bindingMismatch: Boolean(
      binding && sessionAccount && binding.userId !== sessionAccount.userId
    ),
    localEpoch,
    pendingPublish,
    v1Count,
    engineActive,
    status,
    cloudState,
    conflicts,
    devices,
    pairingSession,
    pairingApproved,
    busy,
    errorMsg,
    notice,
    actions,
  };
}
