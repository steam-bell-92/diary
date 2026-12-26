import AmbientEffects from './components/Effects/AmbientEffects';
import Desk from './components/Desk/Desk';
import LockScreen from './components/Authentication/LockScreen';
import DiaryBook from './components/Diary/DiaryBook';
import { useDiary } from './hooks/useDiary';
import { useEntries } from './hooks/useEntries';

export default function App() {
  const {
    webCryptoSupported,
    viewState,
    coverTheme,
    hasPasscode,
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
    lockDiary,
    handleEraseDiary,
    refreshSecurityMeta,
    updateInactivityMinutes,
    toggleLockOnTabHide,
    toggleCoverTheme,
    toggleAmbient,
    toggleSound,
  } = useDiary();

  const isOpen = viewState === 'open';
  const {
    entries,
    loading,
    saveStatus,
    hasUnsavedChanges,
    updateEntry,
    createEntry,
    toggleBookmark,
    deleteEntry,
    flushAllSaves,
  } = useEntries(cryptoKey, isOpen);

  return (
    <>
      <AmbientEffects enabled={ambientEnabled} />

      {!isOpen ? (
        <>
          <Desk
            coverTheme={coverTheme}
            viewState={viewState}
            ambientEnabled={ambientEnabled}
            soundEnabled={soundEnabled}
            onOpenDiary={focusDiary}
            onToggleCoverTheme={toggleCoverTheme}
            onToggleAmbient={toggleAmbient}
            onToggleSound={toggleSound}
          />
          <LockScreen
            isOpen={viewState === 'unlocking'}
            webCryptoSupported={webCryptoSupported}
            hasPasscode={hasPasscode}
            pendingRecoveryKey={pendingRecoveryKey}
            lockedUntil={lockedUntil}
            onSetupPasscode={setupPasscode}
            onConfirmRecoverySaved={confirmRecoverySaved}
            onUnlockPasscode={unlockWithPasscode}
            onRecoverDiary={recoverDiary}
            onEraseDiary={handleEraseDiary}
            onBackupRestored={refreshSecurityMeta}
            onCancel={cancelUnlock}
          />
        </>
      ) : (
        <DiaryBook
          coverTheme={coverTheme}
          isMobile={isMobile}
          ambientEnabled={ambientEnabled}
          soundEnabled={soundEnabled}
          inactivityMinutes={inactivityMinutes}
          lockOnTabHide={lockOnTabHide}
          entries={entries}
          loading={loading}
          saveStatus={saveStatus}
          hasUnsavedChanges={hasUnsavedChanges}
          onUpdateEntry={updateEntry}
          onCreateEntry={createEntry}
          onToggleBookmark={toggleBookmark}
          onDeleteEntry={deleteEntry}
          onFlushSaves={flushAllSaves}
          onLockDiary={lockDiary}
          onChangePasscode={handleChangePasscode}
          onRotateRecoveryKey={handleRotateRecoveryKey}
          onUpdateInactivityMinutes={updateInactivityMinutes}
          onToggleLockOnTabHide={toggleLockOnTabHide}
          onEraseDiary={handleEraseDiary}
          onToggleAmbient={toggleAmbient}
          onToggleSound={toggleSound}
        />
      )}
    </>
  );
}
