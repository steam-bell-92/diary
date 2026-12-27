import { useState, useEffect, useRef, useCallback } from 'react';
import {
  BOTANICAL_ACCENTS,
  createBlankEntry,
  deleteEntryById,
  formatLocalDateISO,
  loadAllEntries,
  saveEntry,
  seedWelcomeEntryIfEmpty,
} from '../services/diaryStorage';

const SAVE_DEBOUNCE_MS = 550;
const RETRY_DELAY_MS = 4000;

function sortEntries(list) {
  return [...list].sort((a, b) => {
    if (a.entryDate !== b.entryDate) {
      return a.entryDate.localeCompare(b.entryDate);
    }
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });
}

/**
 * Manages diary entries: loading, one-logical-entry-per-date creation/reopening,
 * debounced autosave with a serialized retry-safe queue, immediate flush,
 * unsaved-change tracking, bookmarking, and deletion.
 *
 * Saving rules:
 * - The pending map keeps the latest snapshot until IndexedDB confirms the write.
 * - Saves for the same entry are serialized so an older write can never land last.
 * - A failed save keeps the pending snapshot and schedules a safe retry.
 * - A successful save only merges server metadata into local state, never the
 *   stale text snapshot, so keystrokes typed during a save are never rolled back.
 */
export function useEntries(cryptoKey, isOpen) {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saveStatus, setSaveStatus] = useState('idle'); // 'idle' | 'saving' | 'saved' | 'error'
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  const cryptoKeyRef = useRef(cryptoKey);
  cryptoKeyRef.current = cryptoKey;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const entriesRef = useRef([]);
  const pendingRef = useRef(new Map()); // id -> { entry, revision }
  const timersRef = useRef(new Map()); // id -> debounce timeout
  const retryTimersRef = useRef(new Map()); // id -> retry timeout
  const saveChainsRef = useRef(new Map()); // id -> in-flight promise
  const revisionsRef = useRef(new Map()); // id -> revision counter
  const failedIdsRef = useRef(new Set());
  const creatingRef = useRef(new Map()); // entryDate -> in-flight creation promise
  const loadPromiseRef = useRef(null);
  const loadGenRef = useRef(0);

  const refreshStatus = useCallback(() => {
    const hasPending = pendingRef.current.size > 0;
    const hasInFlight = saveChainsRef.current.size > 0;
    setHasUnsavedChanges(hasPending || hasInFlight);
    if (failedIdsRef.current.size > 0) {
      setSaveStatus('error');
    } else if (hasPending || hasInFlight) {
      setSaveStatus('saving');
    } else {
      setSaveStatus('saved');
    }
  }, []);

  const persistEntry = useCallback(
    (id) => {
      const previous = saveChainsRef.current.get(id) || Promise.resolve();
      let run;
      run = previous
        .catch(() => false)
        .then(async () => {
          const pending = pendingRef.current.get(id);
          if (!pending) return true;

          const retryTimer = retryTimersRef.current.get(id);
          if (retryTimer) {
            window.clearTimeout(retryTimer);
            retryTimersRef.current.delete(id);
          }

          const { entry, revision } = pending;
          try {
            setSaveStatus('saving');
            const saved = await saveEntry(entry, cryptoKeyRef.current);
            failedIdsRef.current.delete(id);

            const stillLatestPending =
              pendingRef.current.get(id)?.revision === revision;
            if (stillLatestPending) {
              pendingRef.current.delete(id);
            }

            // Merge only persistence metadata from the confirmed write. Never
            // overwrite private fields with the older snapshot: the user may
            // have typed while encryption/IndexedDB was in flight.
            if (!pendingRef.current.has(id)) {
              const currentIndex = entriesRef.current.findIndex((e) => e.id === id);
              if (currentIndex !== -1) {
                const current = entriesRef.current[currentIndex];
                const merged = {
                  ...current,
                  updatedAt: saved.updatedAt || current.updatedAt,
                  syncVersion: saved.syncVersion ?? current.syncVersion,
                  isEncrypted: true,
                };
                const next = entriesRef.current.map((item, idx) =>
                  idx === currentIndex ? merged : item
                );
                entriesRef.current = next;
                setEntries(next);
              }
            }

            return true;
          } catch {
            failedIdsRef.current.add(id);

            // Keep the pending snapshot in memory and retry safely later.
            if (!retryTimersRef.current.has(id)) {
              const timer = window.setTimeout(() => {
                retryTimersRef.current.delete(id);
                if (pendingRef.current.has(id) && isOpenRef.current) {
                  persistEntry(id);
                }
              }, RETRY_DELAY_MS);
              retryTimersRef.current.set(id, timer);
            }

            return false;
          }
        });

      saveChainsRef.current.set(id, run);
      run.finally(() => {
        if (saveChainsRef.current.get(id) === run) {
          saveChainsRef.current.delete(id);
        }
        refreshStatus();
      });
      return run;
    },
    [refreshStatus]
  );

  const scheduleSave = useCallback(
    (id) => {
      if (timersRef.current.has(id)) {
        window.clearTimeout(timersRef.current.get(id));
      }
      const timer = window.setTimeout(() => {
        timersRef.current.delete(id);
        persistEntry(id);
      }, SAVE_DEBOUNCE_MS);
      timersRef.current.set(id, timer);
      refreshStatus();
    },
    [persistEntry, refreshStatus]
  );

  const updateEntry = useCallback(
    (id, patch) => {
      const current = entriesRef.current;
      const index = current.findIndex((entry) => entry.id === id);
      if (index === -1) return;

      const existing = current[index];
      // Sealed/unreadable entries must never be overwritten or "repaired" silently.
      if (existing.decryptionFailed) return;

      const updated = {
        ...existing,
        ...patch,
        updatedAt: new Date().toISOString(),
      };

      const next = current.map((entry, idx) => (idx === index ? updated : entry));
      entriesRef.current = next;
      setEntries(next);

      failedIdsRef.current.delete(id);
      const revision = (revisionsRef.current.get(id) || 0) + 1;
      revisionsRef.current.set(id, revision);
      pendingRef.current.set(id, { entry: updated, revision });
      scheduleSave(id);
    },
    [scheduleSave]
  );

  useEffect(() => {
    if (!isOpen) {
      loadGenRef.current += 1;
      loadPromiseRef.current = null;

      for (const timer of timersRef.current.values()) {
        window.clearTimeout(timer);
      }
      timersRef.current.clear();
      for (const timer of retryTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      retryTimersRef.current.clear();

      pendingRef.current.clear();
      saveChainsRef.current.clear();
      revisionsRef.current.clear();
      failedIdsRef.current.clear();
      creatingRef.current.clear();

      entriesRef.current = [];
      setEntries([]);
      setLoading(false);
      setSaveStatus('idle');
      setHasUnsavedChanges(false);
      return undefined;
    }

    const generation = (loadGenRef.current += 1);
    setLoading(true);
    setSaveStatus('idle');

    let promise = loadPromiseRef.current;
    if (!promise) {
      promise = seedWelcomeEntryIfEmpty(cryptoKeyRef.current);
      loadPromiseRef.current = promise;
    }

    promise
      .then((loaded) => {
        if (generation !== loadGenRef.current || !isOpenRef.current) return;
        entriesRef.current = loaded;
        setEntries(loaded);
        setSaveStatus('idle');
        setHasUnsavedChanges(false);
      })
      .catch(() => {
        if (generation !== loadGenRef.current || !isOpenRef.current) return;
        setSaveStatus('error');
      })
      .finally(() => {
        if (generation !== loadGenRef.current || !isOpenRef.current) return;
        setLoading(false);
      });

    return () => {
      // Invalidate this effect run (also makes StrictMode double-invocation safe).
      loadGenRef.current += 1;
    };
  }, [isOpen]);

  const flushAllSaves = useCallback(async () => {
    for (const timer of timersRef.current.values()) {
      window.clearTimeout(timer);
    }
    timersRef.current.clear();
    for (const timer of retryTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    retryTimersRef.current.clear();

    // Attempt every pending revision once. If the user types while a save is
    // in flight, the newer revision gets a second attempt; a revision that
    // actually failed is left pending (and scheduled for retry) so the caller
    // learns the flush did not succeed.
    const attemptedRevisions = new Map();
    for (let pass = 0; pass < 5; pass += 1) {
      const targetIds = [];
      for (const [id, pending] of pendingRef.current) {
        if (attemptedRevisions.get(id) !== pending.revision) {
          attemptedRevisions.set(id, pending.revision);
          targetIds.push(id);
        }
      }

      if (targetIds.length === 0) {
        const chains = Array.from(saveChainsRef.current.values());
        if (chains.length === 0) break;
        await Promise.all(chains.map((run) => run.catch(() => false)));
        const hasNewerPending = Array.from(pendingRef.current).some(
          ([id, pending]) => attemptedRevisions.get(id) !== pending.revision
        );
        if (!hasNewerPending) break;
        continue;
      }

      await Promise.all(
        targetIds.map((id) => persistEntry(id).catch(() => false))
      );
      await Promise.all(
        Array.from(saveChainsRef.current.values()).map((run) =>
          run.catch(() => false)
        )
      );
    }

    const ok = pendingRef.current.size === 0;
    refreshStatus();
    if (ok) {
      setHasUnsavedChanges(false);
      setSaveStatus('saved');
    }
    return ok;
  }, [persistEntry, refreshStatus]);

  // Warn before closing tab/refreshing if debounced or in-flight changes remain
  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (pendingRef.current.size > 0 || saveChainsRef.current.size > 0) {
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
      for (const timer of retryTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  /**
   * Enforces one logical entry per calendar date:
   * If an entry for targetDate already exists, returns its existing entry and index
   * instead of creating a duplicate. Otherwise creates and persists a new entry.
   */
  const createEntry = useCallback(
    async (entryDate) => {
      const targetDate = entryDate || formatLocalDateISO();

      const findByDate = () => {
        const index = entriesRef.current.findIndex((e) => e.entryDate === targetDate);
        if (index === -1) return null;
        return { entry: entriesRef.current[index], index, existed: true };
      };

      const existing = findByDate();
      if (existing) return existing;

      // Deduplicate rapid repeated clicks for the same date while the first
      // creation is still being persisted.
      const inFlightCreation = creatingRef.current.get(targetDate);
      if (inFlightCreation) return inFlightCreation;

      const creation = (async () => {
        const flushed = await flushAllSaves();
        if (!flushed) {
          throw new Error(
            'Unable to save pending changes. The new page was not created.'
          );
        }

        // Re-check after the async flush in case the diary changed meanwhile.
        const existingAfterFlush = findByDate();
        if (existingAfterFlush) return existingAfterFlush;

        const accent =
          BOTANICAL_ACCENTS[entriesRef.current.length % (BOTANICAL_ACCENTS.length - 1)];
        const blank = createBlankEntry({
          entryDate: targetDate,
          botanicalAccent: accent,
        });

        let saved;
        try {
          setSaveStatus('saving');
          saved = await saveEntry(blank, cryptoKeyRef.current);
        } catch (err) {
          setSaveStatus('error');
          throw err;
        }

        // Keep the exact in-memory shape used by loaded entries (no ciphertext
        // fields leaking into UI state), with confirmed persistence metadata.
        const createdEntry = {
          ...blank,
          updatedAt: saved.updatedAt || blank.updatedAt,
          syncVersion: saved.syncVersion || blank.syncVersion,
          isEncrypted: true,
        };

        const combined = sortEntries([...entriesRef.current, createdEntry]);
        const insertedIndex = combined.findIndex((e) => e.id === createdEntry.id);
        entriesRef.current = combined;
        setEntries(combined);
        failedIdsRef.current.delete(createdEntry.id);
        refreshStatus();

        return { entry: createdEntry, index: insertedIndex, existed: false };
      })();

      creatingRef.current.set(targetDate, creation);
      try {
        return await creation;
      } finally {
        if (creatingRef.current.get(targetDate) === creation) {
          creatingRef.current.delete(targetDate);
        }
      }
    },
    [flushAllSaves, refreshStatus]
  );

  const toggleBookmark = useCallback(
    (id) => {
      const target = entriesRef.current.find((e) => e.id === id);
      if (!target || target.decryptionFailed) return;
      updateEntry(id, { isBookmarked: !target.isBookmarked });
    },
    [updateEntry]
  );

  /**
   * Re-reads entries after cloud sync applied remote revisions or a conflict
   * resolution changed IndexedDB. In-memory entries with unsaved edits are
   * preserved so a background sync can never clobber what the user is typing.
   */
  const reloadEntries = useCallback(async () => {
    if (!isOpenRef.current || !cryptoKeyRef.current) return;
    let loaded;
    try {
      loaded = await loadAllEntries(cryptoKeyRef.current);
    } catch {
      return;
    }
    if (!isOpenRef.current) return;

    const protectedIds = new Set([
      ...pendingRef.current.keys(),
      ...saveChainsRef.current.keys(),
      ...timersRef.current.keys(),
    ]);
    const loadedById = new Map(loaded.map((entry) => [entry.id, entry]));
    const merged = [];
    const seen = new Set();
    for (const entry of entriesRef.current) {
      seen.add(entry.id);
      if (protectedIds.has(entry.id)) {
        merged.push(entry);
      } else if (loadedById.has(entry.id)) {
        merged.push(loadedById.get(entry.id));
      }
      // else: the page was deleted remotely; drop it from the open book.
    }
    for (const entry of loaded) {
      if (!seen.has(entry.id)) merged.push(entry);
    }
    const next = sortEntries(merged);
    entriesRef.current = next;
    setEntries(next);
  }, []);

  /**
   * Reports whether the open page (or any page) has in-memory edits that have
   * not yet been confirmed in IndexedDB. The sync engine uses this to defer
   * fast-forwarding over unsaved typing.
   */
  const hasPendingLocalEdit = useCallback((id) => {
    if (!id || id === '*') {
      return (
        pendingRef.current.size > 0 ||
        saveChainsRef.current.size > 0 ||
        timersRef.current.size > 0
      );
    }
    return (
      pendingRef.current.has(id) ||
      saveChainsRef.current.has(id) ||
      timersRef.current.has(id)
    );
  }, []);

  const deleteEntry = useCallback(
    async (id) => {
      if (timersRef.current.has(id)) {
        window.clearTimeout(timersRef.current.get(id));
        timersRef.current.delete(id);
      }
      if (retryTimersRef.current.has(id)) {
        window.clearTimeout(retryTimersRef.current.get(id));
        retryTimersRef.current.delete(id);
      }

      // Wait for any in-flight write for this entry before deleting so it
      // cannot recreate the record after removal.
      const inFlight = saveChainsRef.current.get(id);
      if (inFlight) {
        await inFlight.catch(() => false);
      }

      try {
        await deleteEntryById(id, cryptoKeyRef.current);
      } catch (err) {
        if (pendingRef.current.has(id)) scheduleSave(id);
        setSaveStatus('error');
        throw err;
      }

      if (timersRef.current.has(id)) {
        window.clearTimeout(timersRef.current.get(id));
        timersRef.current.delete(id);
      }
      if (retryTimersRef.current.has(id)) {
        window.clearTimeout(retryTimersRef.current.get(id));
        retryTimersRef.current.delete(id);
      }

      pendingRef.current.delete(id);
      revisionsRef.current.delete(id);
      failedIdsRef.current.delete(id);

      const next = entriesRef.current.filter((e) => e.id !== id);
      entriesRef.current = next;
      setEntries(next);
      refreshStatus();
    },
    [refreshStatus, scheduleSave]
  );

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
    reloadEntries,
    hasPendingLocalEdit,
  };
}
