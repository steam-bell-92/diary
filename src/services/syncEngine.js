import { STORES } from './database';
import {
  buildV2RecordFromFields,
  decryptRevisionEnvelope,
  decryptStoredRecord,
  encryptSyncEnvelope,
  isV2Record,
  pickStoredRecordFields,
  recordSignature,
} from './syncRecord';

const CURSOR_KEY = '__sync_cursor__';
const ENGINE_META = {
  PULL_CURSOR: 'syncPullCursor',
  LAST_SYNCED_AT: 'syncLastSyncedAt',
};

const DEFAULT_LIMIT = 200;
const MAX_PULL_PAGES = 50;

function newId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `rev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isNetworkError(err) {
  const message = String(err?.message || '');
  return (
    err?.name === 'TypeError' ||
    /network unavailable|failed to fetch|networkerror|load failed/i.test(message)
  );
}

function classifyPushError(err) {
  const message = String(err?.message || '');
  if (/revoked/i.test(message)) return 'revoked';
  if (/epoch/i.test(message)) return 'epoch-conflict';
  return null;
}

function backoffMs(attempts) {
  return Math.min(60_000, 1_500 * 2 ** Math.min(Math.max(attempts, 0), 5));
}

function sortChain(items) {
  // Orders a linear pending chain by parent pointers (root first).
  const byId = new Map(items.map((item) => [item.revisionId, item]));
  const children = new Map();
  for (const item of items) {
    const parent = item.parentRevisionId;
    if (parent && byId.has(parent)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(item);
    }
  }
  const roots = items.filter(
    (item) => !item.parentRevisionId || !byId.has(item.parentRevisionId)
  );
  roots.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const ordered = [];
  const visit = (item) => {
    ordered.push(item);
    for (const child of children.get(item.revisionId) || []) visit(child);
  };
  roots.forEach(visit);
  // Defensive: include any cycle survivors deterministically.
  if (ordered.length < items.length) {
    const seen = new Set(ordered.map((i) => i.revisionId));
    items
      .filter((i) => !seen.has(i.revisionId))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .forEach((i) => ordered.push(i));
  }
  return ordered;
}

function sortAllOutbox(items) {
  const byId = new Map(items.map((item) => [item.revisionId, item]));
  const children = new Map();
  const roots = [];
  for (const item of items) {
    const parent = item.parentRevisionId;
    if (parent && byId.has(parent)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(item);
    } else {
      roots.push(item);
    }
  }
  const byTime = (a, b) =>
    (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
    String(a.createdAt).localeCompare(String(b.createdAt)) ||
    String(a.revisionId).localeCompare(String(b.revisionId));
  roots.sort(byTime);
  const ordered = [];
  const visit = (item) => {
    ordered.push(item);
    for (const child of (children.get(item.revisionId) || []).sort(byTime)) {
      visit(child);
    }
  };
  roots.forEach(visit);
  if (ordered.length < items.length) {
    const seen = new Set(ordered.map((i) => i.revisionId));
    items.filter((i) => !seen.has(i.revisionId)).sort(byTime).forEach((i) => ordered.push(i));
  }
  return ordered;
}

/**
 * Client-side encrypted sync engine.
 *
 * Design properties:
 *  - Local-first: every change writes to IndexedDB first; upload happens only
 *    through the durable outbox and never blocks writing.
 *  - Append-only revision DAG per record. Outbox items are immutable once
 *    their encrypted envelope has been built, so retries are idempotent.
 *  - Conflict-safe: divergent heads are never auto-overwritten; both sides are
 *    preserved until the user explicitly keeps/merges/chooses a side.
 *  - Tombstones are synced as encrypted v2 records with isDeleted=true.
 *  - The pull cursor only advances after each revision is durably handled.
 */
export function createSyncEngine({
  db,
  backend,
  userId,
  deviceId,
  masterKey,
  keyEpoch = 0,
  now = () => Date.now(),
  autoSync = false,
  debounceMs = 700,
  onChange = () => {},
  onStatus = () => {},
  hasUnsavedLocalEdit = () => false,
}) {
  if (!db) throw new Error('Sync engine requires a database handle.');
  if (!backend) throw new Error('Sync engine requires a cloud backend.');
  if (!userId || !deviceId) throw new Error('Sync engine requires account and device identity.');
  if (!masterKey) throw new Error('Sync engine requires an unlocked master key.');

  let disposed = false;
  let opQueue = Promise.resolve();
  let debounceTimer = null;

  const status = {
    phase: 'idle', // idle | syncing | synced | offline | conflict | blocked | error
    syncing: false,
    online: null,
    pendingCount: 0,
    conflictCount: 0,
    incomingCount: 0,
    needsMigration: false,
    blockedReason: null, // rekey-required | revoked | epoch-conflict | account-mismatch
    lastSyncedAt: null,
    lastError: null,
    lastWarning: null,
    cursor: 0,
    keyEpoch,
  };

  const listeners = new Map();
  const on = (event, cb) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(cb);
    return () => listeners.get(event)?.delete(cb);
  };
  const emit = (event, payload) => {
    for (const cb of listeners.get(event) || []) {
      try {
        cb(payload);
      } catch {
        // Listener failures must not break sync.
      }
    }
  };

  const snapshotStatus = () => ({ ...status });

  async function publishStatus() {
    if (disposed) return;
    const open = await db.getAll(STORES.CONFLICTS);
    status.conflictCount = open.filter((c) => c.status === 'open').length;
    status.pendingCount = await db.count(STORES.OUTBOX);
    status.incomingCount = await db.count(STORES.INCOMING);
    const snap = snapshotStatus();
    onStatus(snap);
    emit('status', snap);
  }

  async function setLastSyncedAt(ts) {
    status.lastSyncedAt = ts;
    await db.put(STORES.META, {
      key: ENGINE_META.LAST_SYNCED_AT,
      value: ts,
      updatedAt: new Date(ts).toISOString(),
    });
  }

  async function readCursor() {
    const row = await db.get(STORES.META, ENGINE_META.PULL_CURSOR);
    return Number(row?.value) || 0;
  }

  async function writeCursor(seq) {
    status.cursor = seq;
    await db.put(STORES.META, {
      key: ENGINE_META.PULL_CURSOR,
      value: seq,
      updatedAt: new Date().toISOString(),
    });
  }

  async function pendingForRecord(recordId) {
    const items = await db.getAllFromIndex(STORES.OUTBOX, 'recordId', recordId);
    return sortChain(items);
  }

  async function getState(recordId) {
    return (await db.get(STORES.RECORD_STATE, recordId)) || null;
  }

  async function existsInRevisions(id) {
    return Boolean(await db.get(STORES.REVISIONS, id));
  }

  // -------------------------------------------------------------------------
  // Local reconciliation (durable outbox)
  // -------------------------------------------------------------------------

  async function reconcileRecord(recordId, { keyEpoch: epochOverride } = {}) {
    if (disposed) return;
    if (!recordId || recordId === CURSOR_KEY) return;
    const epoch = epochOverride ?? keyEpoch;

    // Do not touch records with an open conflict: the user's local snapshot is
    // preserved and will be used when resolving.
    const conflict = await db.get(STORES.CONFLICTS, recordId);
    if (conflict?.status === 'open') {
      const localRecord = await db.get(STORES.ENTRIES, recordId);
      if (localRecord) {
        await db.put(STORES.CONFLICTS, {
          ...conflict,
          localRevisionId: (await pendingForRecord(recordId)).slice(-1)[0]?.revisionId || null,
          localUpdatedAt: localRecord.updatedAt || conflict.localUpdatedAt || null,
        });
      }
      return;
    }

    const record = await db.get(STORES.ENTRIES, recordId);
    if (!record) return;
    if (!isV2Record(record)) {
      status.needsMigration = true;
      return;
    }

    const st = (await getState(recordId)) || {
      recordId,
      syncedRevisionId: null,
      syncedSignature: '',
    };
    const pending = await pendingForRecord(recordId);
    const head = pending[pending.length - 1] || null;
    const localSig = recordSignature(record);
    const ts = now();

    if (head) {
      if (recordSignature(head.record) === localSig) return; // already queued

      const headSent = Boolean(head.envelope) || (head.attempts || 0) > 0;
      if (!headSent) {
        if (st.syncedRevisionId && localSig === st.syncedSignature) {
          // Reverted to the already-synced state before anything was sent.
          await db.delete(STORES.OUTBOX, head.revisionId);
          return;
        }
        // Replace the unsent revision in place (same id/parent, no envelope yet).
        await db.put(STORES.OUTBOX, {
          ...head,
          record: pickStoredRecordFields(record),
          envelope: null,
          attempts: 0,
          nextAttemptAt: 0,
          lastError: null,
          updatedAt: new Date(ts).toISOString(),
        });
        return;
      }

      // Head was already (or may have been) sent to the server: create a child
      // revision so the parent hash chain stays valid and retries stay safe.
      await db.put(STORES.OUTBOX, {
        revisionId: newId(),
        recordId,
        parentRevisionId: head.revisionId,
        keyEpoch: epoch,
        record: pickStoredRecordFields(record),
        resolves: [],
        envelope: null,
        attempts: 0,
        nextAttemptAt: 0,
        lastError: null,
        createdAt: new Date(ts).toISOString(),
        createdAtMs: ts,
        updatedAt: new Date(ts).toISOString(),
      });
      return;
    }

    if (st.syncedRevisionId && localSig === st.syncedSignature) {
      return; // clean
    }

    // Brand new local record or edited since last synced head.
    await db.put(STORES.OUTBOX, {
      revisionId: newId(),
      recordId,
      parentRevisionId: st.syncedRevisionId || null,
      keyEpoch: epoch,
      record: pickStoredRecordFields(record),
      resolves: [],
      envelope: null,
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      createdAt: new Date(ts).toISOString(),
      createdAtMs: ts,
      updatedAt: new Date(ts).toISOString(),
    });
  }

  async function reconcileAllLocal({ keyEpoch: epochOverride } = {}) {
    if (disposed) return { needsMigration: false };
    let needsMigration = false;
    const allEntries = await db.getAll(STORES.ENTRIES);
    for (const record of allEntries) {
      if (!isV2Record(record)) {
        needsMigration = true;
        continue;
      }
      await reconcileRecord(record.id, { keyEpoch: epochOverride });
    }
    status.needsMigration = needsMigration;

    // Restore-aware repair: if sync state says a live record was synced but
    // the entry is missing locally (e.g., an older backup was restored), put
    // the synced encrypted revision back instead of uploading a bogus delete.
    const states = await db.getAll(STORES.RECORD_STATE);
    const repaired = [];
    for (const st of states) {
      if (!st.syncedRevisionId || st.recordId === CURSOR_KEY) continue;
      if (await db.get(STORES.ENTRIES, st.recordId)) continue;
      const rev = await db.get(STORES.REVISIONS, st.syncedRevisionId);
      if (!rev) continue;
      try {
        const decoded = await decryptRevisionEnvelope({
          revision: rev,
          masterKey,
          userId,
        });
        if (!decoded.record.isDeleted) {
          await db.put(STORES.ENTRIES, decoded.record);
          const st2 = await getState(st.recordId);
          await db.put(STORES.RECORD_STATE, {
            ...(st2 || { recordId: st.recordId }),
            syncedRevisionId: rev.id,
            syncedSignature: recordSignature(decoded.record),
          });
          repaired.push(st.recordId);
        }
      } catch {
        // Leave for normal pull/recovery; never fabricate local content.
      }
    }
    if (!needsMigration && status.blockedReason === 'needs-migration') {
      status.blockedReason = null;
    }
    if (repaired.length) onChange(repaired);
    await publishStatus();
    return { needsMigration };
  }

  // -------------------------------------------------------------------------
  // Revision graph helpers
  // -------------------------------------------------------------------------

  async function isAncestor(ancestorId, descendantId) {
    if (!ancestorId || !descendantId) return false;
    let current = descendantId;
    let guard = 0;
    while (current && guard < 10_000) {
      if (current === ancestorId) return true;
      const row =
        (await db.get(STORES.REVISIONS, current)) ||
        (await db.get(STORES.OUTBOX, current));
      current = row?.parentRevisionId || null;
      guard += 1;
    }
    return false;
  }

  async function markRevisionProcessed(revision, extra = {}) {
    await db.put(STORES.REVISIONS, {
      ...revision,
      origin: revision.origin || 'remote',
      processed: true,
      ...extra,
    });
  }

  // -------------------------------------------------------------------------
  // Pull
  // -------------------------------------------------------------------------

  async function storeIncoming(revision, reason, detail) {
    await db.put(STORES.INCOMING, {
      id: revision.id,
      revision,
      reason,
      detail: detail || null,
      receivedAt: new Date(now()).toISOString(),
    });
  }

  async function openConflict({ recordId, baseRevisionId, localRevisionId, remoteHeadId }) {
    const existing = await db.get(STORES.CONFLICTS, recordId);
    let heads = existing?.remoteHeadIds ? [...existing.remoteHeadIds] : [];
    if (heads.length > 0) {
      let covered = false;
      const next = [];
      for (const head of heads) {
        if (await isAncestor(head, remoteHeadId)) {
          covered = true; // new revision descends from this head
        } else if (await isAncestor(remoteHeadId, head)) {
          next.push(head); // new revision is older than this head
          covered = true;
        } else {
          next.push(head);
        }
      }
      if (!covered) next.push(remoteHeadId);
      heads = Array.from(new Set(next));
      await db.put(STORES.CONFLICTS, {
        ...existing,
        remoteHeadIds: heads,
        detectedAt: existing.detectedAt || new Date(now()).toISOString(),
        baseRevisionId: existing.baseRevisionId ?? baseRevisionId ?? null,
        localRevisionId: localRevisionId ?? existing.localRevisionId ?? null,
      });
    } else {
      await db.put(STORES.CONFLICTS, {
        id: recordId,
        recordId,
        status: 'open',
        detectedAt: new Date(now()).toISOString(),
        baseRevisionId: baseRevisionId ?? null,
        localRevisionId: localRevisionId ?? null,
        remoteHeadIds: [remoteHeadId],
      });
    }
    status.phase = 'conflict';
    await publishStatus();
  }

  /**
   * Handles one pulled revision. Returns { handled: boolean, deferred?: boolean }.
   * A deferred revision leaves the cursor unadvanced so it is retried later.
   */
  async function handleRemoteRevision(revision) {
    const recordId = revision.recordId;
    const st = (await getState(recordId)) || {
      recordId,
      syncedRevisionId: null,
      syncedSignature: '',
    };

    // Our own in-flight revision pushed through the outbox: the push loop
    // finalizes it (including duplicate responses), so ignore it here.
    if (revision.deviceId === deviceId) {
      const ownPending = await db.get(STORES.OUTBOX, revision.id);
      if (ownPending) {
        return { handled: true };
      }
    }

    const existingRevision = await db.get(STORES.REVISIONS, revision.id);
    if (existingRevision?.processed) return { handled: true };

    if (st.syncedRevisionId === revision.id) {
      await db.put(STORES.REVISIONS, {
        ...revision,
        origin: revision.deviceId === deviceId ? 'local' : 'remote',
        processed: true,
      });
      return { handled: true };
    }

    if (revision.keyEpoch !== keyEpoch) {
      await storeIncoming(revision, 'epoch-mismatch');
      if (revision.keyEpoch > keyEpoch) {
        status.blockedReason = 'rekey-required';
        status.phase = 'blocked';
      }
      return { handled: true };
    }

    const row = {
      ...revision,
      origin: revision.deviceId === deviceId ? 'local' : 'remote',
      processed: false,
    };

    let decoded = null;
    let decryptError = null;
    try {
      decoded = await decryptRevisionEnvelope({
        revision: row,
        masterKey,
        userId,
      });
    } catch (err) {
      decryptError = err;
    }

    if (decryptError) {
      await db.put(STORES.REVISIONS, row);
      await storeIncoming(row, 'decrypt-failed', decryptError.message);
      await markRevisionProcessed(row);
      status.lastWarning =
        'A cloud revision could not be decrypted with this device key. It was kept for review.';
      return { handled: true };
    }

    // Persist the raw ciphertext row (unprocessed) so parent-graph walks can
    // see it; no local entry is touched until all checks below pass.
    await db.put(STORES.REVISIONS, row);

    const pending = await pendingForRecord(recordId);
    const conflict = await db.get(STORES.CONFLICTS, recordId);
    if (conflict?.status === 'open') {
      await markRevisionProcessed(row);
      await openConflict({
        recordId,
        baseRevisionId: conflict.baseRevisionId,
        localRevisionId: pending.slice(-1)[0]?.revisionId || conflict.localRevisionId || null,
        remoteHeadId: revision.id,
      });
      return { handled: true };
    }

    // Old ancestor of what is already applied locally → ignore.
    if (st.syncedRevisionId && (await isAncestor(revision.id, st.syncedRevisionId))) {
      await markRevisionProcessed(row);
      return { handled: true };
    }

    if (pending.length === 0) {
      // Local is clean. Fast-forward only when the remote descends from our
      // synced head (or there is no synced head yet); otherwise it's a fork.
      const canFastForward =
        !st.syncedRevisionId || (await isAncestor(st.syncedRevisionId, revision.id));
      if (canFastForward) {
        if (hasUnsavedLocalEdit(recordId)) {
          return { handled: false, deferred: true };
        }
        const remoteRecord = decoded.record;
        const tx = db.transaction(
          [STORES.ENTRIES, STORES.RECORD_STATE, STORES.REVISIONS],
          'readwrite'
        );
        await tx.objectStore(STORES.ENTRIES).put(remoteRecord);
        await tx.objectStore(STORES.RECORD_STATE).put({
          recordId,
          syncedRevisionId: revision.id,
          syncedSignature: recordSignature(remoteRecord),
        });
        await tx.objectStore(STORES.REVISIONS).put({ ...row, processed: true });
        await tx.done;
        onChange([recordId]);
        return { handled: true };
      }

      // Local is clean but remote diverges from synced head (e.g., two other
      // devices edited concurrently). Preserve all heads for user resolution.
      await markRevisionProcessed(row);
      await openConflict({
        recordId,
        baseRevisionId: st.syncedRevisionId || null,
        localRevisionId: null,
        remoteHeadId: revision.id,
      });
      return { handled: true };
    }

    // Local has unsent/unsent-ack changes. If the remote is already part of
    // the local pending lineage's base (impossible per check above) it was
    // handled; anything else is a genuine divergence.
    const rootPending = pending[0];
    const pendingBase = rootPending.parentRevisionId || null;
    if (pendingBase && (await isAncestor(revision.id, pendingBase))) {
      await markRevisionProcessed(row);
      return { handled: true };
    }

    await markRevisionProcessed(row);
    await openConflict({
      recordId,
      baseRevisionId: st.syncedRevisionId || null,
      localRevisionId: pending.slice(-1)[0]?.revisionId || null,
      remoteHeadId: revision.id,
    });
    return { handled: true };
  }

  async function pullInternal() {
    let cursor = await readCursor();
    status.cursor = cursor;

    for (let page = 0; page < MAX_PULL_PAGES; page += 1) {
      let result;
      try {
        result = await backend.syncPull({
          deviceId,
          afterSeq: cursor,
          limit: DEFAULT_LIMIT,
        });
      } catch (err) {
        if (isNetworkError(err)) {
          status.online = false;
          throw new Error('Network unavailable.');
        }
        throw err;
      }
      status.online = true;

      if (
        result?.keyEpoch !== undefined &&
        result?.keyEpoch !== null &&
        Number(result.keyEpoch) !== keyEpoch
      ) {
        status.blockedReason =
          Number(result.keyEpoch) > keyEpoch ? 'rekey-required' : 'epoch-conflict';
        status.phase = 'blocked';
        await publishStatus();
        return { stopped: true };
      }

      const revisions = Array.isArray(result?.revisions) ? result.revisions : [];
      if (revisions.length === 0) break;

      for (const raw of revisions) {
        // Enforce row shape so a malformed server response cannot crash sync.
        const rev = {
          seq: Number(raw?.seq),
          recordId: raw?.recordId,
          id: raw?.id,
          parentRevisionId: raw?.parentRevisionId || null,
          deviceId: raw?.deviceId,
          keyEpoch: Number(raw?.keyEpoch),
          ciphertext: raw?.ciphertext,
          iv: raw?.iv,
          clientCreatedAt: raw?.clientCreatedAt || null,
        };
        if (
          !Number.isFinite(rev.seq) ||
          typeof rev.id !== 'string' ||
          typeof rev.recordId !== 'string' ||
          typeof rev.deviceId !== 'string' ||
          typeof rev.ciphertext !== 'string' ||
          typeof rev.iv !== 'string' ||
          !Number.isFinite(rev.keyEpoch)
        ) {
          continue;
        }

        const outcome = await handleRemoteRevision(rev);
        if (outcome?.deferred) {
          // Do not advance past deferred revisions; retry on the next sync.
          return { stopped: false, deferred: true };
        }
        if (rev.seq > cursor) {
          cursor = rev.seq;
          await writeCursor(cursor);
        }
      }

      if (revisions.length < DEFAULT_LIMIT) break;
    }

    return { stopped: false };
  }

  // -------------------------------------------------------------------------
  // Push (outbox)
  // -------------------------------------------------------------------------

  async function pushInternal() {
    if (status.blockedReason) return { pushed: 0, skipped: true };
    const all = sortAllOutbox(await db.getAll(STORES.OUTBOX));
    if (all.length === 0) return { pushed: 0 };

    const conflicts = await db.getAll(STORES.CONFLICTS);
    const conflictedRecords = new Set(
      conflicts.filter((c) => c.status === 'open').map((c) => c.recordId)
    );
    const blockedRevisions = new Set();
    let pushed = 0;

    for (const item of all) {
      if (disposed) break;
      if (status.blockedReason) break;

      if (
        conflictedRecords.has(item.recordId) ||
        (item.parentRevisionId && blockedRevisions.has(item.parentRevisionId))
      ) {
        blockedRevisions.add(item.revisionId);
        continue;
      }

      if (item.nextAttemptAt && item.nextAttemptAt > now()) {
        blockedRevisions.add(item.revisionId);
        continue;
      }

      let current = item;
      if (!current.envelope) {
        const envelope = await encryptSyncEnvelope({
          record: current.record,
          masterKey,
          userId,
          deviceId,
          recordId: current.recordId,
          revisionId: current.revisionId,
          parentRevisionId: current.parentRevisionId || null,
          keyEpoch: current.keyEpoch,
          resolves: current.resolves || [],
        });
        current = { ...current, envelope };
        // Persist the frozen envelope BEFORE network I/O so retries reuse the
        // exact same ciphertext and stay idempotent.
        await db.put(STORES.OUTBOX, current);
      }

      const revision = {
        id: current.revisionId,
        recordId: current.recordId,
        parentRevisionId: current.parentRevisionId || null,
        deviceId,
        keyEpoch: current.keyEpoch,
        ciphertext: current.envelope.ciphertext,
        iv: current.envelope.iv,
        clientCreatedAt: current.createdAt,
      };

      try {
        const ack = await backend.syncPush({ deviceId, revision });
        const st = (await getState(current.recordId)) || {
          recordId: current.recordId,
        };
        const existingRev = st.syncedRevisionId
          ? await db.get(STORES.REVISIONS, st.syncedRevisionId)
          : null;
        const ackSeq = ack?.seq ?? null;
        // Advance the synced baseline to this accepted revision unless state
        // already points at a newer server sequence (never regress).
        const stateIsOlder =
          !existingRev ||
          existingRev.seq === null ||
          existingRev.seq === undefined ||
          ackSeq === null ||
          ackSeq >= existingRev.seq;

        const tx = db.transaction(
          [STORES.OUTBOX, STORES.REVISIONS, STORES.RECORD_STATE],
          'readwrite'
        );
        // Only delete the exact revision we sent; a newer child item remains.
        await tx.objectStore(STORES.OUTBOX).delete(current.revisionId);
        await tx.objectStore(STORES.REVISIONS).put({
          ...revision,
          seq: ackSeq ?? current.seq ?? null,
          origin: 'local',
          processed: true,
        });
        if (stateIsOlder) {
          await tx.objectStore(STORES.RECORD_STATE).put({
            ...st,
            recordId: current.recordId,
            syncedRevisionId: current.revisionId,
            syncedSignature: recordSignature(current.record),
          });
        }
        await tx.done;
        pushed += 1;
      } catch (err) {
        const classification = classifyPushError(err);
        if (classification === 'revoked' || classification === 'epoch-conflict') {
          status.blockedReason = classification === 'revoked' ? 'revoked' : classification;
          status.phase = 'blocked';
          status.lastError = err.message || 'Cloud access is blocked.';
          await publishStatus();
          break;
        }
        if (isNetworkError(err)) {
          status.online = false;
          blockedRevisions.add(current.revisionId);
          status.lastError = 'Network unavailable. Changes remain queued and encrypted on this device.';
          await publishStatus();
          break; // Preserve ordering; do not skip ahead while offline.
        }

        // Record-level failure: keep the item, schedule a later retry, and do
        // not push children whose parent was not accepted.
        blockedRevisions.add(current.revisionId);
        const attempts = (current.attempts || 0) + 1;
        const retryAt = now() + backoffMs(attempts);
        await db.put(STORES.OUTBOX, {
          ...current,
          attempts,
          nextAttemptAt: retryAt,
          lastError: err.message || 'Unable to upload revision.',
          updatedAt: new Date(now()).toISOString(),
        });
        status.lastError = err.message || 'Unable to upload a revision. It remains queued.';
      }
    }

    return { pushed };
  }

  // -------------------------------------------------------------------------
  // Orchestration
  // -------------------------------------------------------------------------

  async function runExclusive(work) {
    const run = opQueue.catch(() => {}).then(work);
    opQueue = run.catch(() => {});
    return run;
  }

  async function doSync() {
    if (disposed) return snapshotStatus();
    // 'needs-migration' is re-evaluated by reconcile below; 'epoch-conflict'
    // may have been resolved by publishing a pending local rotation. Both are
    // retryable, unlike 'revoked' / 'rekey-required' which need re-enrollment.
    if (
      status.blockedReason === 'needs-migration' ||
      status.blockedReason === 'epoch-conflict'
    ) {
      status.blockedReason = null;
    }
    if (status.blockedReason) {
      status.phase = 'blocked';
      await publishStatus();
      return snapshotStatus();
    }
    status.syncing = true;
    status.phase = 'syncing';
    status.lastError = null;
    await publishStatus();
    try {
      await reconcileAllLocal();
      if (status.needsMigration) {
        status.blockedReason = 'needs-migration';
        status.phase = 'blocked';
        return snapshotStatus();
      }
      if (!status.blockedReason) {
        // Pull first so divergent remote heads are detected before our stale
        // outbox tries to extend the old base.
        const pulled = await pullInternal();
        if (!pulled?.stopped && !status.blockedReason) {
          await pushInternal();
        }
      }
      if (status.blockedReason) {
        status.phase = 'blocked';
      } else if (status.online === false) {
        status.phase = 'offline';
      } else if (status.conflictCount > 0) {
        status.phase = 'conflict';
        status.online = true;
        await setLastSyncedAt(now());
      } else {
        status.phase = 'synced';
        status.online = true;
        await setLastSyncedAt(now());
      }
    } catch (err) {
      if (isNetworkError(err)) {
        status.online = false;
        status.lastError = 'Network unavailable. Changes remain queued and encrypted on this device.';
        status.phase = 'offline';
      } else {
        const classification = classifyPushError(err);
        if (classification === 'revoked' || classification === 'epoch-conflict') {
          status.blockedReason =
            classification === 'revoked' ? 'revoked' : classification;
          status.phase = 'blocked';
        } else {
          status.phase = 'error';
        }
        status.lastError = err?.message || 'Sync failed. Local changes are safe.';
      }
    } finally {
      status.syncing = false;
      await publishStatus();
    }
    return snapshotStatus();
  }

  function syncNow() {
    return runExclusive(doSync);
  }

  function pushNow() {
    return runExclusive(async () => {
      if (status.blockedReason) return snapshotStatus();
      await reconcileAllLocal();
      await pushInternal();
      await publishStatus();
      return snapshotStatus();
    });
  }

  async function getConflicts() {
    const rows = await db.getAll(STORES.CONFLICTS);
    const open = rows.filter((c) => c.status === 'open');
    const decorated = [];
    for (const c of sortedByDetected(open)) {
      const localRecord = await db.get(STORES.ENTRIES, c.recordId);
      decorated.push({
        ...c,
        localUpdatedAt: localRecord?.updatedAt || c.localUpdatedAt || null,
        remoteHeads: await Promise.all(
          (c.remoteHeadIds || []).map(async (id) => {
            const rev = await db.get(STORES.REVISIONS, id);
            return {
              id,
              seq: rev?.seq ?? null,
              deviceId: rev?.deviceId || null,
              clientCreatedAt: rev?.clientCreatedAt || null,
            };
          })
        ),
      });
    }
    return decorated;
  }

  function sortedByDetected(list) {
    return [...list].sort((a, b) =>
      String(b.detectedAt || '').localeCompare(String(a.detectedAt || ''))
    );
  }

  async function describeConflict(recordId) {
    const conflict = await db.get(STORES.CONFLICTS, recordId);
    if (!conflict || conflict.status !== 'open') {
      throw new Error('Conflict not found.');
    }
    const localRaw = await db.get(STORES.ENTRIES, recordId);
    const local = localRaw
      ? await decryptStoredRecord(localRaw, masterKey).catch(() => null)
      : null;
    const remotes = [];
    for (const id of conflict.remoteHeadIds || []) {
      const rev = await db.get(STORES.REVISIONS, id);
      if (!rev) continue;
      try {
        const decoded = await decryptRevisionEnvelope({ revision: rev, masterKey, userId });
        remotes.push({
          revisionId: rev.id,
          seq: rev.seq ?? null,
          deviceId: rev.deviceId,
          clientCreatedAt: rev.clientCreatedAt || null,
          record: await decryptStoredRecord(decoded.record, masterKey).catch(() => null),
          isDeleted: Boolean(decoded.record.isDeleted),
        });
      } catch {
        remotes.push({
          revisionId: rev.id,
          seq: rev.seq ?? null,
          deviceId: rev.deviceId,
          clientCreatedAt: rev.clientCreatedAt || null,
          record: null,
          isDeleted: false,
          undecryptable: true,
        });
      }
    }
    return {
      conflict,
      local: local
        ? { ...local, deleted: false }
        : { id: recordId, title: 'Deleted locally', content: '', deleted: true },
      remotes,
    };
  }

  async function resolveConflict(
    recordId,
    { choice, mergedFields = null, remoteRevisionId = null } = {}
  ) {
    if (!['keep-local', 'keep-remote', 'merge', 'review'].includes(choice)) {
      throw new Error('Unknown conflict resolution.');
    }
    const conflict = await db.get(STORES.CONFLICTS, recordId);
    if (!conflict || conflict.status !== 'open') {
      throw new Error('Conflict not found.');
    }
    const heads = conflict.remoteHeadIds || [];
    if (heads.length === 0) throw new Error('Conflict has no remote revision.');

    // Default to the most recent remote head if none was specified.
    let primaryId = remoteRevisionId && heads.includes(remoteRevisionId)
      ? remoteRevisionId
      : null;
    const headRows = [];
    for (const id of heads) {
      const rev = await db.get(STORES.REVISIONS, id);
      if (rev) headRows.push(rev);
    }
    if (!primaryId) {
      primaryId = [...headRows].sort(
        (a, b) => (b.seq ?? 0) - (a.seq ?? 0)
      )[0]?.id;
    }
    const primaryRow = headRows.find((r) => r.id === primaryId);
    if (!primaryRow) throw new Error('The conflicting remote revision is unavailable.');

    if (choice === 'review') {
      return describeConflict(recordId);
    }

    const decodedPrimary = await decryptRevisionEnvelope({
      revision: primaryRow,
      masterKey,
      userId,
    });
    const remoteRecord = decodedPrimary.record;
    const ts = now();

    if (choice === 'keep-remote') {
      if (hasUnsavedLocalEdit(recordId)) {
        throw new Error('Save or discard the open page edits before choosing the cloud version.');
      }
      const pending = await pendingForRecord(recordId);
      const tx = db.transaction(
        [STORES.ENTRIES, STORES.OUTBOX, STORES.CONFLICTS, STORES.RECORD_STATE, STORES.REVISIONS],
        'readwrite'
      );
      await tx.objectStore(STORES.ENTRIES).put(
        remoteRecord.isDeleted ? remoteRecord : pickStoredRecordFields(remoteRecord)
      );
      for (const item of pending) {
        await tx.objectStore(STORES.OUTBOX).delete(item.revisionId);
      }
      await tx.objectStore(STORES.CONFLICTS).delete(recordId);
      await tx.objectStore(STORES.RECORD_STATE).put({
        recordId,
        syncedRevisionId: primaryRow.id,
        syncedSignature: recordSignature(remoteRecord),
      });
      for (const row of headRows) {
        await tx.objectStore(STORES.REVISIONS).put({ ...row, processed: true });
      }
      await tx.done;

      onChange([recordId]);
      await publishStatus();
      scheduleSync();
      return { ok: true, choice };
    }

    // keep-local or merge: keep local content and publish a new revision
    // parented to the chosen remote head, which supersedes the conflict.
    const localRaw = await db.get(STORES.ENTRIES, recordId);
    if (!localRaw || !localRaw.isEncrypted) {
      throw new Error('Local page is missing or unreadable; choose the cloud version instead.');
    }

    let finalRecord = pickStoredRecordFields(localRaw);
    if (choice === 'merge') {
      if (!mergedFields) {
        throw new Error('Merged entry fields are required for a manual merge.');
      }
      finalRecord = await buildV2RecordFromFields(
        {
          id: recordId,
          entryDate: mergedFields.entryDate || localRaw.entryDate,
          createdAt: localRaw.createdAt,
          updatedAt: new Date(ts).toISOString(),
          syncVersion: Math.max(localRaw.syncVersion || 1, remoteRecord.syncVersion || 1) + 1,
          isDeleted: false,
          title: mergedFields.title ?? '',
          content: mergedFields.content ?? '',
          botanicalAccent: mergedFields.botanicalAccent || 'fern',
          isBookmarked: Boolean(mergedFields.isBookmarked),
        },
        masterKey
      );
    }

    const pending = await pendingForRecord(recordId);
    const nextRevisionId = newId();
    const tx = db.transaction(
      [STORES.ENTRIES, STORES.OUTBOX, STORES.CONFLICTS, STORES.RECORD_STATE, STORES.REVISIONS],
      'readwrite'
    );
    if (choice === 'merge') {
      await tx.objectStore(STORES.ENTRIES).put(finalRecord);
    }
    for (const item of pending) {
      await tx.objectStore(STORES.OUTBOX).delete(item.revisionId);
    }
    await tx.objectStore(STORES.CONFLICTS).delete(recordId);
    await tx.objectStore(STORES.RECORD_STATE).put({
      recordId,
      syncedRevisionId: primaryRow.id,
      syncedSignature: recordSignature(remoteRecord),
    });
    await tx.objectStore(STORES.OUTBOX).put({
      revisionId: nextRevisionId,
      recordId,
      parentRevisionId: primaryRow.id,
      keyEpoch,
      record: finalRecord,
      resolves: heads,
      envelope: null,
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      createdAt: new Date(ts).toISOString(),
      createdAtMs: ts,
      updatedAt: new Date(ts).toISOString(),
    });
    for (const row of headRows) {
      await tx.objectStore(STORES.REVISIONS).put({ ...row, processed: true });
    }
    await tx.done;

    if (choice === 'merge') onChange([recordId]);
    await publishStatus();
    scheduleSync();
    return { ok: true, choice, revisionId: nextRevisionId };
  }

  // -------------------------------------------------------------------------
  // Local change hooks & scheduling
  // -------------------------------------------------------------------------

  async function handleLocalChange(recordId) {
    if (disposed) return;
    if (!recordId || recordId === '*') {
      await reconcileAllLocal();
    } else {
      await reconcileRecord(recordId);
    }
    await publishStatus();
    scheduleSync();
  }

  function scheduleSync(delay = debounceMs) {
    if (!autoSync || disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (disposed) return;
      syncNow().catch(() => {});
    }, delay);
    // Do not hold Node processes open solely for a debounce timer in tests.
    if (typeof debounceTimer?.unref === 'function') debounceTimer.unref();
  }

  async function refreshStatusFromStorage() {
    status.cursor = await readCursor();
    const last = await db.get(STORES.META, ENGINE_META.LAST_SYNCED_AT);
    if (last) status.lastSyncedAt = last.value;
    const conflicts = await db.getAll(STORES.CONFLICTS);
    status.conflictCount = conflicts.filter((c) => c.status === 'open').length;
    status.pendingCount = await db.count(STORES.OUTBOX);
    status.incomingCount = await db.count(STORES.INCOMING);
    if (status.conflictCount > 0 && status.phase === 'idle') status.phase = 'conflict';
    onStatus(snapshotStatus());
    emit('status', snapshotStatus());
  }

  function dispose() {
    disposed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    listeners.clear();
  }

  const unsubscribeLocal = backend?.subscribeRevisions
    ? null
    : null;

  const engine = {
    on,
    getStatus: snapshotStatus,
    refreshStatusFromStorage,
    reconcileRecord,
    reconcileAllLocal,
    syncNow,
    pushNow,
    handleLocalChange,
    getConflicts,
    describeConflict,
    resolveConflict,
    dispose,
    get disposed() {
      return disposed;
    },
    _unsubscribeLocal: unsubscribeLocal,
  };

  return engine;
}
