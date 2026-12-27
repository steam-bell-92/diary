# Backup and Recovery

The Quiet Pages has no server-side key escrow and no password-reset back door. Recovery depends on secrets you hold: your **local passcode** (for a device that has the diary) and/or your **32-character recovery key** (for the diary's encrypted master key). Cloud sync adds availability and device enrollment, not a way to bypass cryptography.

This document explains recovery keys, key changes/rotation, encrypted `.qpages.json` backups, and playbooks for common loss scenarios. Cryptography details are in [ENCRYPTION_ARCHITECTURE.md](ENCRYPTION_ARCHITECTURE.md).

## The recovery key

- **Format:** 160 random bits encoded as 32 Crockford Base32 characters, displayed in eight groups of four (`XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`). Generated once at first setup and whenever rotated.
- **Normalization on entry:** uppercase, dashes/spaces stripped, and common look-alikes mapped (`O → 0`, `I/L → 1`). A valid key is exactly 32 normalized characters.
- **What it protects:** it wraps (does not equal) the random 256-bit AES-GCM master key with PBKDF2-HMAC-SHA256 (210,000 iterations, random 16-byte salt) and AES-GCM. It is independent of the passcode and Google account.
- **Where the wrapped copy lives:** in local IndexedDB meta `wrappedMasterByRecovery`, in exported encrypted backups (`crypto.wrappedMasterByRecovery`), and in the Supabase `diary_accounts.recovery_envelope` column when cloud sync is enabled. The plaintext recovery key is never stored or transmitted.
- **Display:** shown once at setup and again when rotated. Store it offline (paper in a safe, or an offline password manager entry), separate from the device.

The recovery key is used in two different places:

1. **Local recovery on an existing profile** — Lock screen → **Recover with Key**: enter the recovery key and choose a new passcode. The app unwraps the local master key, rewraps it under the new passcode, resets lockout state, and leaves all existing pages intact. The recovery key itself does not change.
2. **New-device cloud enrollment** — Cloud & Devices → **Recover with recovery key**: on a fresh profile signed in to the same Google account, the recovery key unwraps the master key from the cloud `recoveryEnvelope` and installs it locally under a new passcode. See [DEVICE_ENROLLMENT.md](DEVICE_ENROLLMENT.md).

## Changing security settings: what changes what

| Operation | Where | Requires | Re-encrypts pages? | Changes master key / cloud epoch? | Effect on other devices / cloud |
| --- | --- | --- | --- | --- | --- |
| Change passcode | Security → Passcode | Current passcode + new passcode (≥ 6 chars) | No — only rewraps the master key under a fresh salt/IV | No | None. Other devices keep their own passcodes. The cloud stores no passcode wrap. |
| Rotate recovery key | Security → Recovery Key | Current passcode | No — generates a new recovery key and replaces the local recovery wrap | No | If signed in and bound, the app republishes the new recovery envelope to the cloud. Other already-enrolled devices keep their old local recovery wrap until they rotate/re-enroll. |
| Rotate master key | Security → Keys & Cloud | Current passcode **and** current recovery key (or choose “generate new recovery key”), plus unlocked diary with only v2 pages | Yes — every page and tombstone is decrypted, re-encrypted under a new random 256-bit key, verified, and committed atomically | Yes — local epoch increments and the cloud account epoch increments on publish | Other devices become stale (`rekey-required`) and must re-enroll with pairing or the new recovery key. Old-epoch ciphertext stays in Supabase but is unreadable with the new key. |
| Export encrypted backup | Security → Backup & Lock | Unlocked diary | No | No | Local file only; contains ciphertext plus wrapped key metadata. |
| Restore encrypted backup | Lock screen → Restore from backup | Backup file + explicit confirmation, then the backup's passcode/recovery key to unlock | Replaces local encrypted entries | No | Clears pending sync/conflict local state for the previous content; restored pages upload as new roots and may conflict with newer cloud heads. |
| Erase diary | Security → Backup & Lock | Confirmation acknowledgement | Deletes local data | Removes local keys, binding and sync state | Does not delete Supabase rows or revoke the device server-side. Revoke/rotate from another trusted device. |

### Rotating the recovery key

`rotateRecoveryKey(currentPasscode)` in `authService.js`:

1. Verifies the current passcode and unwraps the master key.
2. Generates a fresh 160-bit recovery key.
3. Rewraps the same master key under the new key with a fresh salt and IV and replaces `wrappedMasterByRecovery`.
4. Returns the new recovery key for one-time display; the UI offers copy/download.

`App.jsx` wraps this handler: if the device is signed in and bound to the current user, it calls `useCloud.actions.publishRecoveryKey()`, which reads the fresh local recovery envelope and calls `publish_recovery_envelope` at the current local epoch. The test “publishes a rotated local recovery envelope so only the new key recovers” verifies the cloud envelope really changes and the old key stops working for cloud enrollment.

**Limitations to understand:**

- The old recovery key stops working immediately on this device and, once publish succeeds, for cloud recovery and new-device enrollment. Because the master key did not change, ciphertext encrypted before the rotation can still be decrypted with the old recovery key if someone also has access to an old wrapped envelope (for example another already-enrolled device's local IndexedDB or an older exported backup).
- If the cloud republish fails (offline, expired session, server error), the local rotation still stands. The old cloud envelope remains until a successful publish; retry by signing in/unlocked and using **Rotate Recovery Key** again (or master-key rotation, which publishes a fresh recovery envelope). The local UI result does not include cloud publish status beyond an error surfaced by the hook.
- Other already-enrolled devices keep their own local `wrappedMasterByRecovery`. To make the old recovery key unusable for all synced content, rotate the **master key** and re-enroll trusted devices; erase/re-enroll or rotate on stale devices as appropriate.

## Rotating the master key

Entry point: Security → Keys & Cloud → **Rotate master key**. Implemented by `rotateMasterKeyLocal` and `publishPendingKeyEpoch` in `src/services/keyRotation.js`; orchestrated by `useCloud.actions.rotateMasterKey`, which flushes pending saves first.

### Requirements and refusals

- Diary unlocked (runtime master key present).
- Current passcode verified against `wrappedMasterByPasscode`.
- Either the current recovery key (verified to unwrap to the same master key) or the explicit “generate new recovery key” option.
- Every local entry must be `formatVersion === 2`. If any legacy v1 page exists, rotation refuses with `needsMigration` and changes nothing; upgrade first in Security → Keys & Cloud or Cloud & Devices.

### Phase 1 — atomic local rotation

1. Decrypt and verify every existing entry under the old key in memory, keeping only verified payloads.
2. Generate a brand-new random 256-bit AES-GCM master key.
3. Wrap it under the (possibly new) passcode and the (possibly new) recovery key with fresh salts/IVs.
4. Re-encrypt every entry/tombstone with a fresh IV and the v2 entry AAD, immediately decrypt-verify each new ciphertext against the remembered payload, and abort on any mismatch.
5. In a single IndexedDB read-write transaction over all stores: verify no entry changed while rotation was running (count and ciphertext comparison; otherwise abort), replace all entries, replace both key wraps, increment `localKeyEpoch`, store `pendingEpochPublish` with the new epoch and recovery envelope, reset auth failure state, reset the pull cursor to 0, and clear the outbox, revisions, incoming, conflicts and record-state stores.
6. Only after the transaction commits does the UI adopt the new runtime master key (`replaceCryptoKey` / `onMasterKeyReplaced`). Interruptions before commit leave the old state intact; there is no mixed-key committed state.

### Phase 2 — publish the new epoch

1. If signed in and bound to the current account, `useCloud` calls `publishPendingKeyEpoch`.
2. The helper reads the pending publication. If the account exists, it calls `rotate_account_key` until the server epoch reaches the pending epoch (normally one call), always supplying the new recovery envelope. The SQL RPC checks the caller device is active and `expected_key_epoch` matches the server (optimistic check), increments the account epoch, updates the caller device's epoch, revokes outstanding unconsumed key envelopes from older epochs, cancels pending pairing requests, and stores the new recovery envelope.
3. If no cloud account exists yet (offline rotation before first binding), it registers the device, creates the account at epoch 0 with the new recovery envelope, then advances the epoch to match.
4. On success the pending flag is cleared and `cloudBinding.keyEpoch` is updated. If offline or the call fails, the pending flag remains; the UI shows `epoch-pending` / “Publishing Key” / “Master-key rotation awaiting upload”, and sync retries publication before uploading. The engine does not upload new-epoch revisions until publication succeeds.

### Consequences

- This device re-uploads every v2 record as a fresh epoch root (no parents) after rotation.
- Other enrolled devices at the old epoch remain readable offline with their old key, but cannot sync: their pulls report the newer account epoch and the engine enters `rekey-required`; pushes at the old epoch are rejected by `sync_push`. They must erase the local profile (only after saving anything unsynced locally) and re-enroll via pairing or the new recovery key. Pages previously synced remain readable on those devices until erased; rotation does not erase other devices.
- Export a **new** encrypted backup after rotation if you rely on backups: an older backup is wrapped under the old key/epoch and should not be restored into a rotated cloud context.
- If the new recovery key was generated, save it before leaving the dialog; the old recovery key no longer unwraps the new key on this device or in the cloud envelope.

## Encrypted `.qpages.json` backups

Implemented in `src/services/backupService.js`; UI in Security → Backup & Lock (export) and Lock screen → Restore from backup (import). Backups are always encrypted; plaintext export is not implemented.

### Export

`exportEncryptedBackup()` reads `wrappedMasterByPasscode`, `wrappedMasterByRecovery` and all `entries` records, refuses if key metadata is incomplete or any entry lacks ciphertext/IV, and returns:

```json
{
  "format": "the-quiet-pages-encrypted-backup",
  "version": 1,
  "exportedAt": "ISO timestamp",
  "crypto": {
    "wrappedMasterByPasscode": { "wrappedKey": "...", "iv": "...", "salt": "...", "iterations": 210000, "kdfVersion": 1 },
    "wrappedMasterByRecovery": { "wrappedKey": "...", "iv": "...", "salt": "...", "iterations": 210000, "kdfVersion": 1 }
  },
  "entries": [
    { "id": "...", "entryDate": "YYYY-MM-DD", "createdAt": "...", "updatedAt": "...", "syncVersion": 1, "isDeleted": false, "formatVersion": 2, "isEncrypted": true, "ciphertext": "...", "iv": "..." }
  ]
}
```

- `version` is `2` if any entry is a v2 record, else `1`. v2 tombstones (`isDeleted: true`) are included so deletions survive backup/restore. Legacy v1 soft-deleted records are filtered out.
- The download is named `quiet-pages-backup-YYYY-MM-DD.qpages.json`.
- Not included: passcode/recovery key plaintext, device identity/private key, cloud binding, sync outbox/revision history, sync cursors. Restoring on another browser creates/reuses that browser's own device identity when cloud sync is enabled.
- The backup is **not** additionally passphrase-encrypted. Anyone who obtains the file can attempt offline passcode/recovery-key guessing against the wrapped master key (PBKDF2 210k per guess). Store backups offline/encrypted; protect them like the diary itself.

### Restore

Restore is done from the **lock screen** (not while unlocked), so the restored wraps take effect on the next unlock:

1. Choose **Restore from backup** on the lock screen and select a `.qpages.json` file.
2. `validateEncryptedBackup` checks format marker, version (1 or 2), wrapped-key field shapes, and that every entry is marked encrypted with ciphertext/IV. A preview shows entry count and export date.
3. After explicit confirmation, `restoreEncryptedBackup` replaces `entries` and both key wraps in one transaction, resets auth lockout state, clears the local outbox, conflicts and record baselines, and records the backup format version.
4. Back in the lock screen, unlock with the passcode (or recovery key) that was valid **when that backup was exported**. The app does not keep the previous local passcode.

### Backup restore + cloud sync caveats

- The pull cursor is intentionally retained. Restored pages therefore do not silently overwrite newer cloud heads: they are reconciled as new local roots; if the cloud already has a newer revision for the same page, a conflict is surfaced for review rather than auto-overwritten. Tests cover stale-backup conflicts and restored tombstones.
- Restoring a backup that predates a **master-key rotation** brings back ciphertext and wraps under the old master key while the browser/profile may still carry the newer cloud binding and local epoch. Do not restore an old backup into a rotated cloud-bound profile; keep a post-rotation backup. If you must recover old local-only content, use a fresh browser profile (or erase first), restore there, and decide deliberately whether to bind it as a separate cloud diary (binding to the existing account will be refused with `account-exists` once its account exists).
- If the browser has no cloud binding and the Google account has no cloud account yet, restoring a backup and then using **Enable cloud backup** binds the restored diary as a new cloud account. If the Google account already has an encrypted cloud diary, enable is refused (`account-exists`): enroll this profile via pairing/recovery first, then restore only if you need pages that were never synced (they surface as conflicts if the cloud has newer versions of the same page).
- Erase local data in the current browser before restoring if you want to discard the current local diary; the restore confirmation already replaces it.
- Backups are a point-in-time copy; schedule exports (for example after meaningful writing sessions and after key rotations) and test-restore them in an isolated profile to confirm the passcode/recovery key work.

## Recovery playbooks

### Forgot passcode

- **Same device, have recovery key:** Lock screen → **Recover with Key** → enter the 32-character recovery key → choose a new passcode. Pages stay encrypted and become readable under the new passcode; the recovery key is unchanged. Then optionally rotate the recovery key or master key if you think the old passcode was exposed.
- **Same device, have another still-unlocked device:** on the unlocked device change its passcode; for this locked device, use its local recovery key if available. If no recovery key and passcode forgotten, this profile is unrecoverable — erase it (only if it holds no unsynced pages you need) and re-enroll as a new device via pairing on the unlocked trusted device or the recovery key.
- **Forgot passcode, recovery key also lost:** if some device is still unlocked, immediately add another trusted device, change passcode, rotate the recovery key, and export a fresh encrypted backup. If every copy is locked and both secrets are lost, the ciphertext is unrecoverable by design; there is no server reset.

### Lost recovery key (passcode still known)

- Unlock a device with the passcode, then Security → Recovery Key → **Rotate Recovery Key**. Save the new key offline. If cloud-bound, the new envelope is republished; verify by checking the Cloud modal and performing a fresh recovery-enrollment test on an isolated browser profile with synthetic data if recovery readiness matters.
- Export a fresh encrypted backup so the backup's `wrappedMasterByRecovery` matches the new key.

### Lost or stolen laptop/phone

1. From a trusted unlocked device, open Cloud & Devices → Devices, **revoke** the lost device (if it was enrolled), and **rotate the master key** in Security → Keys & Cloud. Save the new recovery key.
2. If the lost device had the Google session, sign out of that session / secure your Google account (change password, review sessions) and consider signing out sessions in Supabase Auth.
3. Re-enroll any other trusted devices on the new epoch using pairing or the new recovery key. The lost device still retains any pages it previously decrypted or cached locally; remote revocation cannot erase that copy. If the device was locked, its local IndexedDB is protected by the passcode/recovery wrap and OS/browser security.
4. If the stolen device was never enrolled (local-only), there is no server revoke; rotate on a remaining device (or erase via remote device management if available). Treat previously synced pages as exposed if the device was unlocked.

### Google account compromised

- Google sign-in alone cannot decrypt pages or complete enrollment without a trusted device + its passcode or the recovery key. However, an attacker with the account can see device metadata and ciphertext, revoke devices, create pairing requests, and cause denial of service.
- From a trusted unlocked device: revoke unknown devices, rotate the master key (and recovery key if it may be exposed), re-secure the Google account/review sessions, and consider Supabase Auth session revocation. If an unknown device was already approved by someone with your passcode/recovery key, rotate the master key to lock it out of new pages; it still knows pages already downloaded.

### Lost device was the only enrolled device (cloud backup exists)

- On a fresh profile, sign in with Google and use **Recover with recovery key** in Cloud & Devices. Enter the recovery key, choose a new passcode, and let the device pull and decrypt current-epoch pages.
- If the recovery key is also lost, there is no way to recover from the cloud: no trusted device can pair and the recovery envelope cannot be unwrapped. The cloud rows remain ciphertext only.

### Suspect an old backup, recovery key, or device leaked

- Rotate the **master key** with the “generate new recovery key” option from a trusted device. That advances the epoch and makes the old cloud ciphertext unreadable with the old key for new-row verification; re-enroll devices you still trust. Old synced plaintext on an attacker-controlled device cannot be revoked cryptographically — only future pages are protected.
- If a wrapped backup file leaked, an attacker can attempt offline guessing indefinitely. Use a strong passcode; rotate the master key and destroy old backups; remember the old backup remains decryptable with its old passcode/recovery key forever.

## Erasing local data

Security → Backup & Lock → **Erase Diary** (confirmation checkbox) calls `eraseDiaryAndReset`, which deletes the IndexedDB database (`the-quiet-pages-db`) including entries, meta keys, device identity/private key, cloud binding, sync stores and cursors. It does not delete Supabase rows or revoke the device registration; do that first from another trusted device (Devices → Revoke) and rotate the master key if the erased profile may have been compromised. The Supabase Auth session in browser storage is separate from IndexedDB; use **Sign out** in Cloud & Devices if you also want to clear the cloud session.

## Verification status

Automated tests cover encrypted backup validation/restore, recovery-key local rotation, cloud recovery republish, master-key rotation atomicity/rollback, epoch lockout, stale-backup conflicts, restored tombstones, and refusal to rotate with v1 pages (`src/services/diaryStorage.test.js`, `src/services/migration.test.js`, `src/services/cloud/cloudSync.test.js`). Physical-device camera QR scanning and live Supabase OAuth/cloud recovery were not exercised in this environment; follow [SUPABASE_SETUP.md](SUPABASE_SETUP.md) to verify manually.
