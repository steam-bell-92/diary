# Threat Model

This document states what The Quiet Pages protects, against whom, and where the limits are. It is an engineering threat model, not an independent security audit or penetration test.

## System in one paragraph

The browser is the trust boundary. The diary is stored encrypted in IndexedDB, and every private payload is encrypted/decrypted with Web Crypto using a random 256-bit AES-GCM master key. The master key is wrapped under a user passcode and under a random 160-bit recovery key. An optional Supabase backend (Google OAuth via Supabase Auth) stores only ciphertext, public keys, encrypted key/recovery envelopes, and coordination metadata. New devices obtain the master key by an authenticated ECDH key transfer approved on a trusted unlocked device, or by unwrapping the cloud recovery envelope with the recovery key. The server is not trusted for confidentiality or integrity of diary content.

## Assets

| Asset | Where it lives | Protection goal |
| --- | --- | --- |
| Diary titles, bodies, dates, accents, bookmarks, deletion payloads | Browser IndexedDB and sync envelopes, always encrypted | Confidentiality, integrity, freshness/ordering |
| Master key (256-bit AES-GCM) | In memory only while unlocked; wrapped in IndexedDB/backup/cloud | Confidentiality |
| Passcode | Never stored; used locally for PBKDF2 wrap | Confidentiality |
| Recovery key (160-bit Crockford Base32) | Shown once to the user; never stored/transmitted in plaintext; wraps master key | Confidentiality |
| Device ECDH P-256 private key | Local IndexedDB meta (`deviceIdentity`); never uploaded | Confidentiality |
| Pairing token / ephemeral private key | Device memory only (token hash uploaded) | Confidentiality, single use |
| Google/Supabase session tokens | Browser storage managed by Supabase JS | Confidentiality; scope limited to cloud account |
| Ciphertext, revision graph, epoch, device metadata | Supabase tables / local sync stores | Integrity (tamper-evident), availability |
| Account email, device names/platform, timestamps, sizes, IP | Supabase / Google / hosting logs | Privacy (metadata leakage acknowledged) |

## Trust boundaries and assumptions

- **Trusted:** the browser runtime, the OS/device security, the served web app code and its dependencies, and the user's handling of the passcode and recovery key.
- **Untrusted for content confidentiality/integrity:** the network, Supabase (database, backups, service-role operators, logs), Google as identity provider, and any other device that is not currently trusted/unlocked.
- **Trusted once enrolled:** an enrolled device holds the current-epoch master key and can decrypt all current-epoch pages and upload validly encrypted revisions. Enrollment is the trust decision point; revoking/rotating is the remedy.
- **Out of scope:** a compromised endpoint/browser/extension while the diary is unlocked; a malicious OS keylogger; coerced disclosure; traffic analysis resistance; hiding the existence/size/timing of synced records from the server.

## Adversaries and mitigations

### 1. Network attacker / malicious Wi-Fi / TLS interception

- **Capabilities:** observe or modify traffic between the browser, Supabase, and Google.
- **Mitigations:** HTTPS/WSS to Supabase and Google (required for Web Crypto outside localhost); all private payloads are encrypted client-side before upload; AES-GCM with AAD over `["qp-sync-envelope", 1, userId, deviceId, recordId, revisionId, parentRevisionId, keyEpoch]` authenticates routing metadata; direct table writes are revoked so a network attacker cannot bypass RPC validation even with the publishable key; RLS requires a valid user JWT.
- **Limits:** traffic metadata (timing, sizes, destination) is visible; TLS termination is trusted at the endpoint; a malicious proxy that injects modified JavaScript into the served app is equivalent to endpoint compromise.

### 2. Compromised or malicious Supabase (database, backups, operators, service-role)

- **Capabilities:** read/modify/delete/withhold all rows, inspect backups, issue arbitrary SQL, act as any user to the database, observe account email and sync metadata, possibly serve stale rows.
- **Confidentiality:** the server never receives plaintext page fields, passcode, recovery key, master key, or device private keys. It stores AES-GCM ciphertexts, public keys, PBKDF2 salt/iteration/IV/wrapped-key envelopes, token hashes, and metadata. Without the master key or a successful passcode/recovery-key guess, content stays unreadable.
- **Integrity/tamper-evidence:** ciphertext, IV, ids, parent, device, account, and epoch are bound into AAD; a modified or transplanted row fails authentication and is quarantined (`syncIncoming`) without touching local pages. `sync_push` is idempotent and rejects revision-id reuse with different content; parents must belong to the same record/account. Removing rows or withholding updates is a denial of service, not a content compromise.
- **Offline guessing:** a stolen database exposes the wrapped master key (passcode wrap and recovery envelope). PBKDF2-HMAC-SHA256 at 210,000 iterations raises the cost per guess; a strong passcode/passphrase is essential. The recovery key has 160 bits of entropy and is not feasibly brute-forced.
- **Limits:** a malicious server can deny sync, drop rows (including tombstones), feed stale or selectively withheld revisions within a device's cursor/state, or refuse to serve realtime events. There is no transparency log or global anti-rollback guarantee; the client detects epoch mismatches and DAG divergence through normal pull/conflict handling, not arbitrary server equivocation. A service-role compromise lets the attacker bypass RLS/RPC device checks, alter device/pairing/recovery-envelope metadata, or cause nuisance/DoS, but does not yield decryption keys. A compromised service could serve modified JS to future visitors (hosting compromise); that is endpoint compromise.
- **Mitigation after suspected compromise:** rotate the master key from a trusted device, rotate the recovery key, revoke devices, and choose a strong passcode; assume previously exposed ciphertext can still be offline-attacked against weak secrets forever.

### 3. Google / Gmail account compromise

- **Capabilities:** sign in as the user to Supabase via Google OAuth; list devices, pairing requests, and own ciphertext; create pairing requests; revoke/rename devices; read the account's recovery envelope; cause account-level denial of service.
- **Confidentiality:** Google sign-in does not unlock the local diary, derive a key, or supply the master key. The attacker cannot decrypt existing pages from the cloud with the Google account alone.
- **Enrollment barriers:** pairing approval requires a trusted, unlocked, enrolled device **plus its local passcode**; recovery enrollment requires the 32-character recovery key. A Google session alone is insufficient for both.
- **Limits:** if the attacker also controls an already-enrolled browser profile/device (e.g., stolen unlocked laptop with a live session, synced browser profile, or copied IndexedDB + passcode/recovery key), they can read what that device holds and sync as it. They can register nuisance devices and attempt sync DoS. They can trick a user into approving a pairing code they generated; users must verify device names/codes before approving, and codes expire in 10 minutes and are single-use.
- **Remedy:** secure the Google account (password, MFA, session review), sign out Supabase sessions, revoke unknown devices, and rotate the master key.

### 4. Stolen or lost laptop/phone

- **Locked/offline device:** local diary data is ciphertext under the master key; the master key is wrapped by passcode and recovery key. An attacker with the browser profile can attempt offline passcode guessing against PBKDF2; client-side progressive lockout in IndexedDB can be edited by an attacker and is only a UI deterrent. OS disk encryption and a strong passcode are the main protections.
- **Unlocked device or live session:** whoever holds it can read pages in the open app, read browser storage, and sync as that enrolled device until blocked. JavaScript cannot guarantee wiping every in-memory copy of the master key or decrypted text on lock; browser history, GC copies, screenshots, swap, crash dumps, and extensions may retain data.
- **Remote response:** from a trusted device, revoke the lost device and **rotate the master key** so new-epoch pages cannot be decrypted by the lost device. Revocation alone blocks the device id at the server, but a compromised device with a live Google session can still register a new device identity (see §5), so rotation is the essential step. Already-lost plaintext cannot be remotely erased; the device may also retain old-epoch ciphertext that remains decryptable with its old key.
- **Local-only device with no cloud binding:** there is no remote revoke; physical/OS security and passcode strength are the only barriers.

### 5. Revoked or stale device / revoked-key limitations

- `revoke_device` sets status `revoked`; `_require_active_device` rejects push/pull/envelope calls from that device id; outstanding key envelopes targeting it are revoked and pending pairing requests for it cancelled. `confirm_device_enrollment` refuses revoked devices.
- **Stale-device checks:** security-sensitive RPCs (`publish_recovery_envelope`, `rotate_account_key`, `approve_pairing_request`, `sync_push`) verify the recorded device epoch as well as the payload/request epoch. Re-registering an existing device id only updates name/platform and never changes its recorded key epoch; a stale device is rejected if it tries to publish a recovery envelope, rotate the account key, approve pairing requests, or push revisions. It cannot be promoted to the new epoch without fresh pairing (`confirm_device_enrollment`) or recovery-key enrollment. Device-management calls (rename/revoke/list) only require the device to be active and owned.
- **Limit:** server-side identity is the registered browser's random device id. A revoked device that still has a valid Google OAuth session can generate a *new* device id and call `register_device`. The new registration is recorded at the account's current epoch (old epoch before rotation, new epoch after rotation). The server cannot distinguish this from a legitimate new browser that has not yet enrolled, because no key-possession proof is required to register; possessing only a Google session still never supplies the master key or decrypts content. This can cause nuisance registrations, garbage/corrupt revisions at the claimed epoch, and sync DoS, and the old device retains content it already decrypted.
- **Key rotation remedy:** after revoking a suspected device, rotate the master key. The account epoch advances; stale device ids cannot rotate/publish/approve/push as above; honest stale clients see the newer account epoch on the next pull and block with `rekey-required`; pushes at the old epoch are rejected; new-epoch rows are ciphertext under a key the stale device does not have. A modified client—including a newly registered device id at the current epoch—can still read new-epoch ciphertext rows (undecryptable) and upload undecryptable garbage at the claimed current epoch, but cannot decrypt or forge valid new-epoch content. Re-enrollment requires pairing with a trusted device or the new recovery key.
- A revoked device with history (revisions or key envelopes) cannot be removed (`remove_unused_device` refuses to preserve audit/referential integrity); only revoked, history-free devices can be pruned. Active devices cannot be pruned through that RPC.

### 6. Malicious or compromised enrolled device

- **Capabilities:** full current-epoch master key, ability to decrypt all synced pages, upload revisions signed only by possession of the key, and read its local state.
- **Mitigations:** conflicts are never auto-overwritten; suspicious versions are reviewed by the user; revocation blocks that device id; master-key rotation prevents it from decrypting future-epoch pages and from uploading valid future-epoch ciphertext. If the recovery key was also on that device/backup, rotate the recovery key too; if the old key was leaked, only future pages are protected by rotation.
- **Limit:** valid ciphertext from an enrolled device is indistinguishable from legitimate edits until reviewed; rotation is not retroactive erasure of pages the device already read.

### 7. Endpoint compromise, XSS, malicious extension, supply chain, hosting compromise

- **Capabilities:** read memory/IndexedDB when unlocked, log keystrokes, call app APIs with the live session, alter the served bundle.
- **Mitigations:** minimal dependencies, no third-party runtime scripts beyond bundled modules; Web Crypto and strict AAD; fail-closed if Web Crypto is absent; Docker nginx ships a restrictive CSP (`default-src 'self'`, no inline scripts, limited `connect-src` to Supabase) and security headers; CSP permits camera only for same-origin QR scanning; backups and cloud payloads remain encrypted at rest.
- **Limits:** while unlocked, malicious same-origin code or a hostile extension with page access can read decrypted pages and the master key; a compromised build pipeline can exfiltrate secrets. Users must trust the origin and keep dependencies/patches current. CSP is not a defense against a malicious server serving modified HTML/JS.

### 8. Other local users / shared browser profiles

- Local diary data is encrypted at rest under the passcode/recovery wraps; another person using the same OS/browser profile can see encrypted IndexedDB and metadata, and could attempt offline guessing, but cannot read pages without the passcode/recovery key. Different Google accounts in the same local profile are blocked from binding (`binding-mismatch`), and enrolling or pairing requires a fresh local profile (`local-diary-exists`) so existing pages cannot be overwritten.
- **Limit:** profile separation is what isolates two diaries on one machine; use separate OS/browser profiles. Lock screen/recovery-key errors reveal whether a recovery key/passcode wrap authenticated, enabling local online guessing delayed only by JS lockout.

### 9. Insider/abuse of recovery and enrollment flows

- Pairing requests are single-use, expire after 10 minutes, are tied to request id, target device id, both public keys, token hash, account, and key epoch, and cannot be approved by a device at a different epoch. Pairing token plaintext lives only in the QR/code and the new device memory; the server sees its SHA-256 hash. Key transfer uses ECDH P-256 → HKDF-SHA-256 → AES-256-GCM with AAD binding account/request/device ids/epoch. The master key bytes are zeroed from a temporary buffer after wrapping; the private device key never leaves the browser. A fresh pairing code cancels earlier pending requests/envelopes for that device.
- **Limits:** an attacker who obtains a displayed QR/code before approval and controls the network/server could try to substitute keys, but the trusted device verifies the scanned payload against the server request row (public keys and token hash) and user confirmation; social engineering of the approving user remains possible. A pending device registered but not confirmed cannot sync (`status = 'pending'` rejected by active-device checks). If the new device loses the confirmation response, the local installed key is marked `pendingEnrollmentConfirm` and retried, while the server envelope stays single-use.

### 10. Availability and data loss

- Local-first design means cloud/Supabase/Google outages do not block writing, saving, navigation, locking, local backups or local recovery. Failed pushes remain encrypted in the durable outbox with retry/backoff; pulls advance the cursor per handled revision; unsaved editor changes defer fast-forward and block `keep-remote`.
- **Limits:** IndexedDB is browser storage and can be cleared by the user/browser/OS; if all local copies and all backups are lost and the cloud account/Google account is inaccessible or the recovery key is lost, data is unrecoverable. Tombstone propagation stops if a device never syncs again. There is no server-side backup of your plaintext or keys.

## Specific loss scenarios (summary)

| Scenario | Outcome |
| --- | --- |
| Gmail/Google account compromised | Ciphertext/metadata/device management exposed; no decryption or enrollment without trusted device + passcode or recovery key. Revoke/rotate/re-secure. |
| Supabase/database/backup compromised | Ciphertext + wrapped keys exposed; no plaintext; offline passcode guessing possible (PBKDF2 210k); DoS/tamper detectable via AAD; rotate master key/recovery key. |
| Stolen locked laptop/phone | Local ciphertext protected by passcode/recovery wrap + OS/browser security; offline guessing possible; no remote wipe of local copies. |
| Stolen unlocked laptop/phone or live session | Attacker can read/sync as that device; revoke + rotate master key; previously exposed pages remain exposed. |
| Lost recovery key | With passcode/unlocked device: rotate recovery key (and republish). Without either: unrecoverable. |
| Forgotten passcode | With recovery key: local recovery sets new passcode. Without: unrecoverable unless a device remains unlocked; server cannot reset. |
| Revoked device still has Google session | Blocked by device id and stale-device checks; can register a new device id at the current epoch and cause nuisance/garbage-ciphertext DoS; rotate the master key so it cannot read new-epoch pages or forge valid new-epoch ciphertext, then review conflicts. |
| Supabase/Google outage | Local writing unaffected; sync queues locally and retries. |

## Metadata leakage (what the server learns)

- Google account identity (email, name, avatar URL, Supabase user id) and session timestamps/IP.
- Device names chosen by the user, platform label (`web`, browser/OS-derived), device id, public ECDH key, registration/last-sync/revoked times, key epoch, status.
- Per page: stable random record id, revision ids and parent links (change history/ancestry), sender device id, client/server timestamps, key epoch, ciphertext length (approximate content size), number and timing of edits/deletions. Titles/bodies/dates/bookmarks/accent are not visible without the key.
- Pairing metadata: device name/platform, public keys, token hash, expiry/status, approval device id, envelope ciphertext/salt/IV.
- Recovery envelope fields: salt, iterations (210,000), IV, wrapped key.
- Transport-level metadata visible to Supabase hosting/network: IP address, user agent, request timing/size. Google sees the OAuth interaction.

This metadata can reveal that the diary is in use, how many pages/revisions exist, which device edits when, and approximate sizes, even though content is encrypted. There is no padding or traffic-analysis protection.

## Residual risks and prioritized recommendations

1. **Use a strong, unique passcode/passphrase** (not a short PIN) — it is the offline-guessing barrier if IndexedDB or Supabase is stolen.
2. **Store the recovery key offline and separately**; test recovery on an isolated profile with synthetic data.
3. **Rotate the master key after any lost/revoked/compromised device**; do not rely on revoke alone.
4. **Keep encrypted backups** and refresh them after rotations; remember a backup's old secrets stay valid for that backup forever.
5. **Trust the origin and browser profile**: serve over HTTPS with CSP, avoid untrusted extensions, lock the diary when unattended, keep OS/browser updated.
6. **Do not expose the Supabase service-role/secret key or database credentials** to the frontend or build args; configure Google client secrets only in Supabase.
7. **Accept metadata leakage** or reduce it by using a dedicated Google account/project; there is no metadata-hiding mode.

## Not provided / explicit non-goals

- Server-side key escrow, passcode reset, or recovery without the recovery key/trusted device.
- Plaintext/decrypted export, WebAuthn/passkeys, native mobile apps, OS-level keychain integration, or automatic background sync while locked.
- Protection against a compromised device while unlocked, a malicious browser extension with page access, or a compromised app build/host.
- Multi-user sharing, role-based access for other people, or per-page selective sync (all synced pages share one master key/epoch; all records sync).
- Remote wipe of a lost device's local copy or previously decrypted pages.
- Cryptographic proof of no rollback/withholding by a malicious server beyond client epoch checks/conflict detection.
- Independent security audit; treat this implementation and documentation as engineering work requiring review before high-stakes use.

## Verification status

Automated tests exercise the cryptographic invariants above at the service level (plaintext canary scans of the simulated server, tamper/AAD/replay rejection, pairing constraints, account isolation, conflict preservation/resolution, offline retry/idempotency, rotation atomicity and epoch lockout, revoked-device removal limits, backup/restore). The SQL migration, live RLS/PostgREST/RPC behavior, live Supabase Realtime, and real Google OAuth/camera flows are **unverified in this environment** and must be validated following [SUPABASE_SETUP.md](SUPABASE_SETUP.md). No penetration test was performed.
