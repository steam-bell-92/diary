import { useState, useEffect, useRef, useCallback } from 'react';
import {
  BOTANICAL_ACCENTS,
  createBlankEntry,
  deleteEntryById,
  formatLocalDateISO,
  saveEntry,
  seedWelcomeEntryIfEmpty,
} from '../services/diaryStorage';

/**
 * Manages diary entries: loading, one-logical-entry-per-date creation/reopening,
 * debounced autosave, immediate flush, unsaved-change tracking, bookmarking, and deletion.
 */
export function useEntries(cryptoKey, isOpen) {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saveStatus, setSaveStatus] = useState('idle'); // 'idle' | 'saving' | 'saved' | 'error'
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const pendingSavesRef = useRef(new Map());
  const timersRef = useRef(new Map());

  useEffect(() => {
    if (!isOpen) {
      setEntries([]);
      setSaveStatus('idle');
      setHasUnsavedChanges(false);
      return;
    }

    let mounted = true;
    setLoading(true);
    seedWelcomeEntryIfEmpty(cryptoKey)
      .then((loaded) => {
        if (mounted) {
          setEntries(loaded);
        }
      })
      .catch(() => {
        if (mounted) {
          setSaveStatus('error');
        }
      })
      .finally(() => {
        if (mounted) {
          setLoading(false);
        }
      });

    return () => {
      mounted = false;
    };
  }, [cryptoKey, isOpen]);

  const commitSave = useCallback(
    async (entryToSave) => {
      try {
        setSaveStatus('saving');
        const saved = await saveEntry(entryToSave, cryptoKey);
        setEntries((prev) =>
          prev.map((item) => (item.id === saved.id ? { ...item, ...saved } : item))
        );
        if (pendingSavesRef.current.size === 0) {
          setHasUnsavedChanges(false);
          setSaveStatus('saved');
        }
      } catch {
        setSaveStatus('error');
      }
    },
    [cryptoKey]
  );

  const flushAllSaves = useCallback(async () => {
    for (const timer of timersRef.current.values()) {
      window.clearTimeout(timer);
    }
    timersRef.current.clear();

    const pending = Array.from(pendingSavesRef.current.values());
    pendingSavesRef.current.clear();

    if (pending.length > 0) {
      await Promise.all(pending.map((entry) => commitSave(entry)));
    } else {
      setHasUnsavedChanges(false);
    }
  }, [commitSave]);

  // Warn before closing tab/refreshing if debounced changes are still pending
  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (pendingSavesRef.current.size > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      for (const timer of timersRef.current.values()) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  const updateEntry = useCallback(
    (id, patch) => {
      setEntries((prev) => {
        const next = prev.map((entry) => {
          if (entry.id !== id) return entry;
          const updated = {
            ...entry,
            ...patch,
            updatedAt: new Date().toISOString(),
          };
          pendingSavesRef.current.set(id, updated);
          setHasUnsavedChanges(true);

          if (timersRef.current.has(id)) {
            window.clearTimeout(timersRef.current.get(id));
          }

          setSaveStatus('saving');
          const timer = window.setTimeout(() => {
            const latest = pendingSavesRef.current.get(id);
            pendingSavesRef.current.delete(id);
            timersRef.current.delete(id);
            if (latest) {
              commitSave(latest);
            }
          }, 550);

          timersRef.current.set(id, timer);
          return updated;
        });
        return next;
      });
    },
    [commitSave]
  );

  /**
   * Enforces one logical entry per calendar date:
   * If an entry for targetDate already exists, returns its existing entry and index
   * instead of creating a duplicate. Otherwise creates and persists a new entry.
   */
  const createEntry = useCallback(
    async (entryDate) => {
      const targetDate = entryDate || formatLocalDateISO();
      const existingIndex = entries.findIndex((e) => e.entryDate === targetDate);
      if (existingIndex !== -1) {
        return {
          entry: entries[existingIndex],
          index: existingIndex,
          existed: true,
        };
      }

      await flushAllSaves();
      const accent = BOTANICAL_ACCENTS[entries.length % (BOTANICAL_ACCENTS.length - 1)];
      const blank = createBlankEntry({
        entryDate: targetDate,
        botanicalAccent: accent,
      });
      const saved = await saveEntry(blank, cryptoKey);
      let insertedIndex = 0;
      setEntries((prev) => {
        const combined = [...prev, saved].sort((a, b) => {
          if (a.entryDate !== b.entryDate) {
            return a.entryDate.localeCompare(b.entryDate);
          }
          return a.createdAt.localeCompare(b.createdAt);
        });
        insertedIndex = combined.findIndex((e) => e.id === saved.id);
        return combined;
      });
      setSaveStatus('saved');
      return { entry: saved, index: insertedIndex, existed: false };
    },
    [cryptoKey, entries, flushAllSaves]
  );

  const toggleBookmark = useCallback(
    async (id) => {
      const target = entries.find((e) => e.id === id);
      if (!target) return;
      const updated = {
        ...target,
        isBookmarked: !target.isBookmarked,
        updatedAt: new Date().toISOString(),
      };
      setEntries((prev) => prev.map((e) => (e.id === id ? updated : e)));
      await commitSave(updated);
    },
    [commitSave, entries]
  );

  const deleteEntry = useCallback(async (id) => {
    if (timersRef.current.has(id)) {
      window.clearTimeout(timersRef.current.get(id));
      timersRef.current.delete(id);
    }
    pendingSavesRef.current.delete(id);
    setHasUnsavedChanges(pendingSavesRef.current.size > 0);
    await deleteEntryById(id, cryptoKey);
    setEntries((prev) => prev.filter((e) => e.id !== id));
    setSaveStatus('saved');
  }, [cryptoKey]);

  return {
    entries,
    loading,
    saveStatus,
    hasUnsavedChanges,
    updateEntry,
    createEntry,
    toggleBookmark,
    deleteEntry,
    flushAllSaves,
  };
}
