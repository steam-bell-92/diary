import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  AlertTriangle,
  Camera,
  Check,
  Cloud,
  CloudOff,
  Copy,
  GitMerge,
  KeyRound,
  Laptop,
  LogIn,
  LogOut,
  Pencil,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import {
  cloudBadgeTone,
  cloudStateText,
} from './cloudLabels';
import './CloudModal.css';

const STATE_DOT_TONE = {
  synced: 'good',
  syncing: 'busy',
  offline: 'warn',
  conflict: 'warn',
  error: 'warn',
  blocked: 'warn',
  revoked: 'warn',
  'rekey-required': 'warn',
  'binding-mismatch': 'warn',
  'migration-required': 'warn',
  'epoch-pending': 'warn',
};

function formatWhen(ms) {
  if (!ms) return 'Never';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return 'Unknown';
  }
}

function shortId(id) {
  if (!id) return '';
  return `${id.slice(0, 8)}…`;
}

function deviceIcon(platform) {
  const value = String(platform || '').toLowerCase();
  if (value.includes('mobile') || value.includes('ios') || value.includes('android')) {
    return Smartphone;
  }
  return Laptop;
}

export default function CloudModal({ isOpen, onClose, cloud }) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const qrCanvasRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const scanRafRef = useRef(null);
  const scanGeneratorRef = useRef(0);

  const [tab, setTab] = useState('account'); // account | devices | conflicts
  const [localError, setLocalError] = useState('');
  const [localNotice, setLocalNotice] = useState('');

  // New-device pairing (this device shows a QR code)
  const [pairPass, setPairPass] = useState('');
  const [pairPassConfirm, setPairPassConfirm] = useState('');
  const [pairCopied, setPairCopied] = useState(false);

  // Recovery enrollment
  const [recoveryInput, setRecoveryInput] = useState('');
  const [recoveryPass, setRecoveryPass] = useState('');
  const [recoveryPassConfirm, setRecoveryPassConfirm] = useState('');

  // Trusted-device approval
  const [pairCode, setPairCode] = useState('');
  const [approvePass, setApprovePass] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');

  // Devices
  const [renameId, setRenameId] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmRevokeId, setConfirmRevokeId] = useState(null);

  // Conflicts
  const [selectedConflictId, setSelectedConflictId] = useState(null);
  const [conflictDetail, setConflictDetail] = useState(null);
  const [conflictLoading, setConflictLoading] = useState(false);
  const [conflictError, setConflictError] = useState('');
  const [chosenRemoteId, setChosenRemoteId] = useState(null);
  const [mergeForm, setMergeForm] = useState(null);
  const [resolving, setResolving] = useState(false);

  const {
    configured,
    authReady,
    sessionAccount,
    signedIn,
    identity,
    binding,
    boundToCurrentUser,
    bindingMismatch,
    localEpoch,
    pendingPublish,
    v1Count,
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
  } = cloud;

  const stateTone = STATE_DOT_TONE[cloudState] || 'neutral';
  const busyOrNot = busy || resolving;

  const stopCameraScan = useCallback(() => {
    scanGeneratorRef.current += 1;
    if (scanRafRef.current) {
      cancelAnimationFrame(scanRafRef.current);
      scanRafRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // no-op
        }
      }
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setScanning(false);
  }, []);

  const clearLocalMessages = useCallback(() => {
    setLocalError('');
    setLocalNotice('');
    setScanError('');
  }, []);

  const handleClose = useCallback(() => {
    stopCameraScan();
    if (!busy) {
      actions.cancelPairing();
    }
    actions.clearMessages();
    clearLocalMessages();
    onClose();
  }, [actions, busy, clearLocalMessages, onClose, stopCameraScan]);

  // Native dialog open/close lifecycle.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      setTab('account');
      clearLocalMessages();
      setPairPass('');
      setPairPassConfirm('');
      setRecoveryInput('');
      setRecoveryPass('');
      setRecoveryPassConfirm('');
      setPairCode('');
      setApprovePass('');
      setRenameId(null);
      setConfirmRevokeId(null);
      setSelectedConflictId(null);
      setConflictDetail(null);
      setConflictError('');
      setResolving(false);
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen, clearLocalMessages]);

  // Stop camera when leaving the devices tab or closing.
  useEffect(() => {
    if (!isOpen || tab !== 'devices') {
      stopCameraScan();
    }
  }, [isOpen, tab, stopCameraScan]);

  // Cleanup on unmount.
  useEffect(() => () => stopCameraScan(), [stopCameraScan]);

  // Render QR for a new device pairing session.
  useEffect(() => {
    if (!isOpen || tab !== 'account' || !pairingSession?.code) return;
    const canvas = qrCanvasRef.current;
    if (!canvas) return;
    QRCode.toCanvas(canvas, pairingSession.code, {
      width: 210,
      margin: 1,
      color: { dark: '#2f2115', light: '#f5ecd9' },
    }).catch(() => {
      setLocalError('Unable to render the QR code here. Copy the pairing code instead.');
    });
  }, [isOpen, tab, pairingSession?.code]);

  // Poll for approval by the trusted device.
  const pairingRequestId = pairingSession?.requestId;
  useEffect(() => {
    if (!isOpen || tab !== 'account' || !pairingRequestId || pairingApproved) {
      return undefined;
    }
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      try {
        await actions.checkPairingApproval();
      } catch {
        // Transient network issues are retried on the next interval.
      }
    };
    poll();
    const interval = window.setInterval(poll, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [isOpen, tab, pairingRequestId, pairingApproved]);

  // Clear conflict detail when the conflict list no longer contains it.
  useEffect(() => {
    if (
      selectedConflictId &&
      !conflicts.some((c) => c.recordId === selectedConflictId)
    ) {
      setSelectedConflictId(null);
      setConflictDetail(null);
      setMergeForm(null);
      setConflictError('');
    }
  }, [conflicts, selectedConflictId]);

  // Camera scanner loop using jsQR.
  useEffect(() => {
    if (!scanning) return undefined;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return undefined;

    const runId = scanGeneratorRef.current;
    video.srcObject = stream;
    video.setAttribute('playsinline', 'true');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      setScanError('Camera scanning is not supported here. Paste the pairing code instead.');
      stopCameraScan();
      return undefined;
    }

    let cancelled = false;
    const tick = () => {
      if (cancelled || runId !== scanGeneratorRef.current) return;
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        const scale = Math.min(1, 720 / video.videoWidth);
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        try {
          const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const found = jsQR(image.data, image.width, image.height, {
            inversionAttempts: 'dontInvert',
          });
          if (found?.data) {
            setPairCode(found.data.trim());
            setScanError('');
            stopCameraScan();
            return;
          }
        } catch {
          // Ignore a single bad frame and keep scanning.
        }
      }
      scanRafRef.current = requestAnimationFrame(tick);
    };

    video.play().then(tick).catch(() => {
      if (!cancelled) {
        setScanError('Unable to start the camera. Paste the pairing code instead.');
        stopCameraScan();
      }
    });

    return () => {
      cancelled = true;
      if (scanRafRef.current) {
        cancelAnimationFrame(scanRafRef.current);
        scanRafRef.current = null;
      }
      video.srcObject = null;
    };
  }, [scanning, stopCameraScan]);

  const startCameraScan = async () => {
    setScanError('');
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setScanError('Camera scanning is not available in this browser. Paste the pairing code instead.');
      return;
    }
    try {
      stopCameraScan();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setScanning(true);
    } catch {
      setScanError('Camera permission was denied or no camera is available. Paste the pairing code instead.');
    }
  };

  const switchTab = (next) => {
    clearLocalMessages();
    setTab(next);
    if (next === 'devices' && signedIn) {
      actions.refreshDevices();
    }
  };

  // -------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------

  const handleGeneratePairing = async () => {
    clearLocalMessages();
    const res = await actions.beginPairing();
    if (res?.ok) {
      setPairPass('');
      setPairPassConfirm('');
    }
  };

  const handleCopyPairingCode = async () => {
    if (!pairingSession?.code) return;
    try {
      await navigator.clipboard.writeText(pairingSession.code);
      setPairCopied(true);
      window.setTimeout(() => setPairCopied(false), 2000);
    } catch {
      setLocalError('Unable to copy automatically. Select the code text and copy it manually.');
    }
  };

  const handleCompletePairing = async (e) => {
    e.preventDefault();
    clearLocalMessages();
    if (pairPass.length < 6) {
      setLocalError('Choose a passcode with at least 6 characters for this device.');
      return;
    }
    if (pairPass !== pairPassConfirm) {
      setLocalError('The new passcodes do not match.');
      return;
    }
    const res = await actions.completePairing(pairPass);
    if (res?.ok) {
      setPairPass('');
      setPairPassConfirm('');
    }
  };

  const handleRecover = async (e) => {
    e.preventDefault();
    clearLocalMessages();
    if (recoveryPass.length < 6) {
      setLocalError('Choose a passcode with at least 6 characters for this device.');
      return;
    }
    if (recoveryPass !== recoveryPassConfirm) {
      setLocalError('The new passcodes do not match.');
      return;
    }
    const res = await actions.recoverWithKey(recoveryInput, recoveryPass);
    if (res?.ok) {
      setRecoveryInput('');
      setRecoveryPass('');
      setRecoveryPassConfirm('');
    }
  };

  const handleApprove = async (e) => {
    e.preventDefault();
    clearLocalMessages();
    if (!pairCode.trim()) {
      setLocalError('Scan or paste the pairing code from the new device first.');
      return;
    }
    if (!approvePass) {
      setLocalError('Enter this device’s passcode to approve the new device.');
      return;
    }
    const res = await actions.approvePairing(pairCode.trim(), approvePass);
    if (res?.ok) {
      setPairCode('');
      setApprovePass('');
      setLocalNotice(
        `Approved “${res.deviceName || 'new device'}”. It can now finish enrolling with its own passcode.`
      );
    }
  };

  const handleEnableCloud = async () => {
    clearLocalMessages();
    const res = await actions.enableCloud();
    if (res?.ok) {
      actions.refreshDevices();
    }
  };

  const handleUpgrade = async () => {
    clearLocalMessages();
    await actions.upgradeToV2();
  };

  const handleRenameSave = async (deviceId) => {
    clearLocalMessages();
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setLocalError('Device name cannot be empty.');
      return;
    }
    const res = await actions.renameDevice(deviceId, trimmed);
    if (res?.ok) {
      setRenameId(null);
      setRenameValue('');
    }
  };

  const handleRevoke = async (deviceId) => {
    clearLocalMessages();
    const res = await actions.revokeDevice(deviceId);
    if (res?.ok) setConfirmRevokeId(null);
  };

  const handleRemove = async (deviceId) => {
    clearLocalMessages();
    await actions.removeDevice(deviceId);
  };

  const loadConflictDetail = async (recordId) => {
    clearLocalMessages();
    setConflictError('');
    setSelectedConflictId(recordId);
    setConflictLoading(true);
    setConflictDetail(null);
    setMergeForm(null);
    try {
      const detail = await actions.describeConflict(recordId);
      setConflictDetail(detail);
      const remotes = detail?.remotes || [];
      const primary =
        [...remotes].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))[0] || null;
      setChosenRemoteId(primary?.revisionId || null);
      const base = detail?.local && !detail.local.deleted ? detail.local : primary?.record;
      const remoteIsDeleted = Boolean(primary?.isDeleted);
      if (base && !remoteIsDeleted) {
        setMergeForm({
          title: base.title || '',
          content: base.content || '',
          entryDate: base.entryDate || detail?.local?.entryDate || '',
          botanicalAccent: base.botanicalAccent || 'fern',
          isBookmarked: Boolean(base.isBookmarked),
        });
      }
    } catch (err) {
      setConflictError(err?.message || 'Unable to open this conflict.');
    } finally {
      setConflictLoading(false);
    }
  };

  const closeConflictDetail = () => {
    setSelectedConflictId(null);
    setConflictDetail(null);
    setConflictError('');
    setMergeForm(null);
  };

  const handleResolve = async (choice, extra = {}) => {
    if (!selectedConflictId) return;
    clearLocalMessages();
    setConflictError('');
    setResolving(true);
    try {
      const res = await actions.resolveConflict(selectedConflictId, {
        choice,
        remoteRevisionId: chosenRemoteId,
        ...extra,
      });
      if (res?.ok) {
        closeConflictDetail();
      }
    } catch (err) {
      setConflictError(err?.message || 'Unable to resolve this conflict.');
    } finally {
      setResolving(false);
    }
  };

  const handleMergeSubmit = (e) => {
    e.preventDefault();
    if (!mergeForm) return;
    handleResolve('merge', { mergedFields: mergeForm });
  };

  const chosenRemote = useMemo(
    () => conflictDetail?.remotes?.find((r) => r.revisionId === chosenRemoteId) || null,
    [conflictDetail, chosenRemoteId]
  );

  const statusLines = useMemo(() => {
    const lines = [];
    if (status.pendingCount > 0) {
      lines.push(
        `${status.pendingCount} encrypted change${status.pendingCount === 1 ? '' : 's'} queued for upload`
      );
    }
    if (status.conflictCount > 0) {
      lines.push(
        `${status.conflictCount} conflict${status.conflictCount === 1 ? '' : 's'} waiting for review`
      );
    }
    if (status.lastSyncedAt) lines.push(`Last synced ${formatWhen(status.lastSyncedAt)}`);
    if (status.lastError) lines.push(status.lastError);
    return lines;
  }, [status]);

  const showMessage = localError || errorMsg;
  const showNotice = localNotice || notice;

  const canPairAsNewDevice =
    signedIn && cloudState === 'enrollment-available';
  const canApproveFromThisDevice =
    signedIn && boundToCurrentUser && Boolean(identity?.id) && cloudState !== 'locked';

  return (
    <dialog
      ref={dialogRef}
      className="qp-cloud-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
    >
      <div className="qp-cloud-card">
        <header className="qp-cloud-header">
          <div className="qp-cloud-title-wrap">
            <Cloud size={18} aria-hidden="true" />
            <h1 id={titleId} className="qp-cloud-title">
              Cloud &amp; Devices
            </h1>
          </div>
          <button
            type="button"
            className="qp-cloud-close"
            onClick={handleClose}
            aria-label="Close cloud and device settings"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="qp-cloud-state-banner" data-tone={cloudBadgeTone(cloudState)} data-state={cloudState}>
          <span className={`qp-cloud-dot is-${stateTone}`} aria-hidden="true" />
          <div>
            <strong>{cloudStateText(cloudState)}</strong>
            <p>
              Your pages are always encrypted on this device. Google sign-in only
              identifies the account; it never unlocks the diary or supplies the
              encryption key.
            </p>
          </div>
        </div>

        <div className="qp-cloud-tabs" role="tablist" aria-label="Cloud sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'account'}
            className={`qp-cloud-tab ${tab === 'account' ? 'is-active' : ''}`}
            onClick={() => switchTab('account')}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            <span>Account &amp; Sync</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'devices'}
            className={`qp-cloud-tab ${tab === 'devices' ? 'is-active' : ''}`}
            onClick={() => switchTab('devices')}
          >
            <Laptop size={14} aria-hidden="true" />
            <span>Devices</span>
            {devices.length > 0 && (
              <span className="qp-cloud-tab-count">{devices.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'conflicts'}
            className={`qp-cloud-tab ${tab === 'conflicts' ? 'is-active' : ''}`}
            onClick={() => switchTab('conflicts')}
          >
            <GitMerge size={14} aria-hidden="true" />
            <span>Conflicts</span>
            {conflicts.length > 0 && (
              <span className="qp-cloud-tab-count is-warn">{conflicts.length}</span>
            )}
          </button>
        </div>

        <div className="qp-cloud-body">
          {showMessage && (
            <p className="qp-cloud-alert" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{showMessage}</span>
            </p>
          )}
          {showNotice && (
            <p className="qp-cloud-notice" role="status">
              <Check size={15} aria-hidden="true" />
              <span>{showNotice}</span>
            </p>
          )}

          {tab === 'account' && (
            <div className="qp-cloud-panel">
              {!configured && (
                <section className="qp-cloud-section">
                  <h2>Cloud sync is not configured on this build</h2>
                  <p className="qp-cloud-desc">
                    The diary works fully offline. To enable encrypted multi-device
                    backup, set <code>VITE_SUPABASE_URL</code> and{' '}
                    <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> (or{' '}
                    <code>VITE_SUPABASE_ANON_KEY</code>), apply the migration in{' '}
                    <code>supabase/migrations/</code>, and enable the Google provider
                    in Supabase. See <code>docs/SUPABASE_SETUP.md</code>.
                  </p>
                </section>
              )}

              {configured && !authReady && (
                <p className="qp-cloud-desc">Checking your Google session…</p>
              )}

              {configured && authReady && (
                <>
                  <section className="qp-cloud-section">
                    <h2>Google account</h2>
                    {signedIn ? (
                      <div className="qp-cloud-account-row">
                        <div className="qp-cloud-account-info">
                          <strong>{sessionAccount.displayName}</strong>
                          <span>{sessionAccount.email}</span>
                        </div>
                        <button
                          type="button"
                          className="qp-cloud-btn"
                          onClick={() => actions.signOut()}
                          disabled={busy}
                        >
                          <LogOut size={14} aria-hidden="true" />
                          <span>Sign out</span>
                        </button>
                      </div>
                    ) : (
                      <>
                        <p className="qp-cloud-desc">
                          Sign in with Google to authorize encrypted backup. You can
                          stay signed in while the diary is locked.
                        </p>
                        <button
                          type="button"
                          className="qp-cloud-btn is-primary"
                          onClick={() => actions.signIn()}
                          disabled={busy}
                        >
                          <LogIn size={15} aria-hidden="true" />
                          <span>Sign in with Google</span>
                        </button>
                      </>
                    )}
                  </section>

                  {bindingMismatch && (
                    <section className="qp-cloud-section is-warning">
                      <h2>Different Google account</h2>
                      <p className="qp-cloud-desc">
                        This browser’s diary is bound to another Google account
                        ({binding.email || 'unknown email'}). Sign out and sign in
                        with the account that owns this diary. Nothing was uploaded
                        or overwritten.
                      </p>
                    </section>
                  )}

                  {signedIn && cloudState === 'locked' && (
                    <section className="qp-cloud-section">
                      <h2>Unlock the diary to continue</h2>
                      <p className="qp-cloud-desc">
                        Cloud sync is paused while the diary is locked because the
                        master key is not in memory. Unlock with your local passcode,
                        then return here.
                      </p>
                    </section>
                  )}

                  {signedIn && cloudState === 'enrollment-available' && (
                    <>
                      <section className="qp-cloud-section">
                        <h2>Choose how to enroll this device</h2>
                        <p className="qp-cloud-desc">
                          This browser has no diary yet. For your protection, an
                          existing encrypted diary is never overwritten — enroll
                          this device with a trusted device or your recovery key.
                        </p>
                      </section>

                      <section className="qp-cloud-section">
                        <div className="qp-cloud-section-head">
                          <h2>Option 1 · Pair with a trusted device</h2>
                          {!pairingSession && (
                            <button
                              type="button"
                              className="qp-cloud-btn is-primary"
                              onClick={handleGeneratePairing}
                              disabled={busy}
                            >
                              <QrCode size={15} aria-hidden="true" />
                              <span>Generate pairing code</span>
                            </button>
                          )}
                        </div>

                        {pairingSession && (
                          <div className="qp-cloud-pairing">
                            <canvas
                              ref={qrCanvasRef}
                              className="qp-cloud-qr"
                              aria-label="Pairing QR code"
                            />
                            <div className="qp-cloud-pairing-meta">
                              <p className="qp-cloud-desc">
                                On a trusted, unlocked device open{' '}
                                <strong>Cloud → Devices → Approve a device</strong>,
                                then scan this QR or paste the code below. Codes
                                expire shortly and work once.
                              </p>
                              <div className="qp-cloud-code-row">
                                <code className="qp-cloud-code">{pairingSession.code}</code>
                                <button
                                  type="button"
                                  className="qp-cloud-btn"
                                  onClick={handleCopyPairingCode}
                                >
                                  {pairCopied ? (
                                    <Check size={14} aria-hidden="true" />
                                  ) : (
                                    <Copy size={14} aria-hidden="true" />
                                  )}
                                  <span>{pairCopied ? 'Copied' : 'Copy'}</span>
                                </button>
                              </div>
                              <p className="qp-cloud-hint">
                                Expires {formatWhen(pairingSession.expiresAt)} ·{' '}
                                {pairingApproved
                                  ? 'Approved by trusted device'
                                  : 'Waiting for approval…'}
                              </p>
                            </div>
                          </div>
                        )}

                        {pairingSession && (
                          <form className="qp-cloud-form" onSubmit={handleCompletePairing}>
                            <label className="qp-cloud-field">
                              <span>New passcode for this device (min 6 characters)</span>
                              <input
                                type="password"
                                value={pairPass}
                                onChange={(e) => setPairPass(e.target.value)}
                                autoComplete="new-password"
                                minLength={6}
                                required
                              />
                            </label>
                            <label className="qp-cloud-field">
                              <span>Confirm passcode</span>
                              <input
                                type="password"
                                value={pairPassConfirm}
                                onChange={(e) => setPairPassConfirm(e.target.value)}
                                autoComplete="new-password"
                                required
                              />
                            </label>
                            <div className="qp-cloud-actions-row">
                              <button
                                type="submit"
                                className="qp-cloud-btn is-primary"
                                disabled={!pairingApproved || busy}
                              >
                                <KeyRound size={14} aria-hidden="true" />
                                <span>Finish enrollment</span>
                              </button>
                              <button
                                type="button"
                                className="qp-cloud-btn"
                                onClick={() => {
                                  actions.cancelPairing();
                                  setPairPass('');
                                  setPairPassConfirm('');
                                }}
                                disabled={busy}
                              >
                                Cancel
                              </button>
                            </div>
                            {!pairingApproved && (
                              <p className="qp-cloud-hint">
                                Finish becomes available once the trusted device approves
                                this code.
                              </p>
                            )}
                          </form>
                        )}
                      </section>

                      <section className="qp-cloud-section">
                        <h2>Option 2 · Recover with recovery key</h2>
                        <p className="qp-cloud-desc">
                          Enter the 32-character recovery key saved when you first
                          configured the diary. The key is used locally to unwrap the
                          cloud recovery envelope.
                        </p>
                        <form className="qp-cloud-form" onSubmit={handleRecover}>
                          <label className="qp-cloud-field">
                            <span>Recovery key</span>
                            <input
                              type="text"
                              value={recoveryInput}
                              onChange={(e) => setRecoveryInput(e.target.value)}
                              placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                              autoComplete="off"
                              autoCapitalize="characters"
                              spellCheck={false}
                              required
                            />
                          </label>
                          <label className="qp-cloud-field">
                            <span>New passcode for this device (min 6 characters)</span>
                            <input
                              type="password"
                              value={recoveryPass}
                              onChange={(e) => setRecoveryPass(e.target.value)}
                              autoComplete="new-password"
                              minLength={6}
                              required
                            />
                          </label>
                          <label className="qp-cloud-field">
                            <span>Confirm passcode</span>
                            <input
                              type="password"
                              value={recoveryPassConfirm}
                              onChange={(e) => setRecoveryPassConfirm(e.target.value)}
                              autoComplete="new-password"
                              required
                            />
                          </label>
                          <button
                            type="submit"
                            className="qp-cloud-btn is-primary"
                            disabled={busy}
                          >
                            <KeyRound size={14} aria-hidden="true" />
                            <span>Recover diary on this device</span>
                          </button>
                        </form>
                      </section>
                    </>
                  )}

                  {signedIn && cloudState === 'not-bound' && (
                    <section className="qp-cloud-section">
                      <h2>Enable encrypted cloud backup</h2>
                      <p className="qp-cloud-desc">
                        Binds this local diary to your Google account and uploads
                        only ciphertext. The first device publishes the
                        recovery-wrapped master key so you can enroll other devices
                        later. This never runs automatically.
                      </p>
                      <button
                        type="button"
                        className="qp-cloud-btn is-primary"
                        onClick={handleEnableCloud}
                        disabled={busy}
                      >
                        <Cloud size={15} aria-hidden="true" />
                        <span>{busy ? 'Preparing…' : 'Enable cloud backup'}</span>
                      </button>
                    </section>
                  )}

                  {signedIn &&
                    boundToCurrentUser &&
                    !['not-bound', 'enrollment-available', 'locked'].includes(
                      cloudState
                    ) && (
                      <section className="qp-cloud-section">
                        <div className="qp-cloud-section-head">
                          <h2>Sync status</h2>
                          <button
                            type="button"
                            className="qp-cloud-btn is-primary"
                            onClick={() => actions.syncNow()}
                            disabled={busy}
                          >
                            <RefreshCw size={14} aria-hidden="true" />
                            <span>{busy ? 'Syncing…' : 'Sync now'}</span>
                          </button>
                        </div>
                        <dl className="qp-cloud-facts">
                          <div>
                            <dt>Device</dt>
                            <dd>
                              {identity?.name || 'This browser'}{' '}
                              <span className="qp-cloud-mono">({shortId(identity?.id)})</span>
                            </dd>
                          </div>
                          <div>
                            <dt>Key epoch</dt>
                            <dd>{localEpoch}</dd>
                          </div>
                          <div>
                            <dt>State</dt>
                            <dd>{cloudStateText(cloudState)}</dd>
                          </div>
                        </dl>
                        {statusLines.length > 0 && (
                          <ul className="qp-cloud-status-list">
                            {statusLines.map((line) => (
                              <li key={line}>{line}</li>
                            ))}
                          </ul>
                        )}
                        {v1Count > 0 && (
                          <div className="qp-cloud-inline-callout">
                            <p className="qp-cloud-desc">
                              {v1Count} page{v1Count === 1 ? '' : 's'} still use the
                              legacy v1 format. Upgrade them to authenticated v2
                              before syncing.
                            </p>
                            <button
                              type="button"
                              className="qp-cloud-btn"
                              onClick={handleUpgrade}
                              disabled={busy}
                            >
                              <ShieldCheck size={14} aria-hidden="true" />
                              <span>Upgrade pages to v2</span>
                            </button>
                          </div>
                        )}
                      </section>
                    )}

                  {signedIn && cloudState === 'epoch-pending' && (
                    <section className="qp-cloud-section is-warning">
                      <h2>Publishing rotated master key</h2>
                      <p className="qp-cloud-desc">
                        A local master-key rotation (epoch {pendingPublish?.keyEpoch ?? localEpoch})
                        has not reached the cloud yet. Sync retries automatically;
                        other devices stay on the previous key until it succeeds.
                      </p>
                    </section>
                  )}

                  {signedIn && cloudState === 'rekey-required' && (
                    <section className="qp-cloud-section is-warning">
                      <h2>Re-enrollment required</h2>
                      <p className="qp-cloud-desc">
                        Another device rotated the diary’s master key. Your existing
                        pages remain readable offline on this device, but new cloud
                        pages use a newer key that this device does not hold. To
                        sync again, erase this browser’s diary in Security and
                        re-enroll with a pairing code or the new recovery key.
                      </p>
                    </section>
                  )}

                  {signedIn && cloudState === 'revoked' && (
                    <section className="qp-cloud-section is-warning">
                      <h2>Device revoked</h2>
                      <p className="qp-cloud-desc">
                        This device was revoked from another device or from here.
                        Cloud sync is blocked. Local pages remain readable; if this
                        device was lost or compromised, rotate the master key on a
                        trusted device and erase this device when recovered.
                      </p>
                    </section>
                  )}

                  {signedIn && cloudState === 'migration-required' && (
                    <section className="qp-cloud-section is-warning">
                      <h2>Upgrade pages before syncing</h2>
                      <p className="qp-cloud-desc">
                        {v1Count} page{v1Count === 1 ? '' : 's'} use the legacy v1
                        format. Sync is blocked until they are upgraded to the
                        authenticated v2 format.
                      </p>
                      <button
                        type="button"
                        className="qp-cloud-btn is-primary"
                        onClick={handleUpgrade}
                        disabled={busy}
                      >
                        <ShieldCheck size={14} aria-hidden="true" />
                        <span>Upgrade pages to v2</span>
                      </button>
                    </section>
                  )}

                  {!signedIn && (
                    <p className="qp-cloud-hint">
                      Local writing, saving and backups work without any account.
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          {tab === 'devices' && (
            <div className="qp-cloud-panel">
              {!configured ? (
                <p className="qp-cloud-desc">Configure Supabase to manage devices.</p>
              ) : !signedIn ? (
                <p className="qp-cloud-desc">
                  Sign in with Google on the Account &amp; Sync tab to view and manage
                  enrolled devices.
                </p>
              ) : (
                <>
                  <section className="qp-cloud-section">
                    <div className="qp-cloud-section-head">
                      <h2>Enrolled devices</h2>
                      <button
                        type="button"
                        className="qp-cloud-btn"
                        onClick={() => actions.refreshDevices()}
                        disabled={busy}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                        <span>Refresh</span>
                      </button>
                    </div>
                    {devices.length === 0 ? (
                      <p className="qp-cloud-desc">
                        No devices listed yet. Enable cloud backup on this device or
                        press Refresh.
                      </p>
                    ) : (
                      <ul className="qp-cloud-device-list">
                        {devices.map((device) => {
                          const Icon = deviceIcon(device.platform);
                          const isThis = device.id === identity?.id;
                          const revoked = device.status === 'revoked';
                          return (
                            <li
                              key={device.id}
                              className={`qp-cloud-device ${revoked ? 'is-revoked' : ''}`}
                            >
                              <div className="qp-cloud-device-main">
                                <Icon size={16} aria-hidden="true" />
                                <div className="qp-cloud-device-text">
                                  {renameId === device.id ? (
                                    <div className="qp-cloud-rename-row">
                                      <input
                                        type="text"
                                        value={renameValue}
                                        onChange={(e) => setRenameValue(e.target.value)}
                                        maxLength={80}
                                        aria-label="Device name"
                                      />
                                      <button
                                        type="button"
                                        className="qp-cloud-btn is-primary"
                                        onClick={() => handleRenameSave(device.id)}
                                        disabled={busy || !renameValue.trim()}
                                      >
                                        Save
                                      </button>
                                      <button
                                        type="button"
                                        className="qp-cloud-btn"
                                        onClick={() => {
                                          setRenameId(null);
                                          setRenameValue('');
                                        }}
                                        disabled={busy}
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  ) : (
                                    <strong>
                                      {device.name || 'Browser device'}
                                      {isThis && (
                                        <span className="qp-cloud-pill">This device</span>
                                      )}
                                      {revoked && (
                                        <span className="qp-cloud-pill is-warn">Revoked</span>
                                      )}
                                    </strong>
                                  )}
                                  <span className="qp-cloud-device-meta">
                                    {device.platform || 'web'} · key epoch{' '}
                                    {device.keyEpoch ?? 0} · last sync{' '}
                                    {formatWhen(device.lastSyncAt)} ·{' '}
                                    <span className="qp-cloud-mono">{shortId(device.id)}</span>
                                  </span>
                                </div>
                              </div>

                              <div className="qp-cloud-device-actions">
                                {!revoked && renameId !== device.id && (
                                  <button
                                    type="button"
                                    className="qp-cloud-btn is-small"
                                    onClick={() => {
                                      setRenameId(device.id);
                                      setRenameValue(device.name || '');
                                      setConfirmRevokeId(null);
                                    }}
                                    disabled={busy}
                                    aria-label={`Rename ${device.name || 'device'}`}
                                  >
                                    <Pencil size={13} aria-hidden="true" />
                                    <span>Rename</span>
                                  </button>
                                )}
                                {!revoked && !isThis && confirmRevokeId !== device.id && (
                                  <button
                                    type="button"
                                    className="qp-cloud-btn is-small is-danger"
                                    onClick={() => {
                                      setConfirmRevokeId(device.id);
                                      setRenameId(null);
                                    }}
                                    disabled={busy}
                                  >
                                    <Trash2 size={13} aria-hidden="true" />
                                    <span>Revoke</span>
                                  </button>
                                )}
                                {!revoked && !isThis && confirmRevokeId === device.id && (
                                  <span className="qp-cloud-confirm-row">
                                    <span className="qp-cloud-hint">Revoke access?</span>
                                    <button
                                      type="button"
                                      className="qp-cloud-btn is-small is-danger"
                                      onClick={() => handleRevoke(device.id)}
                                      disabled={busy}
                                    >
                                      Confirm revoke
                                    </button>
                                    <button
                                      type="button"
                                      className="qp-cloud-btn is-small"
                                      onClick={() => setConfirmRevokeId(null)}
                                      disabled={busy}
                                    >
                                      Cancel
                                    </button>
                                  </span>
                                )}
                                {revoked && (
                                  <button
                                    type="button"
                                    className="qp-cloud-btn is-small"
                                    onClick={() => handleRemove(device.id)}
                                    disabled={busy}
                                  >
                                    Remove
                                  </button>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <p className="qp-cloud-hint">
                      Revoking blocks the device from syncing. If a device was lost or
                      stolen, also rotate the master key in Security → Keys &amp; Cloud
                      so future pages use a key it does not have. A revoked device can
                      be removed only if it never synced or received a key envelope;
                      devices with cryptographic history stay listed as revoked.
                    </p>
                  </section>

                  <section className="qp-cloud-section">
                    <h2>Approve a new device</h2>
                    {canApproveFromThisDevice ? (
                      <form className="qp-cloud-form" onSubmit={handleApprove}>
                        <p className="qp-cloud-desc">
                          Enter or scan the pairing code shown on the new device. You
                          must enter this device’s passcode to release the master key;
                          it is wrapped only to the new device’s ephemeral key.
                        </p>
                        <label className="qp-cloud-field">
                          <span>Pairing code from the new device</span>
                          <textarea
                            rows={3}
                            value={pairCode}
                            onChange={(e) => setPairCode(e.target.value)}
                            placeholder="QP-PAIR-…"
                            spellCheck={false}
                            autoComplete="off"
                          />
                        </label>
                        <div className="qp-cloud-actions-row">
                          {!scanning ? (
                            <button
                              type="button"
                              className="qp-cloud-btn"
                              onClick={startCameraScan}
                              disabled={busy}
                            >
                              <Camera size={14} aria-hidden="true" />
                              <span>Scan QR with camera</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="qp-cloud-btn"
                              onClick={stopCameraScan}
                            >
                              <X size={14} aria-hidden="true" />
                              <span>Stop camera</span>
                            </button>
                          )}
                        </div>
                        {scanning && (
                          <div className="qp-cloud-scanner">
                            <video
                              ref={videoRef}
                              className="qp-cloud-video"
                              muted
                              playsInline
                              aria-label="Camera preview for QR scanning"
                            />
                            <p className="qp-cloud-hint">
                              Point the camera at the QR code on the new device.
                            </p>
                          </div>
                        )}
                        {scanError && (
                          <p className="qp-cloud-hint is-warn">{scanError}</p>
                        )}
                        <label className="qp-cloud-field">
                          <span>This device’s passcode</span>
                          <input
                            type="password"
                            value={approvePass}
                            onChange={(e) => setApprovePass(e.target.value)}
                            autoComplete="current-password"
                          />
                        </label>
                        <button
                          type="submit"
                          className="qp-cloud-btn is-primary"
                          disabled={busy}
                        >
                          <KeyRound size={14} aria-hidden="true" />
                          <span>{busy ? 'Approving…' : 'Approve device'}</span>
                        </button>
                      </form>
                    ) : (
                      <p className="qp-cloud-desc">
                        {cloudState === 'locked'
                          ? 'Unlock this diary first to approve another device.'
                          : !boundToCurrentUser
                          ? 'Enable cloud backup on this device before approving another device.'
                          : 'Sign in with Google to approve another device.'}
                      </p>
                    )}
                  </section>
                </>
              )}
            </div>
          )}

          {tab === 'conflicts' && (
            <div className="qp-cloud-panel">
              {conflicts.length === 0 ? (
                <div className="qp-cloud-empty">
                  <GitMerge size={22} aria-hidden="true" />
                  <p>
                    No conflicts. When two devices edit the same page offline, both
                    versions are kept and surfaced here — nothing is overwritten
                    automatically.
                  </p>
                </div>
              ) : (
                <>
                  <p className="qp-cloud-desc">
                    These pages have diverging encrypted revisions. Review each one
                    and choose which version to keep, or merge them by hand.
                  </p>
                  <ul className="qp-cloud-conflict-list">
                    {conflicts.map((conflict) => {
                      const active = selectedConflictId === conflict.recordId;
                      return (
                        <li
                          key={conflict.recordId}
                          className={`qp-cloud-conflict-item ${active ? 'is-active' : ''}`}
                        >
                          <div className="qp-cloud-conflict-summary">
                            <strong>
                              Page {shortId(conflict.recordId)}
                            </strong>
                            <span className="qp-cloud-device-meta">
                              {(conflict.remoteHeads || []).length} cloud version
                              {(conflict.remoteHeads || []).length === 1 ? '' : 's'} ·
                              detected {formatWhen(conflict.detectedAt)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="qp-cloud-btn is-small"
                            onClick={() =>
                              active && conflictDetail
                                ? closeConflictDetail()
                                : loadConflictDetail(conflict.recordId)
                            }
                            disabled={busyOrNot}
                          >
                            {active && conflictDetail ? 'Close' : 'Review'}
                          </button>
                        </li>
                      );
                    })}
                  </ul>

                  {selectedConflictId && (
                    <section className="qp-cloud-conflict-detail">
                      {conflictLoading && (
                        <p className="qp-cloud-desc">Decrypting both versions locally…</p>
                      )}
                      {conflictError && (
                        <p className="qp-cloud-alert" role="alert">
                          <AlertTriangle size={15} aria-hidden="true" />
                          <span>{conflictError}</span>
                        </p>
                      )}
                      {conflictDetail && (
                        <>
                          {conflictDetail.remotes?.length > 1 && (
                            <fieldset className="qp-cloud-remote-picker">
                              <legend>Cloud versions (choose the one to compare/use)</legend>
                              {conflictDetail.remotes.map((remote, idx) => (
                                <label key={remote.revisionId}>
                                  <input
                                    type="radio"
                                    name="remote-head"
                                    checked={chosenRemoteId === remote.revisionId}
                                    onChange={() => {
                                      setChosenRemoteId(remote.revisionId);
                                      setMergeForm((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              content: remote.record?.content ?? prev.content,
                                              title: remote.record?.title ?? prev.title,
                                            }
                                          : prev
                                      );
                                    }}
                                  />
                                  <span>
                                    Version {idx + 1} · seq {remote.seq ?? '?'} ·{' '}
                                    {formatWhen(
                                      remote.clientCreatedAt
                                        ? Date.parse(remote.clientCreatedAt)
                                        : null
                                    )}
                                    {remote.isDeleted ? ' · deleted' : ''}
                                  </span>
                                </label>
                              ))}
                            </fieldset>
                          )}

                          <div className="qp-cloud-compare">
                            <div className="qp-cloud-version">
                              <h3>
                                This device
                                {conflictDetail.local?.deleted ? ' (deleted)' : ''}
                              </h3>
                              {conflictDetail.local?.deleted ? (
                                <p className="qp-cloud-hint">
                                  The page was deleted on this device.
                                </p>
                              ) : (
                                <>
                                  <p className="qp-cloud-version-title">
                                    {conflictDetail.local?.title || 'Untitled page'}
                                  </p>
                                  <pre className="qp-cloud-version-text">
                                    {conflictDetail.local?.content || '(empty)'}
                                  </pre>
                                </>
                              )}
                            </div>
                            <div className="qp-cloud-version">
                              <h3>
                                Cloud version
                                {chosenRemote?.isDeleted ? ' (deleted)' : ''}
                              </h3>
                              {!chosenRemote || chosenRemote.undecryptable ? (
                                <p className="qp-cloud-hint">
                                  This cloud revision could not be decrypted with the
                                  current key.
                                </p>
                              ) : chosenRemote.isDeleted ? (
                                <p className="qp-cloud-hint">
                                  The page was deleted on another device.
                                </p>
                              ) : (
                                <>
                                  <p className="qp-cloud-version-title">
                                    {chosenRemote.record?.title || 'Untitled page'}
                                  </p>
                                  <pre className="qp-cloud-version-text">
                                    {chosenRemote.record?.content || '(empty)'}
                                  </pre>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="qp-cloud-actions-row">
                            <button
                              type="button"
                              className="qp-cloud-btn is-primary"
                              onClick={() => handleResolve('keep-local')}
                              disabled={busyOrNot || chosenRemote?.undecryptable}
                            >
                              {conflictDetail.local?.deleted
                                ? 'Keep deletion'
                                : 'Keep this device’s version'}
                            </button>
                            <button
                              type="button"
                              className="qp-cloud-btn"
                              onClick={() => handleResolve('keep-remote')}
                              disabled={
                                busyOrNot || !chosenRemote || chosenRemote.undecryptable
                              }
                            >
                              {chosenRemote?.isDeleted
                                ? 'Accept cloud deletion'
                                : 'Keep cloud version'}
                            </button>
                          </div>

                          {mergeForm &&
                            !conflictDetail.local?.deleted &&
                            !chosenRemote?.isDeleted && (
                              <form
                                className="qp-cloud-merge-form"
                                onSubmit={handleMergeSubmit}
                              >
                                <h3>Or merge by hand</h3>
                                <p className="qp-cloud-hint">
                                  The merged text becomes a new revision that both
                                  devices will adopt.
                                </p>
                                <label className="qp-cloud-field">
                                  <span>Title</span>
                                  <input
                                    type="text"
                                    value={mergeForm.title}
                                    onChange={(e) =>
                                      setMergeForm((prev) => ({
                                        ...prev,
                                        title: e.target.value,
                                      }))
                                    }
                                  />
                                </label>
                                <label className="qp-cloud-field">
                                  <span>Content</span>
                                  <textarea
                                    rows={7}
                                    value={mergeForm.content}
                                    onChange={(e) =>
                                      setMergeForm((prev) => ({
                                        ...prev,
                                        content: e.target.value,
                                      }))
                                    }
                                  />
                                </label>
                                <div className="qp-cloud-merge-row">
                                  <label className="qp-cloud-field">
                                    <span>Page date</span>
                                    <input
                                      type="date"
                                      value={mergeForm.entryDate}
                                      onChange={(e) =>
                                        setMergeForm((prev) => ({
                                          ...prev,
                                          entryDate: e.target.value,
                                        }))
                                      }
                                    />
                                  </label>
                                  <label className="qp-cloud-field">
                                    <span>Accent</span>
                                    <select
                                      value={mergeForm.botanicalAccent}
                                      onChange={(e) =>
                                        setMergeForm((prev) => ({
                                          ...prev,
                                          botanicalAccent: e.target.value,
                                        }))
                                      }
                                    >
                                      <option value="fern">Fern</option>
                                      <option value="lavender">Lavender</option>
                                      <option value="rose">Rose</option>
                                      <option value="ginkgo">Ginkgo</option>
                                      <option value="none">None</option>
                                    </select>
                                  </label>
                                </div>
                                <label className="qp-cloud-check">
                                  <input
                                    type="checkbox"
                                    checked={mergeForm.isBookmarked}
                                    onChange={(e) =>
                                      setMergeForm((prev) => ({
                                        ...prev,
                                        isBookmarked: e.target.checked,
                                      }))
                                    }
                                  />
                                  <span>Bookmark merged page</span>
                                </label>
                                <div className="qp-cloud-actions-row">
                                  <button
                                    type="submit"
                                    className="qp-cloud-btn is-primary"
                                    disabled={busyOrNot}
                                  >
                                    <GitMerge size={14} aria-hidden="true" />
                                    <span>Save merged page</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="qp-cloud-btn"
                                    onClick={() =>
                                      setMergeForm((prev) => ({
                                        ...prev,
                                        content:
                                          chosenRemote?.record?.content ?? prev.content,
                                        title:
                                          chosenRemote?.record?.title ?? prev.title,
                                      }))
                                    }
                                    disabled={!chosenRemote?.record}
                                  >
                                    Start from cloud text
                                  </button>
                                </div>
                              </form>
                            )}
                        </>
                      )}
                    </section>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <footer className="qp-cloud-footer">
          <CloudOff size={13} aria-hidden="true" />
          <span>
            Plaintext pages, titles, passcodes, recovery keys and master keys never
            leave this device. Only end-to-end encrypted envelopes are uploaded.
          </span>
        </footer>
      </div>
    </dialog>
  );
}
