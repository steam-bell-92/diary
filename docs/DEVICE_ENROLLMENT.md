# Device Enrollment

Device enrollment adds a browser to an existing encrypted cloud diary without ever sending plaintext or the master key in readable form. It is separate from both Google sign-in and local diary unlock.

## Prerequisites and state separation

| Requirement | First device | New device (pairing) | New device (recovery key) |
| --- | --- | --- | --- |
| Supabase configured + Google signed in | Yes | Yes | Yes |
| Local diary unlocked with master key | Yes | No — enrolled through pairing | No — enrolled through recovery |
| Fresh local profile (no local diary/entries) | No — existing local diary is bound | Yes | Yes |
| Account has existing encrypted diary | No (or binding retry) | Yes | Yes |
| Additional secret | Existing local passcode | Trusted unlocked device + its passcode | 32-character recovery key |

A local diary is bound to exactly one `userId` in meta `cloudBinding`. If the signed-in Google account differs, the UI state is `binding-mismatch` and all cloud actions that could upload or enroll refuse.

## First device: enable cloud backup

Entry point: **Cloud & Devices → Account & Sync → Enable cloud backup** (only shown when signed in, unlocked, not bound, v2 pages).

1. `useCloud.enableCloud` flushes pending autosaves, then calls `initializeCloudAccount` with the current Supabase account, device identity and local DB.
2. It refuses if the local diary has v1 pages (`needs-migration`) or is bound to another user (`binding-mismatch`).
3. It checks the cloud account key. If an account already exists and this local profile was never bound, it refuses with `account-exists` so a separate local diary is never uploaded into an existing encrypted account under a different key.
4. It registers this browser's device identity (random UUID + ECDH P-256 public JWK) through `register_device`.
5. For a new cloud account it publishes the local recovery-wrapped master key via `publish_recovery_envelope` with `allowCreate: true`; the SQL RPC creates `diary_accounts` at epoch 0. No master key or recovery key plaintext is uploaded — only the encrypted recovery envelope.
6. If this local device had rotated its master key offline before ever binding, it publishes the pending epoch so the new cloud account matches.
7. It stores `cloudBinding = { userId, email, keyEpoch, boundAt, updatedAt }`, refreshes local meta and lets the engine upload v2 pages as fresh epoch-0 roots.
8. While a cloud binding exists, `seedWelcomeEntryIfEmpty` skips creating the synthetic welcome page, so a freshly enrolled device does not upload an unwanted welcome entry.

Errors are surfaced in the modal and leave local data untouched. The operation is safe to retry.

## New device: pair with a trusted device (QR / pairing code)

Use this when you still have an unlocked, enrolled device.

### Step 1 — new device generates a code

On the fresh profile, sign in with Google, unlock nothing (no local diary yet), open **Cloud & Devices → Account & Sync → Option 1 · Pair with a trusted device → Generate pairing code**.

- `beginDevicePairing` asserts the local profile has no initialized security and no entries (`local-diary-exists` otherwise; erase safely first if intentional).
- It requires the Google account to already have a cloud account.
- `createPairingRequestData` generates a request id, 24-byte random token, and an ephemeral ECDH P-256 key pair. The ephemeral private key and token are returned to the hook in memory only; the token's SHA-256 hash (`tokenHash`) is what is uploaded in `create_pairing_request`.
- Expiry is **10 minutes** from creation (client and server both enforce expiry).
- The modal renders the payload as a QR (color-styled via `qrcode`) and as copyable `QP-PAIR-1:...` text. It polls `list_pending_key_envelopes` every 2.5 seconds while open and waiting.

### Step 2 — trusted device approves

On the trusted device, be signed in with the same Google account, keep the local diary **unlocked**, and open **Cloud & Devices → Devices → Approve a new device**.

- Scan the QR with the device camera (using `jsqr` frame scanning; camera permission may be denied) or paste the `QP-PAIR-1:...` code.
- Enter the trusted device's local passcode and submit.
- `approvePairingFromCode` decodes the payload and checks local/remote expiry, the local binding user, and fetches the server pairing row via RLS.
- `verifyPairingPayload` checks: matching request id, device id, pending/unconsumed status, min(payload expiry, server expiry) still in the future, token hash matches the scanned token, and both the device public key and ephemeral public key match the server row exactly.
- The trusted device's local key epoch must equal the server request epoch (otherwise it asks you to publish/sync the rotation first).
- `unlockMasterKeyForDevicePairing(passcode)` unwraps an extractable master key locally. It enforces the local progressive lockout and never accepts a Google session as a substitute for the passcode.
- `wrapMasterKeyForDevice` creates a fresh sender ephemeral ECDH P-256 key pair, derives an AES-256-GCM transfer key with ECDH → HKDF-SHA256 (random 16-byte salt, domain-separated `info` including user/request/sender/target/epoch), and encrypts the 32-byte master key with AAD binding the same identifiers. The raw master key bytes are zeroed in a `finally` block after use.
- `approve_pairing_request` stores the envelope, marks the request `approved`, and invalidates it for further approval. A code cannot be approved twice.

### Step 3 — new device finishes enrollment

Back on the new device, while approval is pending the finish button stays disabled. Once the poll sees a pending envelope for this request, the user chooses a **new local passcode** (minimum 6 characters, confirmed) and submits.

- `completeDevicePairing` re-checks the fresh-profile condition, validates the passcode, finds the matching pending envelope for this device, and verifies the account's current epoch matches the envelope epoch.
- `unwrapMasterKeyFromDeviceEnvelope` derives the same transfer key using the new device's in-memory ephemeral private key, verifies AAD/ciphertext with AES-GCM, and imports the master key.
- `installEnrolledMasterKey` installs local security metadata: wraps the master key under the new device's passcode, stores the account recovery envelope locally so offline recovery works, stores the local key epoch and binding metadata. It never persists the master key in plaintext.
- It calls `confirm_device_enrollment` to consume the envelope and activate the device. If that network call fails after local installation, meta `pendingEnrollmentConfirm` records the exact device/envelope ids and returns `confirm-pending`; `useCloud` retries automatically on the next session/identity load or through **retry pending enrollment**. The server envelope remains single-use.
- Once confirmed, the hook adopts the new master key into React state, binds the account, starts the sync engine, pulls current-epoch pages and decrypts them locally. The QR/pairing state is cleared.

## New device: enroll with a recovery key

Use this when no trusted device is available, or after a master-key rotation invalidated old devices.

On a fresh profile signed in with the same Google account, open **Cloud & Devices → Account & Sync → Option 2 · Recover with recovery key**. Enter the 32-character key (normalization accepts lowercase, missing dashes and Crockford look-alikes) and choose/confirm a new local passcode.

`enrollFromRecoveryKey`:

1. Requires a fresh local profile and a valid 32-character recovery key.
2. Reads the account's current `recoveryEnvelope` from the server. If absent/incomplete, returns a clear error.
3. Unwraps the master key locally with the recovery key via PBKDF2+AES-GCM. Failure returns “The recovery key could not unseal this cloud diary.” and installs nothing.
4. Registers the new device identity, installs local passcode wrap + recovery metadata at the account's current key epoch, and binds the account with `enrolledVia: 'recovery-key'`.
5. Adopts the key and syncs, pulling current-epoch pages plus any tombstones.

The recovery key never leaves the browser; only the already-encrypted recovery envelope is downloaded.

## Device management

**Cloud & Devices → Devices** lists devices from `listDevices()` with name, platform, key epoch, last sync, short id, and status.

- **Rename** — active device calls `rename_device` (trimmed 1–80 chars); only the owning user's active device can rename itself.
- **Revoke** — a different device calls `revoke_device(actor, target)`. The actor must be active and cannot revoke itself (“Use Sign out to disconnect this device”). Revoked status blocks sync/key operations; outstanding key envelopes involving the target are revoked. The UI recommends rotating the master key after revoking a lost/stolen device.
- **Remove** — shown for revoked devices. `remove_unused_device` permits pruning only a device owned by `auth.uid()` that is already `revoked` and has no `diary_revisions` or `key_envelopes` history (source or target). Active devices cannot be removed through this RPC (use Sign out to disconnect locally). Devices with cryptographic history stay listed as revoked for audit/referential integrity, so removal can return a clear error for most previously enrolled devices.
- **Sign out** — clears the local Supabase Auth session and stops the engine; it does not erase local diary data or revoke the device.

## Stale devices after master-key rotation

After a master-key rotation is published, other devices remain locally readable with their old key but cannot sync:

- On pull, `sync_pull` returns the account's newer epoch; the engine sets `blockedReason = 'rekey-required'` before applying rows.
- A push from an old device is rejected server-side with an epoch error and classified as `epoch-conflict`/blocked; `sync_pull` also only returns rows at the current epoch.
- Server-side checks also reject a stale device that tries to publish a recovery envelope, rotate the account key, or approve a pairing request (`Device key epoch is stale` / `Trusted device key epoch is stale`). Re-registering the same device id updates only its name/platform and cannot promote it to the new epoch.
- The stale device UI shows **Re-enrollment required** and instructs the user to erase its local diary (only if safe/backed up) and re-enroll via pairing or the new recovery key. Old pages remain readable until then.

## Error and state reference

| Code / state | Meaning / recovery |
| --- | --- |
| `local-diary-exists` | Pairing/recovery enrollment is only allowed on a fresh profile. Erase local diary first if intentional. |
| `binding-mismatch` | Local diary belongs to another Google account. Sign in with the original account or erase this profile. |
| `account-exists` | Google account already holds an encrypted diary. Enroll via pairing or recovery instead of binding this local diary. |
| `needs-migration` | Local diary has v1 pages. Upgrade to v2 in Security → Keys & Cloud. |
| `confirm-pending` | Master key installed locally but server confirmation failed; retry online. |
| `rekey-required` | Cloud epoch newer than local. Re-enroll on a fresh profile with the new key/pairing. |
| `revoked` | Device revoked. Rotate the key on a trusted device; erase/re-enroll this device if appropriate. |

## Tests and unverified areas

`cloudSync.test.js` covers first-device setup, full pairing with plaintext/secret scan of server storage, tamper/expiry/wrong-passcode/replay rejection, single-use confirmation retry, account isolation and account-exists, recovery-key enrollment, recovery-key rotation republish, stale backup conflicts and epoch lockout.

Not verified live: real Google OAuth sessions, camera QR scanning on physical devices, and the SQL RPC constraints against a live Supabase database. The memory backend mirrors these rules for automated tests, but manual acceptance checks in [SUPABASE_SETUP.md](SUPABASE_SETUP.md) are required before production use.
