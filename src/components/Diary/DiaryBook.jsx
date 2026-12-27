import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  BookOpen,
  Cloud,
  Feather,
  Lock,
  Pause,
  Sparkles,
  Volume2,
  VolumeX,
  ChevronLeft,
  ChevronRight,
  Shield,
} from 'lucide-react';
import PageFlip from './PageFlip';
import EntryNavigation from '../Navigation/EntryNavigation';
import SecurityModal from '../Authentication/SecurityModal';
import {
  cloudBadgeTone,
  cloudShortLabel,
  cloudStateText,
} from '../Cloud/cloudLabels';
import './DiaryBook.css';

export default function DiaryBook({
  coverTheme,
  isMobile,
  ambientEnabled,
  soundEnabled,
  inactivityMinutes,
  lockOnTabHide,
  entries,
  loading,
  saveStatus,
  hasUnsavedChanges,
  onUpdateEntry,
  onCreateEntry,
  onToggleBookmark,
  onDeleteEntry,
  onFlushSaves,
  onLockDiary,
  onChangePasscode,
  onRotateRecoveryKey,
  onUpdateInactivityMinutes,
  onToggleLockOnTabHide,
  onEraseDiary,
  onToggleAmbient,
  onToggleSound,
  onOpenCloud,
  cloudState = 'unconfigured',
  cloudConflictCount = 0,
  onUpgradeToV2,
  onRotateMasterKey,
  v1Count = 0,
  localEpoch = 0,
}) {
  const pageFlipRef = useRef(null);
  const deleteDialogRef = useRef(null);
  const deleteTitleId = useId();

  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const [navOpen, setNavOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [entryToDelete, setEntryToDelete] = useState(null);
  const [focusEntryId, setFocusEntryId] = useState(null);

  const handleEntryFocused = useCallback(() => setFocusEntryId(null), []);

  // Jump to latest entry on initial load
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!loading && entries.length > 0 && !initializedRef.current) {
      initializedRef.current = true;
      const lastIndex = Math.max(0, entries.length - 1);
      setCurrentPageIndex(lastIndex);
    }
  }, [loading, entries.length]);

  // Keep the open page index valid when a page is removed (including remote
  // deletions applied by background sync).
  useEffect(() => {
    if (entries.length === 0) return;
    setCurrentPageIndex((prev) => Math.min(prev, entries.length - 1));
  }, [entries.length]);

  // Manual save shortcut (Ctrl+S / Cmd+S)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        onFlushSaves();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onFlushSaves]);

  // Configurable inactivity auto-lock
  useEffect(() => {
    if (!inactivityMinutes || inactivityMinutes <= 0) return undefined;

    let timer = null;
    const ms = inactivityMinutes * 60 * 1000;

    const resetTimer = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        const saved = await onFlushSaves();
        if (saved) {
          onLockDiary();
        } else {
          // Keep the diary open with the text preserved; try locking again
          // after another idle interval once storage recovers.
          resetTimer();
        }
      }, ms);
    };

    const events = ['pointerdown', 'keydown', 'touchstart', 'scroll'];
    events.forEach((evt) => window.addEventListener(evt, resetTimer, { passive: true }));
    resetTimer();

    return () => {
      if (timer) window.clearTimeout(timer);
      events.forEach((evt) => window.removeEventListener(evt, resetTimer));
    };
  }, [inactivityMinutes, onFlushSaves, onLockDiary]);

  // Lock on browser tab visibility change if enabled
  useEffect(() => {
    if (!lockOnTabHide) return undefined;
    const handleVisibility = async () => {
      if (document.visibilityState === 'hidden') {
        const saved = await onFlushSaves();
        if (saved) onLockDiary(true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [lockOnTabHide, onFlushSaves, onLockDiary]);

  // Open native <dialog> when delete confirmation is requested
  useEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (entryToDelete && !dialog.open) {
      dialog.showModal();
    } else if (!entryToDelete && dialog.open) {
      dialog.close();
    }
  }, [entryToDelete]);

  const handleDialogClose = async () => {
    const dialog = deleteDialogRef.current;
    const action = dialog?.returnValue || '';
    if (dialog) dialog.returnValue = '';

    if (action === 'confirm' && entryToDelete) {
      const targetId = entryToDelete.id;
      setEntryToDelete(null);
      try {
        await onDeleteEntry(targetId);
        setCurrentPageIndex((prev) =>
          Math.max(0, Math.min(prev, Math.max(0, entries.length - 2)))
        );
      } catch {
        // Keep the page in place if IndexedDB refused the deletion.
      }
    } else {
      setEntryToDelete(null);
    }
  };

  const handleCreateOrOpenDate = async (entryDate) => {
    try {
      const { entry, index, existed } = await onCreateEntry(entryDate);
      setCurrentPageIndex(index);
      if (!existed) setFocusEntryId(entry.id);
      window.setTimeout(() => {
        pageFlipRef.current?.turnToPage(index);
      }, 60);
    } catch {
      // saveStatus already reflects the failure; keep the book open and intact.
    }
  };

  const handleLock = async () => {
    const saved = await onFlushSaves();
    if (!saved) return;
    onLockDiary();
  };

  const statusText =
    saveStatus === 'saving'
      ? 'Saving…'
      : saveStatus === 'saved'
      ? 'Saved'
      : saveStatus === 'error'
      ? 'Unable to save'
      : 'Ready';

  return (
    <div className="qp-book-workspace">
      <div className="qp-desk-wood" aria-hidden="true" />
      <div className="qp-desk-vignette" aria-hidden="true" />

      {/* Discreet top bar */}
      <header className="qp-book-toolbar">
        <div className="qp-toolbar-group">
          <button
            type="button"
            className="qp-tool-btn"
            onClick={handleLock}
            aria-label="Close and lock diary"
          >
            <Lock size={15} aria-hidden="true" />
            <span>Seal Diary</span>
          </button>

          <button
            type="button"
            className="qp-save-status-btn"
            onClick={() => onFlushSaves()}
            title={hasUnsavedChanges ? 'Save now (Ctrl+S)' : 'All changes saved'}
            aria-label={`Save status: ${statusText}. Click to save now.`}
          >
            <span className={`qp-status-dot status-${saveStatus}`} aria-hidden="true" />
            <span role="status" aria-live="polite">
              {statusText}
            </span>
          </button>
        </div>

        <div className="qp-toolbar-group">
          <button
            type="button"
            className="qp-tool-btn is-primary"
            onClick={() => handleCreateOrOpenDate()}
          >
            <Feather size={15} aria-hidden="true" />
            <span>Today’s Page</span>
          </button>

          <button
            type="button"
            className="qp-tool-btn"
            onClick={() => setNavOpen(true)}
            aria-label="Open entry index and calendar"
          >
            <BookOpen size={15} aria-hidden="true" />
            <span>Index</span>
          </button>

          <button
            type="button"
            className="qp-tool-btn"
            onClick={() => setSecurityOpen(true)}
            aria-label="Open security and backup settings"
          >
            <Shield size={15} aria-hidden="true" />
            <span>Security</span>
          </button>

          <button
            type="button"
            className={`qp-tool-btn qp-cloud-tool-btn is-${cloudBadgeTone(cloudState)}`}
            onClick={() => onOpenCloud?.()}
            aria-label={`Cloud account, devices and sync: ${cloudStateText(cloudState)}`}
            title={cloudStateText(cloudState)}
          >
            <Cloud size={15} aria-hidden="true" />
            <span>{cloudShortLabel(cloudState, cloudConflictCount)}</span>
          </button>

          <button
            type="button"
            className="qp-tool-icon-btn"
            onClick={onToggleAmbient}
            aria-label={ambientEnabled ? 'Pause ambient particles' : 'Play ambient particles'}
            title={ambientEnabled ? 'Pause ambient particles' : 'Play ambient particles'}
          >
            {ambientEnabled ? (
              <Pause size={15} aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="qp-tool-icon-btn"
            onClick={onToggleSound}
            aria-pressed={soundEnabled}
            aria-label={soundEnabled ? 'Mute ambient sound' : 'Play ambient sound'}
            title={soundEnabled ? 'Mute ambient sound' : 'Play ambient sound'}
          >
            {soundEnabled ? (
              <Volume2 size={15} aria-hidden="true" />
            ) : (
              <VolumeX size={15} aria-hidden="true" />
            )}
          </button>
        </div>
      </header>

      {/* Open Physical Book */}
      <main className="qp-book-center">
        {loading ? (
          <div className="qp-book-loading" role="status">
            Unfolding the pages…
          </div>
        ) : entries.length === 0 ? (
          <div className="qp-book-empty">
            <p>All pages have been cleared.</p>
            <button
              type="button"
              className="qp-tool-btn is-primary"
              onClick={() => handleCreateOrOpenDate()}
            >
              <Feather size={15} aria-hidden="true" />
              <span>Write First Page</span>
            </button>
          </div>
        ) : (
          <div className={`qp-open-book-frame theme-${coverTheme}`}>
            <div className="qp-book-leather-rim" aria-hidden="true" />
            {!isMobile && (
              <>
                <div className="qp-book-pages-stack-left" aria-hidden="true" />
                <div className="qp-book-pages-stack-right" aria-hidden="true" />
                <div className="qp-book-center-spine" aria-hidden="true" />
                <div className="qp-open-ribbon" aria-hidden="true" />
              </>
            )}

            <PageFlip
              ref={pageFlipRef}
              entries={entries}
              isMobile={isMobile}
              currentPageIndex={currentPageIndex}
              onPageChange={setCurrentPageIndex}
              onUpdateEntry={onUpdateEntry}
              onToggleBookmark={onToggleBookmark}
              onRequestDelete={setEntryToDelete}
              onCreateEntry={() => handleCreateOrOpenDate()}
              focusEntryId={focusEntryId}
              onFocusHandled={handleEntryFocused}
              onBeforeFlip={onFlushSaves}
            />
          </div>
        )}
      </main>

      {/* Bottom mobile-friendly page turn bar */}
      <footer className="qp-book-bottom-bar">
        <button
          type="button"
          className="qp-bottom-nav-btn"
          onClick={() => pageFlipRef.current?.flipPrev()}
          disabled={currentPageIndex <= 0}
          aria-label="Previous page"
        >
          <ChevronLeft size={16} aria-hidden="true" />
          <span>Previous</span>
        </button>

        <span className="qp-bottom-counter">
          Page {Math.min(currentPageIndex + 1, Math.max(1, entries.length))} of{' '}
          {Math.max(1, entries.length)}
        </span>

        <button
          type="button"
          className="qp-bottom-nav-btn"
          onClick={() => pageFlipRef.current?.flipNext()}
          disabled={currentPageIndex >= entries.length - 1}
          aria-label="Next page"
        >
          <span>Next</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </footer>

      {/* Index, Search & Calendar Drawer */}
      <EntryNavigation
        isOpen={navOpen}
        entries={entries}
        currentPageIndex={currentPageIndex}
        onClose={() => setNavOpen(false)}
        onSelectPage={(idx) => {
          setCurrentPageIndex(idx);
          pageFlipRef.current?.turnToPage(idx);
        }}
        onCreateForDate={(isoDate) => handleCreateOrOpenDate(isoDate)}
        onPrevEntry={() => {
          const prev = Math.max(0, currentPageIndex - 1);
          setCurrentPageIndex(prev);
          pageFlipRef.current?.turnToPage(prev);
        }}
        onNextEntry={() => {
          const next = Math.min(entries.length - 1, currentPageIndex + 1);
          setCurrentPageIndex(next);
          pageFlipRef.current?.turnToPage(next);
        }}
      />

      {/* Security, Passcode, Recovery & Backup Modal */}
      <SecurityModal
        isOpen={securityOpen}
        inactivityMinutes={inactivityMinutes}
        lockOnTabHide={lockOnTabHide}
        onClose={() => setSecurityOpen(false)}
        onChangePasscode={onChangePasscode}
        onRotateRecoveryKey={onRotateRecoveryKey}
        onUpdateInactivityMinutes={onUpdateInactivityMinutes}
        onToggleLockOnTabHide={onToggleLockOnTabHide}
        onEraseDiary={onEraseDiary}
        v1Count={v1Count}
        localEpoch={localEpoch}
        onUpgradeToV2={onUpgradeToV2}
        onRotateMasterKey={onRotateMasterKey}
      />

      {/* Native <dialog> Delete Confirmation */}
      <dialog
        ref={deleteDialogRef}
        className="qp-confirm-dialog"
        aria-labelledby={deleteTitleId}
        onClose={handleDialogClose}
      >
        <h1 id={deleteTitleId}>Tear out this page?</h1>
        <p>
          This remembrance
          {entryToDelete?.title ? ` (“${entryToDelete.title}”)` : ''} will be
          permanently removed from your local diary.
        </p>
        <form method="dialog" className="qp-confirm-actions">
          <button type="submit" value="cancel" className="qp-btn-secondary" autoFocus>
            Keep Page
          </button>
          <button type="submit" value="confirm" className="qp-btn-danger">
            Remove Entry
          </button>
        </form>
      </dialog>
    </div>
  );
}
