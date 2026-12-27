import { useCallback, useState } from 'react';
import AmbientEffects from './components/Effects/AmbientEffects';
import Desk from './components/Desk/Desk';
import LockScreen from './components/Authentication/LockScreen';
import DiaryBook from './components/Diary/DiaryBook';
import CloudModal from './components/Cloud/CloudModal';
import { useDiary } from './hooks/useDiary';
import { useEntries } from './hooks/useEntries';
import { useCloud } from './hooks/useCloud';

export default function App() {
  const {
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
    reloadEntries,
    hasPendingLocalEdit,
  } = useEntries(cryptoKey, isOpen);

  const [cloudOpen, setCloudOpen] = useState(false);

  const cloud = useCloud({
    cryptoKey,
    hasLocalDiary: hasPasscode,
    metaLoaded,
    flushPendingEntries: flushAllSaves,
    onEntriesChanged: reloadEntries,
    hasPendingLocalEdit,
    onEnrolledSession: adoptEnrolledSession,
    onMasterKeyReplaced: replaceCryptoKey,
    onSecurityMetaRefresh: refreshSecurityMeta,
  });

  // Rotate the local recovery key wrap, then republish the cloud recovery
  // envelope when this device is bound (best effort; local rotation still
  // succeeds offline and the next rotation/publish retries).
  const handleRotateRecoveryKeyWithCloud = useCallback(
    async (currentPasscode) => {
      const res = await handleRotateRecoveryKey(currentPasscode);
      if (res?.ok && cloud.boundToCurrentUser) {
        await cloud.actions.publishRecoveryKey();
      }
      return res;
    },
    [cloud.actions, cloud.boundToCurrentUser, handleRotateRecoveryKey]
  );

  const handleEraseAll = useCallback(async () => {
    await handleEraseDiary();
    cloud.actions.cancelPairing();
    await cloud.actions.refreshMeta();
  }, [cloud.actions, handleEraseDiary]);

  const openCloud = useCallback(() => setCloudOpen(true), []);
  const closeCloud = useCallback(() => setCloudOpen(false), []);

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
            onOpenCloud={openCloud}
            cloudState={cloud.cloudState}
            cloudConflictCount={cloud.conflicts.length}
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
            onEraseDiary={handleEraseAll}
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
          onRotateRecoveryKey={handleRotateRecoveryKeyWithCloud}
          onUpdateInactivityMinutes={updateInactivityMinutes}
          onToggleLockOnTabHide={toggleLockOnTabHide}
          onEraseDiary={handleEraseAll}
          onToggleAmbient={toggleAmbient}
          onToggleSound={toggleSound}
          onOpenCloud={openCloud}
          cloudState={cloud.cloudState}
          cloudConflictCount={cloud.conflicts.length}
          onUpgradeToV2={cloud.actions.upgradeToV2}
          onRotateMasterKey={cloud.actions.rotateMasterKey}
          v1Count={cloud.v1Count}
          localEpoch={cloud.localEpoch}
        />
      )}

      <CloudModal isOpen={cloudOpen} onClose={closeCloud} cloud={cloud} />
    </>
  );
}
