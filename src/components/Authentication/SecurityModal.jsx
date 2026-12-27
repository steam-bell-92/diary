import { useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  Download,
  KeyRound,
  RefreshCw,
  Shield,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { INACTIVITY_OPTIONS } from '../../hooks/useDiary';
import { exportEncryptedBackup } from '../../services/backupService';
import './SecurityModal.css';

export default function SecurityModal({
  isOpen,
  inactivityMinutes,
  lockOnTabHide,
  onClose,
  onChangePasscode,
  onRotateRecoveryKey,
  onUpdateInactivityMinutes,
  onToggleLockOnTabHide,
  onEraseDiary,
  v1Count = 0,
  localEpoch = 0,
  onUpgradeToV2,
  onRotateMasterKey,
}) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const [tab, setTab] = useState('passcode'); // 'passcode' | 'recovery' | 'backup' | 'keys'

  // Passcode change state
  const [currentPass, setCurrentPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');

  // Recovery rotation state
  const [rotatePass, setRotatePass] = useState('');
  const [rotatedKey, setRotatedKey] = useState('');
  const [copied, setCopied] = useState(false);

  // Master-key rotation state
  const [masterPass, setMasterPass] = useState('');
  const [masterRecoveryInput, setMasterRecoveryInput] = useState('');
  const [generateNewRecovery, setGenerateNewRecovery] = useState(false);
  const [newRecoveryKey, setNewRecoveryKey] = useState('');
  const [copiedNewRecovery, setCopiedNewRecovery] = useState(false);

  // Erase state
  const [eraseAck, setEraseAck] = useState(false);

  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen && !dialog.open) {
      setTab('passcode');
      setCurrentPass('');
      setNewPass('');
      setConfirmPass('');
      setRotatePass('');
      setRotatedKey('');
      setMasterPass('');
      setMasterRecoveryInput('');
      setGenerateNewRecovery(false);
      setNewRecoveryKey('');
      setCopiedNewRecovery(false);
      setEraseAck(false);
      setStatusMsg('');
      setErrorMsg('');
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  const handleCancel = (e) => {
    e.preventDefault();
    onClose();
  };

  const switchTab = (nextTab) => {
    setTab(nextTab);
    setStatusMsg('');
    setErrorMsg('');
  };

  const handlePasscodeSubmit = async (e) => {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');

    if (newPass !== confirmPass) {
      setErrorMsg('The new passcodes do not match.');
      return;
    }

    setBusy(true);
    try {
      const res = await onChangePasscode(currentPass, newPass);
      if (!res.ok) {
        setErrorMsg(res.error || 'Could not update passcode.');
        return;
      }
      setCurrentPass('');
      setNewPass('');
      setConfirmPass('');
      setStatusMsg('Passcode updated. All entries remain encrypted and intact.');
    } finally {
      setBusy(false);
    }
  };

  const handleRotateSubmit = async (e) => {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    setBusy(true);
    try {
      const res = await onRotateRecoveryKey(rotatePass);
      if (!res.ok) {
        setErrorMsg(res.error || 'Could not rotate recovery key.');
        return;
      }
      setRotatePass('');
      setRotatedKey(res.recoveryKey);
      setStatusMsg('A new recovery key has been generated. Previous recovery keys are now invalid.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyRotated = async () => {
    if (!rotatedKey) return;
    try {
      await navigator.clipboard.writeText(rotatedKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setErrorMsg('Unable to copy automatically. Please download or write it down.');
    }
  };

  const handleDownloadRotated = () => {
    if (!rotatedKey) return;
    const text = [
      'THE QUIET PAGES — ROTATED RECOVERY KEY',
      '=======================================',
      '',
      `Recovery Key: ${rotatedKey}`,
      '',
      'Previous recovery keys are no longer valid.',
    ].join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'the-quiet-pages-recovery-key.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleUpgradeV2 = async () => {
    setStatusMsg('');
    setErrorMsg('');
    if (typeof onUpgradeToV2 !== 'function') {
      setErrorMsg('Encryption upgrade is not available right now.');
      return;
    }
    setBusy(true);
    try {
      const res = await onUpgradeToV2();
      if (!res?.ok) {
        setErrorMsg(res?.error || 'Unable to upgrade pages to v2.');
        return;
      }
      setStatusMsg(
        res.converted > 0
          ? `Upgraded ${res.converted} encrypted page${res.converted === 1 ? '' : 's'} to the authenticated v2 format.`
          : 'All pages already use the authenticated v2 format.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRotateMasterSubmit = async (e) => {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    if (typeof onRotateMasterKey !== 'function') {
      setErrorMsg('Master-key rotation is not available right now.');
      return;
    }
    setBusy(true);
    try {
      const res = await onRotateMasterKey({
        currentPasscode: masterPass,
        currentRecoveryKey: generateNewRecovery ? null : masterRecoveryInput,
        generateNewRecoveryKey: generateNewRecovery,
      });
      if (!res?.ok) {
        setErrorMsg(res?.error || 'Could not rotate the master key.');
        return;
      }
      setMasterPass('');
      setMasterRecoveryInput('');
      if (res.generatedNewRecoveryKey && res.recoveryKey) {
        setNewRecoveryKey(res.recoveryKey);
        setStatusMsg(
          'Master key rotated and every page re-encrypted. Save this new recovery key — the old one no longer works.'
        );
      } else {
        setNewRecoveryKey('');
        setStatusMsg(
          'Master key rotated and every page re-encrypted. Your existing recovery key remains valid.'
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCopyNewRecovery = async () => {
    if (!newRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(newRecoveryKey);
      setCopiedNewRecovery(true);
      window.setTimeout(() => setCopiedNewRecovery(false), 2500);
    } catch {
      setErrorMsg('Unable to copy automatically. Please download or write it down.');
    }
  };

  const handleDownloadNewRecovery = () => {
    if (!newRecoveryKey) return;
    const text = [
      'THE QUIET PAGES — NEW RECOVERY KEY',
      '==================================',
      '',
      `Recovery Key: ${newRecoveryKey}`,
      '',
      'This key was generated during master-key rotation.',
      'Previous recovery keys are no longer valid.',
    ].join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'the-quiet-pages-recovery-key.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportBackup = async () => {
    setStatusMsg('');
    setErrorMsg('');
    setBusy(true);
    try {
      const backup = await exportEncryptedBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quiet-pages-backup-${new Date().toISOString().slice(0, 10)}.qpages.json`;
      a.click();
      URL.revokeObjectURL(url);
      setStatusMsg(
        `Exported ${backup.entries.length} encrypted ${
          backup.entries.length === 1 ? 'entry' : 'entries'
        }.`
      );
    } catch (err) {
      setErrorMsg(err?.message || 'Unable to export encrypted backup.');
    } finally {
      setBusy(false);
    }
  };

  const handleErase = async (e) => {
    e.preventDefault();
    if (!eraseAck) return;
    setBusy(true);
    try {
      onClose();
      await onEraseDiary();
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="qp-sec-dialog"
      aria-labelledby={titleId}
      onCancel={handleCancel}
    >
      <div className="qp-sec-card">
        <header className="qp-sec-header">
          <div className="qp-sec-title-wrap">
            <Shield size={18} aria-hidden="true" />
            <h1 id={titleId} className="qp-sec-title">
              Seal &amp; Sanctuary
            </h1>
          </div>
          <button
            type="button"
            className="qp-sec-close"
            onClick={onClose}
            aria-label="Close security settings"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="qp-sec-tabs" role="tablist" aria-label="Security sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'passcode'}
            className={`qp-sec-tab ${tab === 'passcode' ? 'is-active' : ''}`}
            onClick={() => switchTab('passcode')}
          >
            <KeyRound size={14} aria-hidden="true" />
            <span>Passcode</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'recovery'}
            className={`qp-sec-tab ${tab === 'recovery' ? 'is-active' : ''}`}
            onClick={() => switchTab('recovery')}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>Recovery Key</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'backup'}
            className={`qp-sec-tab ${tab === 'backup' ? 'is-active' : ''}`}
            onClick={() => switchTab('backup')}
          >
            <Download size={14} aria-hidden="true" />
            <span>Backup &amp; Lock</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'keys'}
            className={`qp-sec-tab ${tab === 'keys' ? 'is-active' : ''}`}
            onClick={() => switchTab('keys')}
          >
            <Cloud size={14} aria-hidden="true" />
            <span>Keys &amp; Cloud</span>
          </button>
        </div>

        <div className="qp-sec-body">
          {tab === 'passcode' && (
            <form onSubmit={handlePasscodeSubmit} className="qp-sec-form">
              <p className="qp-sec-desc">
                Rewraps your master encryption key under a new passcode without
                altering any diary entries.
              </p>

              <label className="qp-sec-field">
                <span>Current passcode</span>
                <input
                  type="password"
                  value={currentPass}
                  onChange={(e) => setCurrentPass(e.target.value)}
                  autoComplete="current-password"
                  required
                />
              </label>

              <label className="qp-sec-field">
                <span>New passcode (min 6 characters)</span>
                <input
                  type="password"
                  value={newPass}
                  onChange={(e) => setNewPass(e.target.value)}
                  autoComplete="new-password"
                  minLength={6}
                  required
                />
              </label>

              <label className="qp-sec-field">
                <span>Confirm new passcode</span>
                <input
                  type="password"
                  value={confirmPass}
                  onChange={(e) => setConfirmPass(e.target.value)}
                  autoComplete="new-password"
                  required
                />
              </label>

              <button type="submit" className="qp-sec-primary-btn" disabled={busy}>
                {busy ? 'Updating…' : 'Update Passcode'}
              </button>
            </form>
          )}

          {tab === 'recovery' && (
            <div className="qp-sec-form">
              <p className="qp-sec-desc">
                Generate a fresh 32-character recovery key and invalidate any
                previous recovery key.
              </p>

              <form onSubmit={handleRotateSubmit} className="qp-sec-form">
                <label className="qp-sec-field">
                  <span>Confirm current passcode</span>
                  <input
                    type="password"
                    value={rotatePass}
                    onChange={(e) => setRotatePass(e.target.value)}
                    autoComplete="current-password"
                    required
                  />
                </label>

                <button type="submit" className="qp-sec-primary-btn" disabled={busy}>
                  {busy ? 'Rotating…' : 'Rotate Recovery Key'}
                </button>
              </form>

              {rotatedKey && (
                <div className="qp-recovery-box">
                  <code className="qp-recovery-code">{rotatedKey}</code>
                  <div className="qp-recovery-btn-row">
                    <button
                      type="button"
                      className="qp-recovery-action-btn"
                      onClick={handleCopyRotated}
                    >
                      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      <span>{copied ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      className="qp-recovery-action-btn"
                      onClick={handleDownloadRotated}
                    >
                      <Download size={14} aria-hidden="true" />
                      <span>Download .txt</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'backup' && (
            <div className="qp-sec-form">
              <div className="qp-sec-section">
                <h2>Encrypted Backup</h2>
                <p className="qp-sec-desc">
                  Exports your encrypted entries and wrapped key metadata as{' '}
                  <code>.qpages.json</code>. Plaintext is never exported.
                </p>
                <button
                  type="button"
                  className="qp-sec-primary-btn"
                  onClick={handleExportBackup}
                  disabled={busy}
                >
                  <Download size={15} aria-hidden="true" />
                  <span>Export Encrypted Backup</span>
                </button>
              </div>

              <div className="qp-sec-section">
                <h2>Session Protection</h2>
                <label className="qp-sec-field">
                  <span>Auto-lock after inactivity</span>
                  <select
                    value={inactivityMinutes}
                    onChange={(e) => onUpdateInactivityMinutes(e.target.value)}
                  >
                    {INACTIVITY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.value === 0 ? 'Never' : opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="qp-lock-checkbox-row">
                  <input
                    type="checkbox"
                    checked={lockOnTabHide}
                    onChange={onToggleLockOnTabHide}
                  />
                  <span>Seal diary automatically when switching browser tabs</span>
                </label>
              </div>

              <form onSubmit={handleErase} className="qp-sec-section qp-sec-danger-zone">
                <h2>Erase Diary</h2>
                <p className="qp-sec-desc">
                  Permanently delete all encrypted entries and keys from this browser.
                </p>
                <label className="qp-lock-checkbox-row">
                  <input
                    type="checkbox"
                    checked={eraseAck}
                    onChange={(e) => setEraseAck(e.target.checked)}
                  />
                  <span>I understand this cannot be undone.</span>
                </label>
                <button
                  type="submit"
                  className="qp-btn-danger"
                  disabled={!eraseAck || busy}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>Erase Everything</span>
                </button>
              </form>
            </div>
          )}

          {tab === 'keys' && (
            <div className="qp-sec-form">
              <div className="qp-sec-section">
                <h2>Page Encryption</h2>
                <p className="qp-sec-desc">
                  Legacy v1 pages are encrypted without per-page authenticated
                  metadata. Cloud sync requires authenticated v2 pages; upgrading
                  keeps your passcode, recovery key and page content unchanged.
                </p>
                {v1Count > 0 ? (
                  <>
                    <p className="qp-lock-error" role="status">
                      {v1Count} page{v1Count === 1 ? '' : 's'} still use the legacy
                      v1 format. Upgrade before enabling cloud sync.
                    </p>
                    <button
                      type="button"
                      className="qp-sec-primary-btn"
                      onClick={handleUpgradeV2}
                      disabled={busy}
                    >
                      <ShieldCheck size={15} aria-hidden="true" />
                      <span>{busy ? 'Upgrading…' : 'Upgrade Pages to v2'}</span>
                    </button>
                  </>
                ) : (
                  <p className="qp-sec-status" role="status">
                    All pages use authenticated v2 encryption · key epoch{' '}
                    {localEpoch}.
                  </p>
                )}
              </div>

              <div className="qp-sec-section">
                <h2>Rotate Master Key</h2>
                <p className="qp-sec-desc">
                  Generates a brand-new 256-bit master key, re-encrypts every page
                  atomically and advances the cloud key epoch. Other devices will
                  need to pair again or recover using your recovery key, and a
                  revoked or stolen device can no longer decrypt pages uploaded
                  after rotation.
                </p>
                <form onSubmit={handleRotateMasterSubmit} className="qp-sec-form">
                  <label className="qp-sec-field">
                    <span>Current passcode</span>
                    <input
                      type="password"
                      value={masterPass}
                      onChange={(e) => setMasterPass(e.target.value)}
                      autoComplete="current-password"
                      required
                    />
                  </label>

                  <label className="qp-lock-checkbox-row">
                    <input
                      type="checkbox"
                      checked={generateNewRecovery}
                      onChange={(e) => setGenerateNewRecovery(e.target.checked)}
                    />
                    <span>
                      Generate a new recovery key (the old recovery key becomes
                      invalid)
                    </span>
                  </label>

                  {!generateNewRecovery && (
                    <label className="qp-sec-field">
                      <span>Current recovery key</span>
                      <input
                        type="text"
                        value={masterRecoveryInput}
                        onChange={(e) => setMasterRecoveryInput(e.target.value)}
                        placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        required
                      />
                    </label>
                  )}

                  <button
                    type="submit"
                    className="qp-sec-primary-btn"
                    disabled={busy}
                  >
                    <KeyRound size={15} aria-hidden="true" />
                    <span>{busy ? 'Rotating…' : 'Rotate Master Key'}</span>
                  </button>
                </form>

                {newRecoveryKey && (
                  <div className="qp-recovery-box">
                    <code className="qp-recovery-code">{newRecoveryKey}</code>
                    <div className="qp-recovery-btn-row">
                      <button
                        type="button"
                        className="qp-recovery-action-btn"
                        onClick={handleCopyNewRecovery}
                      >
                        {copiedNewRecovery ? (
                          <Check size={14} aria-hidden="true" />
                        ) : (
                          <Copy size={14} aria-hidden="true" />
                        )}
                        <span>{copiedNewRecovery ? 'Copied' : 'Copy'}</span>
                      </button>
                      <button
                        type="button"
                        className="qp-recovery-action-btn"
                        onClick={handleDownloadNewRecovery}
                      >
                        <Download size={14} aria-hidden="true" />
                        <span>Download .txt</span>
                      </button>
                    </div>
                  </div>
                )}

              </div>
            </div>
          )}

          {statusMsg && (
            <p className="qp-sec-status" role="status">
              {statusMsg}
            </p>
          )}
          {errorMsg && (
            <p className="qp-lock-error" role="alert">
              {errorMsg}
            </p>
          )}

          <p className="qp-sec-note">
            Browser security note: client-side rate limiting deters casual attempts
            only, and JavaScript cannot guarantee zeroing all memory copies after
            locking.
          </p>
        </div>
      </div>
    </dialog>
  );
}
