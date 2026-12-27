// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEntries } from './useEntries';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const storageMocks = vi.hoisted(() => ({
  saveEntry: vi.fn(),
  seedWelcomeEntryIfEmpty: vi.fn(),
  deleteEntryById: vi.fn(),
}));

vi.mock('../services/diaryStorage', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    saveEntry: storageMocks.saveEntry,
    seedWelcomeEntryIfEmpty: storageMocks.seedWelcomeEntryIfEmpty,
    deleteEntryById: storageMocks.deleteEntryById,
  };
});

let idCounter = 0;
function makeEntry(overrides = {}) {
  idCounter += 1;
  return {
    id: overrides.id || `entry-${idCounter}`,
    entryDate: '2026-12-27',
    title: '',
    content: '',
    botanicalAccent: 'fern',
    isBookmarked: false,
    createdAt: '2026-12-27T10:00:00.000Z',
    updatedAt: '2026-12-27T10:00:00.000Z',
    syncVersion: 1,
    isEncrypted: true,
    decryptionFailed: false,
    ...overrides,
  };
}

function defaultSaveImplementation() {
  return async (entry) => ({
    ...entry,
    updatedAt: new Date().toISOString(),
    syncVersion: (entry.syncVersion || 1) + 1,
  });
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setupHook(initialProps) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let current;
  let props = initialProps;

  function Harness(p) {
    current = useEntries(p.cryptoKey, p.isOpen);
    return null;
  }

  const render = async (nextProps = props) => {
    props = nextProps;
    await act(async () => {
      root.render(createElement(Harness, nextProps));
    });
  };

  const unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };

  return {
    render,
    unmount,
    get current() {
      return current;
    },
  };
}

const KEY_1 = { key: 1 };
const KEY_2 = { key: 2 };
const KEY_3 = { key: 3 };

describe('useEntries writing and save queue', () => {
  let hook;

  beforeEach(() => {
    idCounter = 0;
    storageMocks.saveEntry.mockReset();
    storageMocks.seedWelcomeEntryIfEmpty.mockReset();
    storageMocks.deleteEntryById.mockReset();
    storageMocks.saveEntry.mockImplementation(defaultSaveImplementation());
    storageMocks.deleteEntryById.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (hook) {
      await hook.unmount();
      hook = null;
    }
    vi.useRealTimers();
  });

  async function openWith(entries) {
    storageMocks.seedWelcomeEntryIfEmpty.mockResolvedValue(entries);
    hook = setupHook({ cryptoKey: KEY_1, isOpen: true });
    await hook.render();
    await flushPromises();
  }

  it('creates entries at the correct sorted position and reopens an existing date', async () => {
    const dec26 = makeEntry({ id: 'dec-26', entryDate: '2026-12-26' });
    const dec28 = makeEntry({ id: 'dec-28', entryDate: '2026-12-28' });
    await openWith([dec26, dec28]);

    let middle;
    await act(async () => {
      middle = await hook.current.createEntry('2026-12-27');
    });

    expect(middle.existed).toBe(false);
    expect(middle.index).toBe(1);
    expect(middle.entry.id).not.toBe('dec-26');
    expect(middle.entry.id).not.toBe('dec-28');
    expect(middle.entry.entryDate).toBe('2026-12-27');
    expect(hook.current.entries.map((e) => e.entryDate)).toEqual([
      '2026-12-26',
      '2026-12-27',
      '2026-12-28',
    ]);
    expect(hook.current.entries[1].id).toBe(middle.entry.id);
    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);
    expect(storageMocks.saveEntry.mock.calls[0][0].id).toBe(middle.entry.id);

    let reopened;
    await act(async () => {
      reopened = await hook.current.createEntry('2026-12-27');
    });
    expect(reopened.existed).toBe(true);
    expect(reopened.index).toBe(1);
    expect(reopened.entry.id).toBe(middle.entry.id);
    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);

    let last;
    await act(async () => {
      last = await hook.current.createEntry('2026-12-29');
    });
    expect(last.existed).toBe(false);
    expect(last.index).toBe(3);
    expect(hook.current.entries[3].id).toBe(last.entry.id);
  });

  it('deduplicates concurrent creation requests for the same date', async () => {
    const initial = makeEntry({ id: 'dec-26', entryDate: '2026-12-26' });
    await openWith([initial]);

    let resolveSave;
    storageMocks.saveEntry.mockImplementationOnce(
      (entry) =>
        new Promise((resolve) => {
          resolveSave = () =>
            resolve({ ...entry, updatedAt: '2026-12-29T00:00:00.000Z', syncVersion: 2 });
        })
    );

    let p1;
    let p2;
    await act(async () => {
      p1 = hook.current.createEntry('2026-12-29');
      p2 = hook.current.createEntry('2026-12-29');
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);
      resolveSave();
      const results = await Promise.all([p1, p2]);
      expect(results[0].index).toBe(1);
      expect(results[1].index).toBe(1);
      expect(results[0].entry.id).toBe(results[1].entry.id);
      expect(results[0].existed).toBe(false);
    });

    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);
    expect(hook.current.entries).toHaveLength(2);
  });

  it('keeps a failed save pending, retries it, and only marks saved after confirmation', async () => {
    vi.useFakeTimers();
    const entry = makeEntry({ id: 'entry-a', content: 'original' });
    await openWith([entry]);

    storageMocks.saveEntry.mockRejectedValueOnce(new Error('quota exceeded'));

    await act(async () => {
      hook.current.updateEntry(entry.id, { content: 'unsaved words' });
    });
    expect(hook.current.saveStatus).toBe('saving');
    expect(hook.current.hasUnsavedChanges).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(550);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);
    expect(storageMocks.saveEntry.mock.calls[0][0].content).toBe('unsaved words');
    expect(hook.current.saveStatus).toBe('error');
    expect(hook.current.hasUnsavedChanges).toBe(true);
    expect(hook.current.entries[0].content).toBe('unsaved words');

    // Typing more while in error state must queue the newest text.
    await act(async () => {
      hook.current.updateEntry(entry.id, { content: 'newest words' });
    });

    await act(async () => {
      vi.advanceTimersByTime(4000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(2);
    expect(storageMocks.saveEntry.mock.calls[1][0].content).toBe('newest words');
    expect(hook.current.saveStatus).toBe('saved');
    expect(hook.current.hasUnsavedChanges).toBe(false);
    expect(hook.current.entries[0].content).toBe('newest words');
  });

  it('reports manual flush failure and succeeds without losing the latest text', async () => {
    vi.useFakeTimers();
    const entry = makeEntry({ id: 'entry-a', content: 'original' });
    await openWith([entry]);

    storageMocks.saveEntry.mockRejectedValueOnce(new Error('storage offline'));
    await act(async () => {
      hook.current.updateEntry(entry.id, { content: 'draft kept in memory' });
    });

    let failedFlush;
    await act(async () => {
      failedFlush = await hook.current.flushAllSaves();
    });
    expect(failedFlush).toBe(false);
    expect(hook.current.saveStatus).toBe('error');
    expect(hook.current.hasUnsavedChanges).toBe(true);
    expect(hook.current.entries[0].content).toBe('draft kept in memory');

    storageMocks.saveEntry.mockImplementation(defaultSaveImplementation());
    let okFlush;
    await act(async () => {
      okFlush = await hook.current.flushAllSaves();
    });

    expect(okFlush).toBe(true);
    expect(hook.current.saveStatus).toBe('saved');
    expect(hook.current.hasUnsavedChanges).toBe(false);
    expect(storageMocks.saveEntry.mock.calls.at(-1)[0].content).toBe(
      'draft kept in memory'
    );
    expect(hook.current.entries[0].content).toBe('draft kept in memory');
  });

  it('serializes saves and never clobbers text typed while a save is in flight', async () => {
    const entry = makeEntry({ id: 'entry-a', content: 'original' });
    await openWith([entry]);

    let resolveFirst;
    let resolveSecond;
    let activeSaves = 0;
    let maxActiveSaves = 0;
    storageMocks.saveEntry.mockImplementation((savedEntry) => {
      activeSaves += 1;
      maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
      return new Promise((resolve) => {
        const finish = (updatedAt, syncVersion) => {
          activeSaves -= 1;
          resolve({ ...savedEntry, updatedAt, syncVersion });
        };
        if (storageMocks.saveEntry.mock.calls.length === 1) {
          resolveFirst = () => finish('2026-12-27T11:00:00.000Z', 2);
        } else {
          resolveSecond = () => finish('2026-12-27T11:05:00.000Z', 3);
        }
      });
    });

    await act(async () => {
      hook.current.updateEntry(entry.id, { content: 'A' });
    });

    let flushPromise;
    await act(async () => {
      flushPromise = hook.current.flushAllSaves();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);
    expect(storageMocks.saveEntry.mock.calls[0][0].content).toBe('A');

    // Keep typing while the first save is still in flight.
    await act(async () => {
      hook.current.updateEntry(entry.id, { content: 'AB' });
    });
    expect(hook.current.entries[0].content).toBe('AB');

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // The first save resolved without touching the newer local draft.
    expect(hook.current.entries[0].content).toBe('AB');
    expect(hook.current.hasUnsavedChanges).toBe(true);
    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(2);
    expect(storageMocks.saveEntry.mock.calls[1][0].content).toBe('AB');
    expect(resolveSecond).toBeTypeOf('function');

    await act(async () => {
      resolveSecond();
      await flushPromise;
    });

    expect(maxActiveSaves).toBe(1);
    expect(hook.current.entries[0].content).toBe('AB');
    expect(hook.current.entries[0].updatedAt).toBe('2026-12-27T11:05:00.000Z');
    expect(hook.current.entries[0].syncVersion).toBe(3);
    expect(hook.current.saveStatus).toBe('saved');
    expect(hook.current.hasUnsavedChanges).toBe(false);
  });

  it('never overwrites or queues saves for unreadable sealed entries', async () => {
    vi.useFakeTimers();
    const sealed = makeEntry({
      id: 'sealed',
      title: 'Sealed Page (Unable to Decrypt)',
      content: '',
      isBookmarked: false,
      decryptionFailed: true,
    });
    await openWith([sealed]);

    await act(async () => {
      hook.current.updateEntry(sealed.id, { content: 'overwrite attempt' });
      hook.current.toggleBookmark(sealed.id);
      vi.advanceTimersByTime(6000);
    });

    expect(storageMocks.saveEntry).not.toHaveBeenCalled();
    expect(hook.current.entries[0].content).toBe('');
    expect(hook.current.entries[0].isBookmarked).toBe(false);
    expect(hook.current.saveStatus).toBe('idle');
  });

  it('keeps queued text and entry when deletion fails', async () => {
    vi.useFakeTimers();
    const entry = makeEntry({ id: 'entry-a', content: 'original' });
    await openWith([entry]);

    storageMocks.deleteEntryById.mockRejectedValueOnce(new Error('delete failed'));

    await act(async () => {
      hook.current.updateEntry(entry.id, { content: 'keep me' });
    });

    let deleteRejected = false;
    await act(async () => {
      try {
        await hook.current.deleteEntry(entry.id);
      } catch {
        deleteRejected = true;
      }
    });

    expect(deleteRejected).toBe(true);
    expect(hook.current.entries).toHaveLength(1);
    expect(hook.current.entries[0].content).toBe('keep me');
    expect(hook.current.saveStatus).toBe('error');

    await act(async () => {
      vi.advanceTimersByTime(550);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(storageMocks.saveEntry).toHaveBeenCalledTimes(1);
    expect(storageMocks.saveEntry.mock.calls[0][0].content).toBe('keep me');
    expect(hook.current.entries[0].content).toBe('keep me');
  });

  it('does not reload entries when only the cryptoKey object identity changes', async () => {
    const entry = makeEntry({ id: 'entry-a', content: 'kept' });
    await openWith([entry]);
    expect(storageMocks.seedWelcomeEntryIfEmpty).toHaveBeenCalledTimes(1);
    expect(storageMocks.seedWelcomeEntryIfEmpty).toHaveBeenCalledWith(KEY_1);

    await hook.render({ cryptoKey: KEY_2, isOpen: true });
    await flushPromises();

    expect(storageMocks.seedWelcomeEntryIfEmpty).toHaveBeenCalledTimes(1);
    expect(hook.current.entries).toHaveLength(1);
    expect(hook.current.entries[0].content).toBe('kept');

    // Closing clears in-memory entries, reopening reloads with the new key.
    await hook.render({ cryptoKey: KEY_2, isOpen: false });
    expect(hook.current.entries).toEqual([]);

    const reloaded = [makeEntry({ id: 'entry-b', content: 'reloaded' })];
    storageMocks.seedWelcomeEntryIfEmpty.mockResolvedValue(reloaded);
    await hook.render({ cryptoKey: KEY_3, isOpen: true });
    await flushPromises();

    expect(storageMocks.seedWelcomeEntryIfEmpty).toHaveBeenCalledTimes(2);
    expect(storageMocks.seedWelcomeEntryIfEmpty).toHaveBeenLastCalledWith(KEY_3);
    expect(hook.current.entries.map((e) => e.id)).toEqual(['entry-b']);
  });
});
