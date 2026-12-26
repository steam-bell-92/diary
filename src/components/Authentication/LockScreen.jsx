import { useState, useEffect, useRef, useId } from 'react';
import {
  Eye,
  EyeOff,
  KeyRound,
  X,
  Copy,
  Check,
  Download,
  ShieldAlert,
  RotateCcw,
  Upload,
} from 'lucide-react';
import {
  validateEncryptedBackup,
  restoreEncryptedBackup,
} from '../../services/backupService';
import './LockScreen.css';

export default function LockScreen({
  isOpen,
  webCryptoSupported,
  hasPasscode,
  pendingRecoveryKey,
  lockedUntil,
  onSetupPasscode,
  onConfirmRecoverySaved,
  onUnlockPasscode,
  onRecoverDiary,
  onEraseDiary,
  onBackupRestored,
  onCancel,
}) {
  const dialogRef = useRef(null);
  const inputRef = useRef(null);

  const [mode, setMode] = useState('auth'); // 'auth' | 'recover' | 'erase' | 'restore'
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [recoveryInput, setRecoveryInput] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [eraseAck, setEraseAck] = useState(false);
  const [backupPreview, setBackupPreview] = useState(null);
  const [backupData, setBackupData] = useState(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const titleId = useId();
  const inputId = useId();
  const confirmId = useId();
  const recoveryId = useId();
  const hintId = useId();

  // Live countdown when rate-limited
  useEffect(() => {
    if (!lockedUntil || lockedUntil <= Date.now()) return undefined;
    setNowMs(Date.now());
    const interval = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= lockedUntil) {
        window.clearInterval(interval);
      }
    }, 500);
    return () => window.clearInterval(interval);
  }, [lockedUntil]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen && !dialog.open) {
      setMode('auth');
      setPasscode('');
      setConfirmPasscode('');
      setRecoveryInput('');
      setShowPasscode(false);
      setSavedConfirmed(false);
      setCopied(false);
      setEraseAck(false);
      setBackupPreview(null);
      setBackupData(null);
      setError('');
      dialog.showModal();
      window.setTimeout(() => {
        inputRef.current?.focus();
      }, 60);
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  const remainingSeconds =
    lockedUntil && lockedUntil > nowMs
      ? Math.ceil((lockedUntil - nowMs) / 1000)
      : 0;

  const handleCancel = (e) => {
    e.preventDefault();
    if (pendingRecoveryKey) return;
    onCancel();
  };

  const handleCopyRecovery = async () => {
    if (!pendingRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(pendingRecoveryKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setError('Unable to copy automatically. Please write down or download the key.');
    }
  };

  const handleDownloadRecovery = () => {
    if (!pendingRecoveryKey) return;
    const text = [
      'THE QUIET PAGES — PRIVATE RECOVERY KEY',
      '=======================================',
      '',
      `Recovery Key: ${pendingRecoveryKey}`,
      '',
      'Keep this key in a safe, offline place.',
      'It is required to recover your diary if you forget your passcode.',
      'Losing both your passcode and this recovery key means permanent loss of access.',
    ].join('\n');

    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'the-quiet-pages-recovery-key.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (remainingSeconds > 0) {
      setError(`Please wait ${remainingSeconds}s before trying again.`);
      return;
    }

    if (!hasPasscode && passcode !== confirmPasscode) {
      setError('The two passcodes do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const result = hasPasscode
        ? await onUnlockPasscode(passcode)
        : await onSetupPasscode(passcode);
      if (!result.ok) {
        setError(result.error || 'Unable to unseal the diary.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecoverSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (remainingSeconds > 0) {
      setError(`Please wait ${remainingSeconds}s before trying again.`);
      return;
    }

    if (passcode !== confirmPasscode) {
      setError('The new passcodes do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await onRecoverDiary(recoveryInput, passcode);
      if (!result.ok) {
        setError(result.error || 'Recovery failed.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleEraseSubmit = async (e) => {
    e.preventDefault();
    if (!eraseAck) {
      setError('Please confirm that you understand all entries will be permanently erased.');
      return;
    }
    setSubmitting(true);
    try {
      await onEraseDiary();
    } finally {
      setSubmitting(false);
    }
  };

  const handleBackupFileChange = async (e) => {
    setError('');
    setBackupPreview(null);
    setBackupData(null);
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const check = validateEncryptedBackup(parsed);
      if (!check.valid) {
        setError(check.error);
        return;
      }
      setBackupData(parsed);
      setBackupPreview(check.summary);
    } catch {
      setError('Selected file is not a valid JSON backup.');
    }
  };

  const handleConfirmRestore = async () => {
    if (!backupData) return;
    setSubmitting(true);
    setError('');
    try {
      await restoreEncryptedBackup(backupData);
      await onBackupRestored();
      setMode('auth');
      setPasscode('');
      setBackupData(null);
      setBackupPreview(null);
    } catch (err) {
      setError(err?.message || 'Unable to restore backup.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="qp-lock-dialog"
      aria-labelledby={titleId}
      onCancel={handleCancel}
    >
      <div className="qp-lock-card">
        {!pendingRecoveryKey && (
          <button
            type="button"
            className="qp-lock-close"
            onClick={onCancel}
            aria-label="Return to desk"
          >
            <X size={18} aria-hidden="true" />
          </button>
        )}

        <div className="qp-wax-seal" aria-hidden="true">
          {!webCryptoSupported || mode === 'erase' ? (
            <ShieldAlert size={22} />
          ) : mode === 'recover' ? (
            <RotateCcw size={22} />
          ) : (
            <KeyRound size={22} />
          )}
        </div>

        {/* FAIL-CLOSED: Web Crypto Unavailable */}
        {!webCryptoSupported ? (
          <div>
            <h1 id={titleId} className="qp-lock-title">
              Secure Cryptography Unavailable
            </h1>
            <p className="qp-lock-lead">
              The Quiet Pages requires the browser Web Crypto API (HTTPS or localhost)
              to encrypt and protect your diary. Plaintext storage is disabled.
            </p>
            <div className="qp-lock-actions">
              <button type="button" className="qp-lock-submit" onClick={onCancel}>
                Return to Desk
              </button>
            </div>
          </div>
        ) : pendingRecoveryKey ? (
          /* ONE-TIME RECOVERY KEY SETUP STEP */
          <div>
            <h1 id={titleId} className="qp-lock-title">
              Preserve Your Recovery Key
            </h1>
            <p className="qp-lock-lead">
              This key is shown <strong>only once</strong>. If you forget your
              passcode, this is the only way to unseal your encrypted diary.
            </p>

            <div className="qp-recovery-box" aria-label="Your one-time recovery key">
              <code className="qp-recovery-code">{pendingRecoveryKey}</code>
              <div className="qp-recovery-btn-row">
                <button
                  type="button"
                  className="qp-recovery-action-btn"
                  onClick={handleCopyRecovery}
                >
                  {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  <span>{copied ? 'Copied' : 'Copy Key'}</span>
                </button>
                <button
                  type="button"
                  className="qp-recovery-action-btn"
                  onClick={handleDownloadRecovery}
                >
                  <Download size={14} aria-hidden="true" />
                  <span>Download .txt</span>
                </button>
              </div>
            </div>

            <p className="qp-lock-warning-text">
              Losing both your passcode and recovery key means permanent loss of all
              encrypted entries.
            </p>

            <label className="qp-lock-checkbox-row">
              <input
                type="checkbox"
                checked={savedConfirmed}
                onChange={(e) => setSavedConfirmed(e.target.checked)}
              />
              <span>I have saved my recovery key in a safe place.</span>
            </label>

            {error && (
              <p className="qp-lock-error" role="alert">
                {error}
              </p>
            )}

            <div className="qp-lock-actions">
              <button
                type="button"
                className="qp-lock-submit"
                disabled={!savedConfirmed}
                onClick={onConfirmRecoverySaved}
              >
                Enter the Diary
              </button>
            </div>
          </div>
        ) : mode === 'recover' ? (
          /* FORGOT PASSCODE -> RECOVERY KEY FLOW */
          <div>
            <h1 id={titleId} className="qp-lock-title">
              Recover with Key
            </h1>
            <p className="qp-lock-lead">
              Enter your 32-character recovery key and choose a new passcode. All
              existing entries will be preserved.
            </p>

            <form onSubmit={handleRecoverSubmit} className="qp-lock-form" noValidate>
              <div className="qp-lock-field">
                <label htmlFor={recoveryId} className="qp-lock-label">
                  Recovery key
                </label>
                <input
                  ref={inputRef}
                  id={recoveryId}
                  type="text"
                  className="qp-lock-input qp-mono-input"
                  placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                  value={recoveryInput}
                  onChange={(e) => {
                    setRecoveryInput(e.target.value);
                    if (error) setError('');
                  }}
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              </div>

              <div className="qp-lock-field">
                <label htmlFor={inputId} className="qp-lock-label">
                  New passcode or passphrase
                </label>
                <div className="qp-lock-input-wrap">
                  <input
                    id={inputId}
                    type={showPasscode ? 'text' : 'password'}
                    value={passcode}
                    onChange={(e) => {
                      setPasscode(e.target.value);
                      if (error) setError('');
                    }}
                    autoComplete="new-password"
                    minLength={6}
                    required
                    className="qp-lock-input"
                  />
                  <button
                    type="button"
                    className="qp-lock-eye"
                    onClick={() => setShowPasscode((prev) => !prev)}
                    aria-pressed={showPasscode}
                    aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                  >
                    {showPasscode ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
                  </button>
                </div>
              </div>

              <div className="qp-lock-field">
                <label htmlFor={confirmId} className="qp-lock-label">
                  Confirm new passcode
                </label>
                <input
                  id={confirmId}
                  type={showPasscode ? 'text' : 'password'}
                  value={confirmPasscode}
                  onChange={(e) => {
                    setConfirmPasscode(e.target.value);
                    if (error) setError('');
                  }}
                  autoComplete="new-password"
                  required
                  className="qp-lock-input"
                />
              </div>

              {(error || remainingSeconds > 0) && (
                <p className="qp-lock-error" role="alert">
                  {remainingSeconds > 0
                    ? `Too many failed attempts. Try again in ${remainingSeconds}s.`
                    : error}
                </p>
              )}

              <div className="qp-lock-actions">
                <button
                  type="submit"
                  className="qp-lock-submit"
                  disabled={submitting || remainingSeconds > 0}
                >
                  {submitting ? 'Recovering…' : 'Restore Access'}
                </button>
              </div>
            </form>

            <div className="qp-lock-links">
              <button
                type="button"
                className="qp-lock-link-btn"
                onClick={() => {
                  setMode('auth');
                  setError('');
                }}
              >
                Back to passcode
              </button>
              <button
                type="button"
                className="qp-lock-link-btn is-danger"
                onClick={() => {
                  setMode('erase');
                  setError('');
                }}
              >
                Erase diary &amp; start over
              </button>
            </div>
          </div>
        ) : mode === 'erase' ? (
          /* DESTRUCTIVE ERASE & START OVER */
          <div>
            <h1 id={titleId} className="qp-lock-title">
              Erase Diary Permanently
            </h1>
            <p className="qp-lock-lead">
              This will permanently delete all encrypted entries and cryptographic
              keys from this browser. This action cannot be undone.
            </p>

            <form onSubmit={handleEraseSubmit} className="qp-lock-form">
              <label className="qp-lock-checkbox-row">
                <input
                  type="checkbox"
                  checked={eraseAck}
                  onChange={(e) => setEraseAck(e.target.checked)}
                />
                <span>
                  I understand all diary entries and keys will be permanently deleted.
                </span>
              </label>

              {error && (
                <p className="qp-lock-error" role="alert">
                  {error}
                </p>
              )}

              <div className="qp-lock-actions">
                <button
                  type="submit"
                  className="qp-lock-submit is-danger"
                  disabled={submitting || !eraseAck}
                >
                  {submitting ? 'Erasing…' : 'Permanently Erase Diary'}
                </button>
              </div>
            </form>

            <div className="qp-lock-links">
              <button
                type="button"
                className="qp-lock-link-btn"
                onClick={() => {
                  setMode('auth');
                  setError('');
                }}
              >
                Cancel &amp; return
              </button>
            </div>
          </div>
        ) : mode === 'restore' ? (
          /* RESTORE FROM ENCRYPTED BACKUP */
          <div>
            <h1 id={titleId} className="qp-lock-title">
              Restore Encrypted Backup
            </h1>
            <p className="qp-lock-lead">
              Select a <code>.qpages.json</code> encrypted backup file.
              {hasPasscode
                ? ' Restoring will replace all current entries and keys on this device.'
                : ''}
            </p>

            <div className="qp-lock-form">
              <label className="qp-file-picker">
                <Upload size={16} aria-hidden="true" />
                <span>Choose encrypted backup file</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={handleBackupFileChange}
                  className="visually-hidden"
                />
              </label>

              {backupPreview && (
                <div className="qp-backup-summary">
                  <p>
                    Valid encrypted archive: <strong>{backupPreview.entryCount}</strong>{' '}
                    {backupPreview.entryCount === 1 ? 'entry' : 'entries'}
                    {backupPreview.exportedAt
                      ? ` · exported ${new Date(backupPreview.exportedAt).toLocaleDateString()}`
                      : ''}
                    .
                  </p>
                  <button
                    type="button"
                    className="qp-lock-submit"
                    onClick={handleConfirmRestore}
                    disabled={submitting}
                  >
                    {submitting
                      ? 'Restoring…'
                      : hasPasscode
                      ? 'Overwrite & Restore Backup'
                      : 'Restore Backup'}
                  </button>
                </div>
              )}

              {error && (
                <p className="qp-lock-error" role="alert">
                  {error}
                </p>
              )}
            </div>

            <div className="qp-lock-links">
              <button
                type="button"
                className="qp-lock-link-btn"
                onClick={() => {
                  setMode('auth');
                  setError('');
                }}
              >
                Back
              </button>
            </div>
          </div>
        ) : (
          /* DEFAULT: SETUP OR UNLOCK */
          <div>
            <h1 id={titleId} className="qp-lock-title">
              {hasPasscode ? 'Unseal the Clasp' : 'Bind Your Private Key'}
            </h1>

            <p className="qp-lock-lead">
              {hasPasscode
                ? 'Enter your passcode or passphrase to unwrap your local encryption key.'
                : 'Choose a strong passcode or passphrase. It wraps a random 256-bit AES-GCM master key locally.'}
            </p>

            <form onSubmit={handleAuthSubmit} className="qp-lock-form" noValidate>
              <div className="qp-lock-field">
                <label htmlFor={inputId} className="qp-lock-label">
                  {hasPasscode ? 'Passcode / Passphrase' : 'New passcode or passphrase'}
                </label>
                <div className="qp-lock-input-wrap">
                  <input
                    ref={inputRef}
                    id={inputId}
                    name="passcode"
                    type={showPasscode ? 'text' : 'password'}
                    value={passcode}
                    onChange={(e) => {
                      setPasscode(e.target.value);
                      if (error) setError('');
                    }}
                    autoComplete={hasPasscode ? 'current-password' : 'new-password'}
                    aria-describedby={hintId}
                    aria-invalid={Boolean(error)}
                    minLength={6}
                    required
                    className="qp-lock-input"
                  />
                  <button
                    type="button"
                    className="qp-lock-eye"
                    onClick={() => setShowPasscode((prev) => !prev)}
                    aria-pressed={showPasscode}
                    aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                  >
                    {showPasscode ? (
                      <EyeOff size={17} aria-hidden="true" />
                    ) : (
                      <Eye size={17} aria-hidden="true" />
                    )}
                  </button>
                </div>
                <span id={hintId} className="qp-lock-hint">
                  At least 6 characters (longer passphrases recommended). Never stored or sent anywhere.
                </span>
              </div>

              {!hasPasscode && (
                <div className="qp-lock-field">
                  <label htmlFor={confirmId} className="qp-lock-label">
                    Confirm passcode
                  </label>
                  <input
                    id={confirmId}
                    name="confirmPasscode"
                    type={showPasscode ? 'text' : 'password'}
                    value={confirmPasscode}
                    onChange={(e) => {
                      setConfirmPasscode(e.target.value);
                      if (error) setError('');
                    }}
                    autoComplete="new-password"
                    required
                    className="qp-lock-input"
                  />
                </div>
              )}

              {(error || remainingSeconds > 0) && (
                <p className="qp-lock-error" role="alert">
                  {remainingSeconds > 0
                    ? `Too many failed attempts. Please wait ${remainingSeconds}s.`
                    : error}
                </p>
              )}

              <div className="qp-lock-actions">
                <button
                  type="submit"
                  className="qp-lock-submit"
                  disabled={submitting || remainingSeconds > 0}
                >
                  {submitting
                    ? 'Unsealing…'
                    : hasPasscode
                    ? 'Open Diary'
                    : 'Generate Keys & Continue'}
                </button>
              </div>
            </form>

            <div className="qp-lock-links">
              {hasPasscode && (
                <button
                  type="button"
                  className="qp-lock-link-btn"
                  onClick={() => {
                    setMode('recover');
                    setPasscode('');
                    setConfirmPasscode('');
                    setError('');
                  }}
                >
                  Forgot passcode?
                </button>
              )}
              <button
                type="button"
                className="qp-lock-link-btn"
                onClick={() => {
                  setMode('restore');
                  setError('');
                }}
              >
                Restore from backup
              </button>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
