import AmbientEffects from './components/Effects/AmbientEffects';
import Desk from './components/Desk/Desk';
import LockScreen from './components/Authentication/LockScreen';
import DiaryBook from './components/Diary/DiaryBook';
import { useDiary } from './hooks/useDiary';
import { useEntries } from './hooks/useEntries';

export default function App() {
  const {
    viewState,
    coverTheme,
    hasPasscode,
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
            hasPasscode={hasPasscode}
            onSubmitPasscode={hasPasscode ? unlockWithPasscode : setupPasscode}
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
          onUpdateInactivityMinutes={updateInactivityMinutes}
          onToggleAmbient={toggleAmbient}
          onToggleSound={toggleSound}
        />
      )}
    </>
  );
}
