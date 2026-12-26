import { useState, useEffect, useRef, useId } from 'react';
import { Eye, EyeOff, KeyRound, X } from 'lucide-react';
import './LockScreen.css';

export default function LockScreen({
  isOpen,
  hasPasscode,
  onSubmitPasscode,
  onCancel,
}) {
  const dialogRef = useRef(null);
  const inputRef = useRef(null);
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const titleId = useId();
  const inputId = useId();
  const confirmId = useId();
  const hintId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen && !dialog.open) {
      setPasscode('');
      setConfirmPasscode('');
      setError('');
      setShowPasscode(false);
      dialog.showModal();
      window.setTimeout(() => {
        inputRef.current?.focus();
      }, 60);
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  const handleCancel = (e) => {
    e.preventDefault();
    onCancel();
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!hasPasscode && passcode !== confirmPasscode) {
      setError('The two passcodes do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await onSubmitPasscode(passcode);
      if (!result.ok) {
        setError(result.error || 'Unable to unseal the diary.');
      }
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
        <button
          type="button"
          className="qp-lock-close"
          onClick={onCancel}
          aria-label="Return to desk"
        >
          <X size={18} aria-hidden="true" />
        </button>

        {/* Wax seal & brass clasp emblem */}
        <div className="qp-wax-seal" aria-hidden="true">
          <KeyRound size={22} />
        </div>

        <h1 id={titleId} className="qp-lock-title">
          {hasPasscode ? 'Unseal the Clasp' : 'Bind Your Private Key'}
        </h1>

        <p className="qp-lock-lead">
          {hasPasscode
            ? 'Enter your passcode to derive your local key and reveal the pages.'
            : 'Create a private passcode. It derives an in-memory Web Crypto key to encrypt your entries locally.'}
        </p>

        <form onSubmit={handleSubmit} className="qp-lock-form" noValidate>
          <div className="qp-lock-field">
            <label htmlFor={inputId} className="qp-lock-label">
              {hasPasscode ? 'Passcode' : 'New passcode'}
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
                minLength={4}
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
              At least 4 characters. Stored only as a salted hash; never sent anywhere.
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

          {error && (
            <p className="qp-lock-error" role="alert">
              {error}
            </p>
          )}

          <div className="qp-lock-actions">
            <button
              type="submit"
              className="qp-lock-submit"
              disabled={submitting}
            >
              {submitting
                ? 'Unsealing…'
                : hasPasscode
                ? 'Open Diary'
                : 'Seal & Open Diary'}
            </button>
          </div>
        </form>

        <p className="qp-lock-prototype-note">
          Local-first prototype: entries are encrypted in IndexedDB via Web Crypto
          PBKDF2 + AES-GCM. Account recovery is not yet implemented—remember your
          passcode.
        </p>
      </div>
    </dialog>
  );
}
