# The Quiet Pages

An immersive, private, local-first digital diary crafted with dark academia, antique leather-bound bookcraft, pressed botanicals, and subtle magical realism — now with optional **end-to-end encrypted multi-device sync**, Google sign-in through Supabase, device enrollment, conflict review, and recovery-key backup.

> **Local-first by design.** Writing, saving, page turning, locking, backups and recovery all work offline. Google sign-in only identifies a cloud account; it never unlocks the diary, derives a key, or supplies the master key. Every page, title, date, passcode, recovery key and master key stays on the device; only authenticated ciphertext is uploaded.

## Current Capabilities

### Writing and local diary (preserved from v1/v2)
- Full-screen atmospheric desk, leather cover themes, ambient particles, optional synthesized soundscape.
- Two-page desktop book and single-page mobile layout with page-flip navigation, keyboard arrows, and `Ctrl+S` / `Cmd+S` manual save.
- One logical entry per date, full-text index/search, monthly calendar, bookmarks, botanical accents, and delete confirmation.
- Debounced autosave queue with manual flush, unsaved-change protection, and no lost edits when navigating or locking.
- Inactivity auto-lock, optional lock-on-tab-hide, progressive delay after failed passcode attempts.
- Installable PWA with an app-shell service worker for offline use.

### Cryptography and local security
- Random 256-bit AES-GCM master key generated with Web Crypto; fail-closed if `crypto.subtle` is unavailable (HTTPS or localhost required).
- Master key wrapped independently by the passcode and by a 160-bit Crockford Base32 recovery key using versioned PBKDF2-SHA256 (210,000 iterations) + AES-GCM with fresh salts and IVs.
- v2 entry records authenticate their metadata through deterministic AAD (`qp-entry`, format version 2, id, date, timestamps, sync version, deletion flag).
- Passcode change, recovery-key rotation, encrypted `.qpages.json` backup export/restore, and destructive erase.
- Optional master-key rotation in **Security → Keys & Cloud** re-encrypts every v2 page atomically, advances the key epoch, and publishes the new recovery envelope.

### Encrypted cloud sync (optional; requires configuration)
- Google OAuth through Supabase Auth. Account, diary unlock, device enrollment and sync availability are independent states.
- First-device enrollment binds an existing local diary to one Google account and uploads encrypted revisions only.
- New devices enroll only on a fresh local profile — either by **QR/pairing code approved on a trusted unlocked device** or by **recovery key**.
- Append-only encrypted revision DAG per page; durable IndexedDB outbox; idempotent retries; pull-before-push; tombstone sync; no automatic conflict overwrite.
- Conflict review with local vs cloud decrypted comparison and actions: keep this device, keep cloud, or manually merge into a new revision.
- Device list with rename, revoke, remove-unused, and rotation guidance.
- Key-epoch enforcement: sync is blocked on stale devices until they re-enroll (their existing local pages stay readable offline); revoked devices are blocked server-side.
- Supabase migration with row-level security and `SECURITY DEFINER` RPCs; no service-role key in the browser.

## Separate States (not one login)

| State | Meaning |
| --- | --- |
| Google signed in | Supabase Auth session exists. Does **not** unlock the diary or provide the master key. |
| Diary unlocked | Master key is held in memory after local passcode/recovery entry. |
| Device enrolled | This browser has a registered device identity and cloud binding for the signed-in account. |
| Sync available | Configured + signed in + unlocked + bound + active + matching epoch and no blocking conflict/migration. |

The Cloud & Devices dialog and the desk/book Cloud pill expose these states clearly (`Local Only`, `Cloud Setup`, `Synced`, `Offline`, `Conflict`, `Re-enroll`, `Revoked`, etc.).

## Quick Start

Requires **Node.js 18+** and npm. (In the original development environment Node is managed with `fnm`; on PowerShell run `fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression` first if `node` is not on `PATH`.)

```bash
npm install
npm run dev       # http://localhost:5173
npm test          # Vitest: local storage, hooks, UI shell, encrypted sync
npm run build     # production bundle in dist/
npm run preview   # preview the production build
```

Without Supabase environment variables the app runs as a local-only encrypted diary, and the Cloud dialog explains the required setup. See [docs/SUPABASE_SETUP.md](docs/SUPABASE_SETUP.md) for manual Supabase + Google setup.

### Environment variables

Copy `.env.example` to `.env.local` and set only the browser-safe values:

```dotenv
VITE_SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_REPLACE_ME
# Legacy fallback: VITE_SUPABASE_ANON_KEY
```

Never place a `service_role` / secret key, database password, or Google client secret in Vite environment variables. Restart `npm run dev` after changing `.env.local`.

## Docker Deployment (Production)

The app is packaged as a stateless local-first static site using a multi-stage `Dockerfile` (Node 22 Alpine builder → non-root `nginxinc/nginx-unprivileged:1.27-alpine` runtime). No diary data or keys live in the container; the browser stores everything locally and talks directly to Supabase when configured. To build a cloud-enabled image, export `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` in the shell before `docker compose build`; the Dockerfile/compose file pass only these browser-safe values as build arguments. For legacy Supabase projects, pass the legacy anon key in `VITE_SUPABASE_PUBLISHABLE_KEY` (the app accepts either key format). Leaving them empty produces a local-only image. Never pass service-role/secret keys as build arguments — they would be embedded in the bundle. The bundled nginx CSP permits Supabase HTTPS/WSS connections and same-origin camera access for QR pairing; see `docs/SUPABASE_SETUP.md` if you host elsewhere or use a custom domain.

### Prerequisites
- Docker Engine 24+ and Docker Compose v2
- `package-lock.json` in the project root

### Build, Start & Stop
```bash
docker compose build
docker compose up -d        # http://localhost:8080
docker compose down
```

Change the host port with `QUIET_PAGES_PORT=3000 docker compose up -d`.

### HTTPS Deployment (Required for Public Hosting)
Browsers expose `window.crypto.subtle` only in secure contexts (`https://` or `http://localhost`). Over plain HTTP on a LAN IP or public host, The Quiet Pages fails closed and refuses to store plaintext. Put the container behind TLS (Caddy/Nginx with certificates or an HTTPS platform ingress), and add the public HTTPS origin to Supabase Auth redirect URLs and Google OAuth authorized origins.

### Docker Troubleshooting
- **“Secure Cryptography Unavailable”**: access via `http://localhost:8080` or HTTPS, not a plain-HTTP remote IP.
- **Port conflict**: `QUIET_PAGES_PORT=8081 docker compose up -d`.
- **Healthcheck**: `docker compose logs quiet-pages`; `curl -i http://localhost:8080/healthz`.

## Cloud Sync Setup Summary

Full manual steps are in [docs/SUPABASE_SETUP.md](docs/SUPABASE_SETUP.md). In short:

1. Create a Supabase project and apply [`supabase/migrations/0001_e2ee_sync.sql`](supabase/migrations/0001_e2ee_sync.sql) (SQL editor or `supabase db push`).
2. Create a Google Cloud OAuth 2.0 Web client; add local/production JavaScript origins and the Supabase callback URL `https://<project-ref>.supabase.co/auth/v1/callback`.
3. Enable the Google provider in Supabase Auth and paste the Google client ID/secret there (server-side only).
4. Add your local/production app URLs to Supabase Auth Site URL / Redirect URLs.
5. Set the two Vite variables above, restart, and use two isolated browser profiles with synthetic test data to verify enrollment and sync.

> **Verification status in this workspace:** automated tests run against the in-memory backend that mirrors the SQL security/state rules, and the local-only app was checked in a real browser. The SQL migration has **not** been executed against a live PostgreSQL/Supabase instance here, and live Google OAuth/Supabase end-to-end sync has **not** been verified because no project credentials are configured. Treat those as manual setup acceptance steps.

## Testing and Verification Commands

```bash
npm test                                              # full Vitest suite
npx vitest run src/services/cloud/cloudSync.test.js   # encrypted sync/rotation/pairing suite
npx vitest run src/hooks/useEntries.test.jsx          # autosave/writing queue regression suite
npx vitest run src/App.test.jsx                       # local-only shell + Cloud/Security UI smoke
npm run build                                         # production build
```

For a local browser check, run `npm run dev`, open `http://localhost:5173` in a **synthetic/isolated browser profile** (never real diary data), create a passcode, write/edit/navigate/lock/unlock, and open the Cloud pill to confirm the unconfigured guidance renders with no console errors.

## Documentation

- [Security overview](docs/SECURITY.md) — guarantees, invariants, and honest limitations.
- [Encryption architecture](docs/ENCRYPTION_ARCHITECTURE.md) — keys, wraps, AAD, record formats, rotation.
- [Sync architecture](docs/SYNC_ARCHITECTURE.md) — DAG, outbox, conflicts, tombstones, epoch enforcement.
- [Device enrollment](docs/DEVICE_ENROLLMENT.md) — pairing, recovery enrollment, approvals, revocation.
- [Backup and recovery](docs/BACKUP_AND_RECOVERY.md) — recovery keys, encrypted backups, passcode/master-key recovery.
- [Supabase + Google setup](docs/SUPABASE_SETUP.md) — exact manual setup and acceptance checks.
- [Threat model](docs/THREAT_MODEL.md) — assets, adversaries, mitigations, residual risk.

## Project Structure

```text
├── .env.example
├── docs/                          # security, architecture, setup and threat-model docs
├── public/                        # manifest, icons, service worker
├── supabase/migrations/           # 0001_e2ee_sync.sql (tables, RLS, RPCs, realtime)
├── src/
│   ├── App.jsx / App.test.jsx
│   ├── components/
│   │   ├── Authentication/        # LockScreen, SecurityModal (Passcode/Recovery/Backup/Keys & Cloud)
│   │   ├── Cloud/                 # CloudModal, cloudLabels (Account & Sync / Devices / Conflicts)
│   │   ├── Desk/                  # desk scene + Cloud status pill
│   │   ├── Diary/                 # book, page flip, cover, pages
│   │   ├── Effects/               # ambient particles
│   │   └── Navigation/            # search/index/calendar
│   ├── hooks/
│   │   ├── useCloud.js            # auth, engine lifecycle, cloud actions/states
│   │   ├── useDiary.js            # local lock/unlock/security session
│   │   └── useEntries.js          # autosave queue, optimistic reload from sync
│   └── services/
│       ├── database.js            # IndexedDB v3 (entries, meta, sync outbox/DAG/conflicts)
│       ├── diaryStorage.js        # encrypted entry CRUD + local-change events
│       ├── encryption.js          # Web Crypto primitives and AAD helpers
│       ├── authService.js         # passcode/recovery wraps, lockout, erase
│       ├── migration.js           # v1 → v2 local record upgrade
│       ├── backupService.js       # encrypted .qpages.json export/restore
│       ├── keyTransfer.js         # ECDH P-256 pairing key envelope
│       ├── keyRotation.js         # atomic master-key rotation + epoch publish
│       ├── deviceIdentity.js      # per-browser ECDH identity
│       ├── syncRecord.js          # envelope encrypt/decrypt + AAD binding
│       ├── syncEngine.js          # pull/push, DAG, conflicts, retries
│       ├── supabaseClient.js      # browser-safe Supabase client config
│       └── cloud/                 # enrollmentService, supabaseBackend, memoryBackend, tests
└── ...
```

## Known Limitations (read before enabling cloud sync)

- Anyone who can read your Google email/Supabase session or compromise the Supabase project can read **ciphertext**, revoke devices, or deny sync, but without your master key cannot decrypt pages. However, an attacker who compromises **this browser/device while unlocked**, or obtains your passcode/recovery key, can decrypt. See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).
- Google account compromise alone does not reveal diary content, but an attacker with your Google account can enroll a new device only if they also have a trusted unlocked device + its passcode, or your recovery key. If they steal an already-enrolled unlocked device with a live session, they can read that device's data; revoke it and rotate the master key.
- Revoking a device blocks that device id server-side, and stale devices cannot rotate the key, publish a recovery envelope, approve pairings, or push. However, an attacker with a live Google session can register a *new* device id (recorded at the current epoch) and cause nuisance/garbage-ciphertext DoS because registration cannot prove key possession. Rotating the master key prevents any stale or newly registered device from decrypting new-epoch pages or forging valid ciphertext; review conflicts for garbage uploads.
- Losing both the passcode and the recovery key makes the diary unrecoverable; there is no server-side key escrow.
- Client-side lockout delays are JavaScript/browser-level deterrents, not a hardware security boundary, and JavaScript cannot guarantee zeroing every in-memory copy of a key after locking. Supabase Auth rate limits and RLS/RPC checks are the server-side controls.
- This iteration provides encrypted cloud sync, recovery and encrypted backups; it does not provide plaintext/decrypted export, WebAuthn/passkeys, native mobile apps, or automatic background sync while the diary is locked.

## License / Ownership

Private project — see the repository for details.
