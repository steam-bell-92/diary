# Sync Architecture

Cloud sync is optional and layered on top of the local encrypted diary. It is implemented in `src/services/syncEngine.js`, with record/envelope crypto in `src/services/syncRecord.js`, account/device orchestration in `src/services/cloud/`, and React lifecycles/actions in `src/hooks/useCloud.js`.

## Design principles

- **Local-first:** editing and saving touch IndexedDB immediately. Sync observes local change notifications and runs asynchronously; no write waits for a network call.
- **Durable outbox:** each pending change is stored encrypted in IndexedDB and survives reloads, offline periods and failed requests.
- **Append-only revision graph per record:** every upload has a client-generated revision id, an optional parent revision id, a key epoch and a frozen encrypted envelope.
- **Idempotent retries:** the envelope is encrypted and persisted before the first upload attempt. A retry sends identical ciphertext/IV/id; the server returns the existing sequence as a duplicate.
- **No silent conflict overwrite:** divergent heads are preserved in local conflict records and never auto-merged or auto-discarded.
- **Epoch-aware:** all rows belong to a key epoch; stale epochs are blocked instead of being decrypted incorrectly or overwritten.

## IndexedDB stores (schema version 3)

| Store | Key path | Purpose |
| --- | --- | --- |
| `entries` | `id` | Local encrypted pages/tombstones (v1 or v2) |
| `meta` | `key` | Key wraps, lockout state, device identity, cloud binding, local key epoch, pending epoch publish, pending enrollment confirmation, sync cursors/last-synced timestamps |
| `syncOutbox` | `revisionId` | Pending encrypted revisions, index by `recordId`; holds frozen `record` + `envelope`, attempts/backoff fields, parent and `resolves` |
| `syncRevisions` | `id` | Known revision rows (local acked and remote processed/unprocessed ciphertext) |
| `syncIncoming` | `id` | Quarantined incoming rows that failed decryption/epoch checks, with reason |
| `syncConflicts` | `id` (record id) | Open conflict per record: base revision, local revision, list of remote head ids, timestamps |
| `syncState` | `recordId` | Last synced revision id and record signature baseline for each page |

Test helpers can switch the active database name so simulated devices run against isolated local databases (`setActiveDatabaseForTests`, `resetActiveDatabaseForTests`). The production database name is `the-quiet-pages-db`.

## Revision lifecycle

1. **Local change:** `saveEntry`, deletion (`deleteEntryById`), v1 migration or backup restore writes `entries` and calls `notifyLocalDiaryChange(recordId or '*')`.
2. **Reconcile:** `handleLocalChange` / `syncNow` runs `reconcileRecord` / `reconcileAllLocal`. If the changed record matches the synced baseline signature, nothing is queued. Otherwise:
   - If there is already an **unsent** outbox item for the record (never attempted/no frozen envelope), local edits replace that pending item in place while preserving its parent chain. This coalesces rapid autosaves while offline.
   - Once an item has been attempted/frozen (or a prior revision exists), a new child revision is created with `parentRevisionId` pointing to the previous outbox item or synced head.
   - Records with open conflicts are not overwritten by routine reconcile.
   - Legacy v1 records set `needsMigration` and block upload/reconcile from syncing until explicitly upgraded.
3. **Pull before push:** `syncNow` serializes operations via an internal queue. It first reconciles, then pulls remote revisions, then pushes the outbox. Pulling first detects divergent remote heads before a stale local outbox extends an old base.
4. **Pull loop:** requests pages up to 200 rows (`MAX_PULL_PAGES = 50`, `sync_pull` server caps at 500). If the returned account epoch differs from the local epoch, sync stops blocked (`rekey-required` if server ahead, `epoch-conflict` if local ahead). Each valid row is handled then the cursor advances and is persisted. Deferred rows (below) leave the cursor before that row.
5. **Handling a remote revision:**
   - Own in-flight revisions still in the outbox are ignored here (the push loop finalizes them); already processed rows and the current synced revision are no-ops.
   - A revision with a mismatched epoch is quarantined in `syncIncoming`; a newer row sets `rekey-required`.
   - The outer envelope is decrypted/authenticated using the row's ids/AAD and the account `userId`. Failure stores the raw row in `syncRevisions` + `syncIncoming` (`decrypt-failed`), marks it processed with a warning, and touches no local page.
   - If a conflict is already open for the record, the new row is added to that conflict's remote heads.
   - If the row is an ancestor of the local synced head, it is marked processed and ignored.
   - If there are no pending local changes and the row descends from the synced head (or there is no synced head), the engine fast-forwards by writing the decrypted remote v2 record into `entries` and advancing record state. **Unsaved local edit guard:** if the in-memory editor currently has unsaved edits for that record, fast-forward is deferred and the cursor does not advance; the next sync retries.
   - Otherwise (local pending edits diverge, or a clean local baseline diverges from another device's head), a conflict is opened and nothing is overwritten.
   - New/changed local records trigger `onEntriesChanged` so React reloads entries while preserving unsaved editor state.
6. **Push loop:** sorts outbox items parents-first. Items for conflicted records or with a blocked parent are skipped. If an item has no envelope yet, one is built with `encryptSyncEnvelope` and stored **before** calling the backend. On success the item is removed, the acked row is stored in `syncRevisions`, and `syncState` advances only if the ack sequence is not older than the current baseline. On failure:
   - `revoked` / `epoch` errors set `blockedReason` and stop pushing.
   - Network errors mark the device offline, keep the item, and stop to preserve order.
   - Other record-level errors increment attempts, schedule retry with exponential backoff `min(60s, 1.5s × 2^attempts)`, and block children whose parent was not accepted.

## Conflict model

An open conflict stores the record id, base revision, local pending revision (if any), one or more remote head revision ids, and detection time. Multiple remote heads can accumulate while unresolved. `describeConflict(recordId)` decrypts the local page and each remote head **locally in memory only**, returning both for review; no plaintext is persisted in the conflict record. Undecryptable remote rows are flagged rather than hidden.

Resolution choices (`resolveConflict(recordId, { choice, remoteRevisionId, mergedFields })`):

- **`keep-local`** — local content remains unchanged; a new local revision is queued with `parentRevisionId` set to the chosen remote head (default: latest sequence) and `resolves` listing all conflicting remote heads. This publishes the local version over the chosen head; the conflict is removed and the revision uploads.
- **`keep-remote`** — refuses if the in-memory editor has unsaved local edits for that record (the user must save or discard them first). Replaces the local entry with the chosen remote record (or tombstone), drops pending outbox items for that record, advances record baseline, removes the conflict. All remote heads are marked processed.
- **`merge`** — creates a new authenticated v2 record from user-edited merged fields via `buildV2RecordFromFields`, stores it locally, and queues it as a new revision parented to the chosen remote head with `resolves` covering the conflicting heads. Timestamps/sync version advance; the merged text becomes the shared new version.
- **`review`** — returns the decrypted comparison without changing anything.

After any resolution, sync runs again and other devices receive the new head on their next pull. Because every side of a conflict is retained as revision rows until resolution, cancelling or closing the dialog loses nothing.

## Deletions and tombstones

Deleting a page keeps an encrypted v2 record with `isDeleted: true` and an empty payload instead of removing it from the sync history. The tombstone is uploaded like any edit and hides the page on other devices via normal fast-forward. A restored backup or stale device that recreates a locally deleted page uploads a new root; when it meets the newer tombstone head, the engine surfaces a conflict instead of resurrecting or re-deleting silently. Tests cover restored-backup tombstones.

## v1 pages and sync blocking

Pages saved before the v2 format have no per-page AAD. `reconcileAllLocal` sets `needsMigration` if any local entry lacks `formatVersion === 2`. `doSync` then sets `blockedReason = 'needs-migration'` and stops before pulling/pushing. The user upgrades via **Security → Keys & Cloud**, **Cloud & Devices**, or `useCloud.actions.upgradeToV2()`, which calls `migrateToV2(masterKey)`, notifies local change listeners, reconciles and resumes sync. `needs-migration` and `epoch-conflict` are retryable blocks that `doSync` re-evaluates; `revoked` and `rekey-required` remain blocked until re-enrollment/rotation handling.

## Engine orchestration in React

`useCloud` creates exactly one engine only when all conditions hold: Supabase configured, auth ready and signed in, diary unlocked (`cryptoKey` present), local binding exists and matches the signed-in `userId`, and durable sync stores are ready. The engine receives `db`, backend, `userId`, `deviceId`, `masterKey`, `keyEpoch`, and callbacks:

- `onStatus` updates `engineStatus`; `cloudState` is derived from auth/binding/epoch/migration/conflict/engine phases.
- `onEntriesChanged` calls `reloadEntries()` from `useEntries`, which merges remote changes while protecting unsaved in-memory edits.
- `hasUnsavedLocalEdit` checks pending editor state, save chains and debounce timers.
- `flushPendingEntries` flushes saves before enabling cloud, rotating keys or resolving conflicts.

Local writes are published to the engine through the diaryStorage local-change event subscription. Backend realtime insert events (`diary_revisions`, `key_envelopes`) and browser `online` / visibility events trigger opportunistic sync, respecting online state and running one sync at a time. Pairing polls for approval/envelopes while a pairing session is open. Actions trigger `syncNow` after enrollment, conflict resolution, upgrade or recovery.

If a local rotation has a pending epoch publish, `syncNow` first calls `publishPendingKeyEpoch`; the engine stays blocked from uploading new-epoch rows until the account epoch matches. When a pending enrollment confirmation exists, the hook retries it on session/identity load.

## Offline and retry behavior

- Cloud/network failure affects only cloud work. Local entries, autosave, navigation, lock and local backups continue normally.
- Failed pushes remain encrypted in the outbox with retry metadata; no plaintext temporary files are created.
- Network errors are classified by `TypeError`/network message and set phase `offline` with no destructive local changes.
- Progress is recoverable after page reload because all sync state is in IndexedDB.
- The engine is disposed on lock, sign-out, binding loss or key replacement, and recreated on the next valid session.

## Server contract

`supabase/migrations/0001_e2ee_sync.sql` implements the server side. The browser backend (`supabaseBackend.js`) only calls RPCs for writes and reads own rows via RLS-scoped selects. The memory backend (`memoryBackend.js`) used by tests mirrors account isolation, device states, epoch checks, single-use envelopes, immutable revision ids and idempotent duplicate pushes.

Key RPCs relevant to sync:

- `sync_push(p_device_id, p_revision_id, p_record_id, p_parent_revision_id, p_key_epoch, p_ciphertext, p_iv, p_client_created_at)` — validates active device, that both the device's recorded epoch and the supplied epoch match the current account epoch, parent belonging to the same record/account, payload/IV bounds, and exact-idempotent duplicates; stores `device_id` from the device row.
- `sync_pull(p_device_id, p_after_seq, p_limit)` — returns current-epoch rows after the caller's cursor ordered by sequence. Because the SQL function returns only the row set, `supabaseBackend.syncPull` also reads `diary_accounts.key_epoch` through the read-own RLS policy (or uses an object-shaped response from the test backend) and returns `{ keyEpoch, revisions }` so the engine can detect a newer epoch even when no rows are pending.

RLS lets authenticated users select only their own rows; direct inserts/updates/deletes are revoked, and only `authenticated` may execute the public RPCs.

## Files

- `src/services/syncEngine.js` — reconciliation, DAG handling, pull/push, conflicts, scheduling.
- `src/services/syncRecord.js` — v2 record building/serialization, outer envelope encrypt/decrypt, signatures.
- `src/services/cloud/supabaseBackend.js` — Supabase RPC/table adapter.
- `src/services/cloud/memoryBackend.js` — deterministic in-memory backend for tests.
- `src/services/cloud/cloudSync.test.js` — multi-device sync, conflict, offline, rotation, tombstone tests.
- `supabase/migrations/0001_e2ee_sync.sql` — schema, RLS, RPCs, realtime publication.

## Verification status

The behavior above is covered by automated tests using `fake-indexeddb` and the memory backend, including create/edit/delete/tombstone propagation, offline retry and dropped-ack idempotency, all conflict resolutions, unsaved-edit deferral, v1 migration block/resume, stale-backup conflict, restored tombstone handling, account isolation, replay/expiry, rotation atomicity and stale-device lockout. The SQL migration and realtime behavior have **not** been executed against a live Supabase/PostgreSQL project in this environment; manual acceptance steps are listed in [SUPABASE_SETUP.md](SUPABASE_SETUP.md).
