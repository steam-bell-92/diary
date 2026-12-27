# Security Overview

The Quiet Pages is a local-first, end-to-end encrypted diary. Optional cloud backup and multi-device sync use Supabase for Google sign-in, ciphertext storage and coordination, but **no diary plaintext or decryption secret is ever sent to Supabase**.

This document summarizes guarantees, implementation controls and limitations. Detailed cryptography is in [ENCRYPTION_ARCHITECTURE.md](ENCRYPTION_ARCHITECTURE.md), sync in [SYNC_ARCHITECTURE.md](SYNC_ARCHITECTURE.md), enrollment in [DEVICE_ENROLLMENT.md](DEVICE_ENROLLMENT.md), and adversary analysis in [THREAT_MODEL.md](THREAT_MODEL.md).

## Core guarantees

1. **Local-first writing.** Every edit is encrypted and persisted to IndexedDB before any network work. Sync failures never delete or roll back local content.
2. **Fail-closed cryptography.** If Web Crypto (`crypto.subtle` + secure random) is unavailable, the app refuses to initialize, unlock, encrypt, sync or save; it never falls back to plaintext.
3. **No plaintext in the cloud.** Titles, bodies, page dates, accents, bookmarks, deletion payloads, passcodes, recovery keys and master keys never leave the browser in readable form. Uploaded rows contain ciphertext, IVs, random identifiers, key epochs, public keys and minimal coordination metadata.
4. **Google sign-in is not diary unlock.** An OAuth session identifies the storage account only. It does not supply or unwrap the master key. Unlocking always requires the local passcode (or local recovery flow) on that device.
5. **Device enrollment never overwrites an existing local diary.** Pairing and recovery enrollment are allowed only on a fresh/uninitialized local profile. First-time cloud binding refuses if the Google account already holds an encrypted diary with a different key.
6. **Conflicts preserve both versions.** The engine never auto-overwrites divergent heads; a user explicitly chooses local, cloud, or a manual merge.
7. **One Google account per local diary.** A local IndexedDB profile binds to a single `userId`; signing in as another account surfaces an account mismatch and uploads nothing.
8. **Master-key rotation invalidates stale devices.** Rotation generates a new random 256-bit key, atomically re-encrypts all v2 records, advances the account key epoch, and blocks stale devices from syncing until re-enrollment.

## What the server can see

With cloud sync enabled, Supabase stores or processes:

- Google account identity (user id, email, name/avatar metadata from OAuth) and session tokens.
- Device metadata: random device id, user-chosen device name, platform label, public ECDH P-256 JWK, registration/last-sync/revocation timestamps, key epoch, status.
- Encrypted diary revisions: random revision id, record id (random entry UUID), parent revision id, sender device id, key epoch, ciphertext, IV, client/server timestamps, sequence number.
- Recovery envelope: PBKDF2 salt, iterations, IV and wrapped-master-key ciphertext (not the recovery key or master key).
- Pairing metadata: device name/platform, public keys (device + ephemeral), SHA-256 hash of the one-time token, expiry/status, and an encrypted key envelope containing the master key under ECDH+HKDF+AES-GCM.

The server does **not** receive: page title/content/date/bookmark/accent, local passcode, recovery key, unwrapped master key, device private keys, or pairing token plaintext. Entry metadata such as record ids and update timestamps is present in ciphertext headers for the sync graph; the page's editable date and private fields are inside authenticated ciphertexts.

## Cryptographic controls (summary)

| Purpose | Primitive |
| --- | --- |
| Page and sync payload encryption | AES-256-GCM, fresh 96-bit random IV per encryption, deterministic AAD |
| Passcode / recovery key wrapping | PBKDF2-HMAC-SHA256, 210,000 iterations, 128-bit random salt, AES-256-GCM key wrap |
| Recovery key | 160-bit random secret, Crockford Base32, 32 characters in 8 groups of 4 |
| Pairing key transfer | ECDH P-256 → HKDF-SHA256 → AES-256-GCM with domain-separated AAD |
| Pairing token storage | SHA-256 hash server-side; plaintext only in the one-time QR/code and device memory |
| Revision identity | Client-generated UUID; server `sync_push` is idempotent and rejects id reuse with different ciphertext |

AAD bindings:

- Entry: `["qp-entry", 2, id, entryDate, createdAt, updatedAt, syncVersion, isDeleted]`
- Sync envelope: `["qp-sync-envelope", 1, userId, deviceId, recordId, revisionId, parentRevisionId, keyEpoch]`
- Device key envelope: `["qp-device-key-envelope", 1, userId, requestId, targetDeviceId, senderDeviceId, keyEpoch]`
- Pairing HKDF info: `the-quiet-pages/pairing-key-transfer/v1|userId|requestId|senderDeviceId|targetDeviceId|keyEpoch`

## Server-side enforcement (Supabase migration)

`supabase/migrations/0001_e2ee_sync.sql` defines:

- Tables: `diary_accounts`, `devices`, `pairing_requests`, `key_envelopes`, `diary_revisions`.
- RLS enabled on all tables with `SELECT` policies restricted to `user_id = auth.uid()`.
- Direct `INSERT`/`UPDATE`/`DELETE` privileges revoked from `authenticated`; `anon` has no table access.
- All writes and sensitive reads go through `SECURITY DEFINER` RPCs with `search_path = public, pg_temp`, granted only to `authenticated`:
  - `register_device` — never accepts a user id; binds device id to `auth.uid()`; rejects cross-account ids, revoked devices, and public-key changes; can activate an existing pending device or register a new device at the account's current epoch. Re-registering an already active device only updates name/platform and never promotes its recorded key epoch.
  - `publish_recovery_envelope` — active device whose recorded key epoch matches the account, plus current epoch check; account creation only when explicitly allowed.
  - `rotate_account_key` — active device whose recorded key epoch matches the account; optimistic `expected_key_epoch` check; increments epoch, updates the caller device's epoch, revokes outstanding key envelopes from older epochs, cancels pending pairing requests, and stores the new recovery envelope. Other devices keep their old local epoch but are blocked by epoch checks on push/pull.
  - `rename_device`, `remove_unused_device`, `revoke_device` — ownership checks; `remove_unused_device` only prunes already-revoked devices with no revision or key-envelope history; `revoke_device` rejects self-revocation and invalidates outstanding pairing envelopes.
  - `create_pairing_request` — requires account and fresh pending device, stores token hash and public keys, enforces expiry.
  - `approve_pairing_request` — trusted device must be active and at the account's current key epoch; request must be unexpired, pending, same account, matching device and key epoch; stores one envelope and marks request approved.
  - `list_pending_key_envelopes` — returns only this device's unconsumed, unrevoked, unexpired envelopes.
  - `confirm_device_enrollment` — single-use activation of a pending device by consuming its envelope; idempotency/replay is rejected.
  - `sync_push` — active device whose recorded key epoch matches the account, matching payload epoch, payload bounds, valid parent belonging to the same record, immutable duplicate handling; stores device id from the authenticated device record, not from the payload.
  - `sync_pull` — active device; returns only current-epoch revisions for `auth.uid()` after the cursor, bounded page size. The browser backend also reads the account's current `key_epoch` via read-own RLS so the sync engine can block stale devices as soon as the epoch differs.
- `_valid_jwk` rejects private key material (`d`) and non-P-256 curves.
- Realtime publication adds `diary_revisions` and `key_envelopes` when the `supabase_realtime` publication exists; payloads are ciphertext/metadata only.

## Honest security limitations

### If your Google/Gmail account is compromised
- The attacker can sign in to the app as you and see your device list, pairing requests, ciphertext and public keys, and can revoke/rename devices or attempt denial of service.
- They **cannot decrypt existing pages** from the cloud, because Google OAuth does not provide the master key, passcode or recovery key.
- They cannot complete pairing approval without a trusted, unlocked enrolled device **and its passcode**, and cannot recover a fresh device without the 32-character recovery key.
- If they also control an already-enrolled browser profile or device (e.g., a stolen unlocked laptop with a live session), they can read what that device can read. Revoke the device and rotate the master key from a trusted device.
- Session tokens in the browser are bearer credentials; protect your OS account and browser profile.

### If Supabase (or its database/backups) is compromised
- The attacker obtains ciphertext, IVs, public keys, account email, device names/platforms, timestamps, IP/request metadata visible to the service, and encrypted recovery envelopes / key envelopes.
- They cannot read page content, titles, dates or other private fields without the master key, passcode or recovery key. PBKDF2 at 210k iterations raises offline guessing cost for passcodes, but weak passcodes remain guessable if the wrapped key and recovery envelope are stolen.
- An active attacker controlling the service could attempt rollback/withholding, tamper with ciphertext (AES-GCM authentication fails), or inject metadata (AAD and server validation reject many mutations). They could also impersonate the OAuth provider responses to the client; a fully malicious server can deny service or feed stale ciphertext, but cannot forge valid ciphertext without the key.
- If Supabase secrets/service-role credentials are leaked, the attacker bypasses RLS/RPC checks and can alter/delete rows or register/revoke devices, but still lacks decryption keys. Do not put service-role keys in Vite env; keep them only in server-side tooling.
- Supply-chain compromise of the web app or browser extension can steal keys while unlocked; this is outside the Supabase trust boundary.

### If a laptop or phone is stolen
- **Locked device:** local data is encrypted at rest in IndexedDB with the master key wrapped by the passcode/recovery key; an attacker must guess the passcode offline or obtain the recovery key. Browser/OS disk encryption and a strong passcode are important. The wrapped key is accessible to code running as the user/browser profile.
- **Unlocked/open device or stolen with live session:** the in-memory master key allows reading pages and, if cloud sync is active, syncing as that enrolled device. JavaScript cannot guarantee zeroing every copy after lock. Remotely revoke the device and **rotate the master key** from a trusted device so new pages use a key the stolen device cannot derive. Previously synced pages already on that device (or in its browser storage/screenshots) cannot be remotely erased.
- A stolen *un-enrolled* device may still hold an older local diary; revoking blocks sync, rotation protects only new epoch data as described above.

### Revocation limits and key rotation
- Revoking a device sets its server status to `revoked`; `sync_push`/`sync_pull` and key-envelope operations reject it.
- **Important:** the revoked device's own id is rejected, and re-registering that id does not change its recorded key epoch or restore it. However, a revoked device that still has valid Google OAuth credentials can create a *new* browser/device identity and register it on the same account (the server cannot distinguish that from a legitimate new browser using the same Google account). Before rotation, that new device is active at the account's current (old) key epoch, so it could pull old-epoch ciphertext that it already has access to and write stale or conflicting data. After rotation, a new registration is recorded at the new epoch, but the device still lacks the new master key: it can fetch new-epoch ciphertext (unreadable) and push undecryptable garbage at the current epoch, which conflicts/quarantine or DoS handling must absorb.
- After losing a device or suspecting compromise, **rotate the master key**. Rotation advances the account epoch, revokes outstanding pairing envelopes and cancels pending pairings. The stale device id cannot publish a recovery envelope, rotate the account key, approve a pairing request, or push revisions at the new epoch. Honest stale clients see the newer account epoch from `sync_pull` and block sync (`rekey-required`), and even a modified client that reads new-epoch rows receives only ciphertext encrypted under the new master key it does not possess. Re-enrolling requires fresh pairing (trusted device + passcode) or the new recovery key. The compromised device still retains copies of pages it had already decrypted. It can still cause availability problems by registering nuisance devices, producing conflicting garbage ciphertext, or attempting sync denial of service until the account owner revokes/removes devices and reviews conflicts, but it cannot read new-epoch pages or forge valid new-epoch ciphertext without the new key.
- Removing unused devices is refused once a device has revision/envelope history, preserving audit/history references.

### Lost recovery key
- The recovery key is not stored in plaintext on any server. The cloud stores only an encrypted recovery envelope wrapped by that key. Losing the recovery key while forgetting the passcode makes the diary unrecoverable.
- If you still have an unlocked device/passcode, you can generate a new recovery key or rotate the master key from **Security → Recovery Key / Keys & Cloud**. Rotating the local recovery key republishes the cloud recovery envelope when signed in and bound; if offline, retry while bound to update the cloud copy.
- Keep the recovery key offline (printed/offline password manager), separate from the device.

### Forgotten passcode
- There is no password reset backdoor. If the diary is unlocked on an enrolled device, you can change the passcode there, rotate the recovery key, or enroll another device with a trusted device code. If locked out, recover with the recovery key (locally) and then set a new passcode.
- If both passcode and recovery key are lost, data is cryptographically unrecoverable. Erasing the local diary and re-enrolling from the cloud requires the recovery key or a trusted unlocked device; neither bypasses the cryptography.

### Other platform limits
- **Browser memory:** while unlocked, the master key and decrypted pages necessarily exist in JavaScript memory. Locking removes app references, but JS engines/GC, browser extensions, devtools, crash dumps or malicious scripts can retain copies. Use a trusted device/browser and lock when unattended.
- **Client-side rate limiting:** progressive lockout after failed passcode attempts is stored locally and deters casual guessing; it is not a tamper-proof hardware boundary. An attacker with IndexedDB can edit that state; the real protection is PBKDF2 cost + strong passcode.
- **Recovery-key entropy:** 160 bits; strong, but clipboard/history/screenshot leakage is a practical risk. Clear clipboard where possible and store offline.
- **XSS/supply chain:** dependencies and the served bundle are trusted code. Keep dependencies updated, avoid untrusted browser extensions, and serve over HTTPS with a sensible CSP.
- **Denial of service / availability:** a compromised account/service can withhold rows or block sync; local writing remains available and queued in IndexedDB.
- **Metadata leakage:** record identifiers, device names, timestamps, counts and ciphertext sizes are visible server-side; ciphertext length can approximate page size.

## Verification status

- Unit/integration tests (Vitest + fake-indexeddb + memory backend) cover crypto round trips, tamper rejection, pairing constraints, replay/expiry, account isolation, conflict handling, tombstones, offline retries, rotation atomicity/epoch lockout, recovery key republish and UI smoke.
- The in-memory backend mirrors the intended server rules, but **live PostgreSQL migration execution and live Supabase/Google OAuth behavior were not run in this environment** (no credentials / no running database). Validate them manually using [SUPABASE_SETUP.md](SUPABASE_SETUP.md).
- No security review or penetration test has been performed; this document is an engineering description, not an independent audit.
