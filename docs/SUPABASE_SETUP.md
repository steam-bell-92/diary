# Supabase + Google Setup (Manual)

Cloud sync is optional. Without configuration, The Quiet Pages runs as a fully functional local-only encrypted diary and the Cloud dialog explains what is missing. Setting up cloud sync requires a Supabase project, a Google Cloud OAuth client, applying one SQL migration, and two browser-safe environment variables.

> **Verification status in this workspace:** the SQL migration has **not** been executed against a live PostgreSQL/Supabase instance, and live Google OAuth/Supabase sync has **not** been verified, because no credentials or running database were available. Everything below is the exact manual setup and acceptance procedure. Automated tests use an in-memory backend that mirrors the SQL rules. Use a non-production test project and synthetic diary data only.

## 1. Create a Supabase project

1. Sign in at <https://supabase.com/dashboard> and create a project (choose a region close to you; save the database password in your password manager).
2. Wait for provisioning to finish, then note the **Project Reference ID** (`<PROJECT_REF>`) and **Project URL** (`https://<PROJECT_REF>.supabase.co`) from **Project Settings → General** or **Project Settings → API**.
3. Under **Project Settings → API Keys** (or **API**), locate the browser-safe key:
   - New projects: **Publishable key** (`sb_publishable_...`).
   - Legacy projects: **anon / public** key (a long JWT).
   - **Never** copy the `service_role` / secret key (`sb_secret_...`) into the web app, Vite env, or Docker build args. It bypasses row-level security and is not used by the app.

## 2. Apply the database migration

File: `supabase/migrations/0001_e2ee_sync.sql`. It creates five tables (`diary_accounts`, `devices`, `pairing_requests`, `key_envelopes`, `diary_revisions`), read-only own-row RLS policies, `SECURITY DEFINER` RPCs for every write/sensitive read, function execute grants, and realtime publication entries for `diary_revisions` and `key_envelopes`.

Choose **one** method on a fresh test project:

### Option A — Supabase SQL Editor (no CLI required)

1. Open your Supabase project → **SQL Editor** → **New query**.
2. Paste the full contents of `supabase/migrations/0001_e2ee_sync.sql`.
3. Click **Run**. The script is written to be re-runnable on the same project (tables use `if not exists`, functions use `create or replace`, policies are dropped/recreated, publication entries are checked first).
4. If the RPCs do not appear immediately in the API, wait a few seconds or use **Project Settings → API → Reload schema** / run `NOTIFY pgrst, 'reload schema';` in the SQL editor.

### Option B — Supabase CLI

Requires the Supabase CLI and a linked project (no local Docker needed for `db push`):

```bash
npx supabase login
npx supabase link --project-ref <PROJECT_REF>
npx supabase db push
```

The CLI applies every file in `supabase/migrations/` in order. If you use a global install, replace `npx supabase` with `supabase`.

### Option C — `psql`

With the project's Postgres connection string (from **Connect** → direct session/connection string):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0001_e2ee_sync.sql
```

### Verify the migration

In the SQL Editor, check RLS is enabled on all five tables:

```sql
select tablename, rowsecurity
from pg_tables
where schemaname = 'public'
  and tablename in ('diary_accounts','devices','pairing_requests','key_envelopes','diary_revisions')
order by tablename;
```

All rows should show `rowsecurity = true`. Check public functions are `SECURITY DEFINER` and internal helpers are not executable by API roles:

```sql
select p.proname, p.prosecdef,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_can_execute
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'register_device','publish_recovery_envelope','rotate_account_key',
    'rename_device','remove_unused_device','revoke_device',
    'create_pairing_request','approve_pairing_request','list_pending_key_envelopes',
    'confirm_device_enrollment','sync_push','sync_pull',
    '_valid_jwk','_valid_recovery_envelope','_require_active_device'
  )
order by p.proname;
```

The 12 public RPCs should have `prosecdef = true` and `authenticated_can_execute = true`; the three `_...` helpers should have `authenticated_can_execute = false` (and be security definer/invoker as created, but inaccessible). Confirm `authenticated` has only `SELECT` on the tables (writes are RPC-only):

```sql
select table_name, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and grantee = 'authenticated'
  and table_name in ('diary_accounts','devices','pairing_requests','key_envelopes','diary_revisions')
order by table_name, privilege_type;
```

Only `SELECT` rows should be returned. Realtime is optional but recommended: if the project has the `supabase_realtime` publication, the migration adds `diary_revisions` and `key_envelopes`; check **Database → Publications** or `select * from pg_publication_tables where pubname = 'supabase_realtime';`. Realtime only delivers ciphertext changes for live refresh; manual refresh/sync still works without it.

## 3. Create a Google OAuth client

1. Open <https://console.cloud.google.com/> and select or create a project.
2. Configure the **OAuth consent screen**:
   - User type **External** (for personal/testing use).
   - App name, support email, developer contact.
   - Scopes: the basic `openid`, `email`, `profile` scopes are all Supabase Google sign-in needs; no sensitive diary scopes exist.
   - While the app is in **Testing**, add the Google accounts you will test with under **Test users**; otherwise Google will reject their consent. Publish the app or add testers as appropriate for your use.
3. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
4. Application type: **Web application**.
5. **Authorized JavaScript origins** — add every origin that will run the app:
   - `http://localhost:5173` (Vite dev)
   - `http://localhost:4173` (optional, `npm run preview`)
   - Your production origin, e.g. `https://your-app.example.com` (no trailing slash, no path)
6. **Authorized redirect URIs** — add the Supabase callback (not the app URL):
   - `https://<PROJECT_REF>.supabase.co/auth/v1/callback`
7. Create the client and copy the **Client ID** and **Client secret**. Keep the secret in Supabase only; never put it in Vite env, this repo, or the browser.

## 4. Enable Google in Supabase Auth

1. Supabase Dashboard → **Authentication → Providers → Google**.
2. Toggle **Enable Sign in with Google**.
3. Paste the Google **Client ID** and **Client Secret**, then **Save**.
4. Supabase Dashboard → **Authentication → URL Configuration**:
   - **Site URL**: `http://localhost:5173` for local development (or your production URL).
   - **Redirect URLs**: add each URL the app may return to. The app calls `supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.origin + window.location.pathname } })` with PKCE and `prompt=select_account`. For local root hosting add:
     - `http://localhost:5173/`
     - `http://localhost:5173/**` (covers dev paths; optional if you only use the root)
     - `http://localhost:4173/**` (if testing `npm run preview`)
     - `https://your-app.example.com/` and/or `https://your-app.example.com/**` for the hosted app
   - Add `http://127.0.0.1:5173/` too if you open the dev server via `127.0.0.1` rather than `localhost` (they are different origins).
5. Optional: Authentication → **Rate Limits** / Attack Protection defaults are reasonable; do not disable email/OTP protections. The app uses Google OAuth only (no email magic links/OTP).
6. Optional: Authentication → **Sessions** / user management lets you sign out all sessions for a user if you suspect a compromised session. Revoking a Supabase session alone does not remove the local diary or change the master key; also revoke devices/rotate as appropriate.

## 5. Configure the frontend

1. Copy `.env.example` to `.env.local` in the project root.
2. Fill in browser-safe values only:

```dotenv
VITE_SUPABASE_URL=https://<PROJECT_REF>.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...   # or legacy anon key via VITE_SUPABASE_ANON_KEY
# VITE_SUPABASE_ANON_KEY=...                       # only for legacy projects
```

`src/services/supabaseClient.js` accepts either `VITE_SUPABASE_PUBLISHABLE_KEY` or `VITE_SUPABASE_ANON_KEY` (publishable wins if both are set) and requires both a URL and a key. `.env.local` is git-ignored. Restart `npm run dev` after editing (Vite reads env at startup), or rebuild for production (`npm run build`).

3. Production/host build configuration:
   - **Vercel or similar static host:** set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` in the project's Environment Variables for the build, then redeploy. Vite inlines `VITE_*` at build time; changing env without a new build has no effect. Use the preview/production origins in Supabase redirect URLs and Google origins.
   - **Docker:** pass build args (see README Docker section):

     ```bash
     VITE_SUPABASE_URL=https://<PROJECT_REF>.supabase.co \
     VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_... \
     docker compose build
     ```

     The bundled `nginx.conf` Content-Security-Policy allows `connect-src 'self' https://*.supabase.co wss://*.supabase.co` and `camera=(self)` (needed for QR scanning over HTTPS). If you use a custom Supabase domain or a self-hosted setup, update `connect-src` accordingly; if you host elsewhere without Docker, add an equivalent CSP allowing your Supabase origin for HTTPS and WebSocket connections.
   - **HTTPS is required** for non-localhost hosting: `crypto.subtle` is only exposed in secure contexts. The app fails closed on plain HTTP over a LAN/public IP.

Never add `SUPABASE_SERVICE_ROLE_KEY`, `sb_secret_...`, database passwords, or Google client secrets to `.env.local`, Vite `VITE_*` variables, Docker build args, or committed files.

## 6. Manual acceptance checklist (use two isolated profiles + synthetic data)

Use **only synthetic test data** in a test Supabase project. Never test with your real diary or real passcodes. “Device A” and “Device B” must have isolated browser storage (two browser profiles, or two different browsers; a normal window and a private window are isolated too, but private storage disappears when closed).

### 6.1 Local-only baseline (no env vars)

- Start with `.env.local` absent (or variables blank) and `npm run dev`; open `http://localhost:5173`.
- Create a passcode, write a synthetic page, lock/unlock, and open the Cloud pill. It should show “Local Only” and the Cloud dialog should show the unconfigured guidance naming `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (no console errors).
- Confirm writing works offline (DevTools network offline) and that cloud controls never block saving.

### 6.2 Configure and sign in

- Add env vars, restart dev server / rebuild, reload. Cloud dialog should now show **Sign in with Google**.
- Sign in on Device A with a test Google account. Confirm the diary remains locked until you enter its passcode — Google sign-in must not unlock the diary or ask for a recovery key to sign in.
- Unlock Device A. In Cloud & Devices → Account & Sync, confirm state moves to **Cloud backup is off** (`not-bound`) or upgrade prompt if v1 pages exist. If v1 pages exist, click **Upgrade pages to v2** first.
- Click **Enable cloud backup**. Expect “Encrypted and synced” / `synced`. In Supabase Table Editor / SQL:
  - `diary_accounts` has one row with `key_epoch = 0` and a `recovery_envelope`.
  - `devices` has one active row for Device A with a public JWK (check `public_key_jwk ? 'd'` is false).
  - `diary_revisions` has rows whose `ciphertext` does not contain any synthetic title/content marker or passcode/recovery key. Search text columns for a unique synthetic marker; expect zero matches.

### 6.3 Pair a second device

- On Device B (fresh isolated profile), open the app and sign in with the **same** Google account. Do not create a local diary yet (pairing/recovery require a fresh profile). Open Cloud & Devices → Account & Sync → **Option 1 · Pair with a trusted device** → **Generate pairing code**. A QR and `QP-PAIR-1:...` code appear.
- On Device A (signed in, unlocked), open Cloud & Devices → **Devices** → **Approve a new device** (or equivalent approve control), paste the code (or scan the QR with the camera over HTTPS/localhost), enter Device A's local passcode, approve.
- Back on Device B, wait for approval polling, choose a new local passcode and confirm, then **Finish enrollment**. Device B should unlock the shared diary, show Device A's encrypted pages decrypted locally, and **not** create a synthetic welcome page. Device list should show two active devices.
- Verify Supabase again: no plaintext marker or recovery key in any table/column, `pairing_requests.status = 'approved'` and `consumed_at` set, `key_envelopes.consumed_at` set after confirmation, token hash (not token) in `pairing_requests.token_hash`.

### 6.4 Sync, offline, and conflicts

- On Device A, edit a page; on Device B observe it updates after sync/realtime or clicking Sync/refresh. Write a new page on B and confirm it appears on A.
- Take Device B offline (DevTools network offline), edit the same page, and also edit it on Device A while online. Go back online on B and sync. A conflict should appear (`Conflicts` tab with count) rather than one side silently overwriting the other. Review both versions; test **Keep local**, **Keep cloud**, and **Merge** outcomes (one at a time on synthetic pages) and confirm both devices converge.
- Delete a synthetic page on A and sync; B should hide it after sync. Restore an old encrypted backup on a fresh/locked profile as described in [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md) and confirm stale content surfaces as a conflict rather than overwriting newer cloud content.
- Confirm local writing/saving still works while signed out, locked, or offline; failed network requests must not erase local content.

### 6.5 Recovery key, rotation, revocation

- On Device A, use Security → Recovery Key → rotate and save the new key. Then on a fresh Device C (isolated profile) signed in with the same Google account, use **Option 2 · Recover with recovery key** with the new key; confirm old key fails and new key recovers. (Check whether Device A's signed-in/bound state republished the envelope; if you were offline during rotation, go online and repeat rotation before testing cloud recovery.)
- On Device A, Security → Keys & Cloud → rotate the master key (save the new recovery key if generated). Confirm Device B shows re-enrollment required (`rekey-required`) when it next tries to sync, and cannot sync/upload. Erase Device B (if safe) and re-enroll with the new recovery key or pairing; confirm current-epoch pages appear.
- Revoke Device B from Device A's Devices tab. Confirm B is blocked on next sync and rejected by RPCs. Try removing a revoked device with no history versus one with envelope/revision history (the latter should refuse).
- Export an encrypted backup, lock a fresh profile, restore it from the lock screen, unlock with the backup passcode/recovery key, and confirm pages match.

### 6.6 Failure and negative checks

- Wrong passcode on Device A approval should fail with lockout behavior and not create an envelope.
- Reusing an expired/approved pairing code should fail; a second approval of the same request should fail.
- Signing in on Device B with a **different** Google account should show account mismatch / refuse cross-account binding and reveal nothing from Device A's diary.
- Direct `INSERT`/`UPDATE`/`DELETE` on tables with an authenticated client should fail with permission/RLS errors (writes go through RPCs only).
- Call any RPC without a signed-in session (anon) should fail with permission denied.

## 7. Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| Cloud dialog says “Cloud not configured on this build” | `VITE_SUPABASE_URL` or the publishable/anon key missing or misspelled; restart `npm run dev` or rebuild. `configured` is computed at startup. |
| Google redirects back with `redirect_uri_mismatch` | Google OAuth client **Authorized redirect URI** must be exactly `https://<PROJECT_REF>.supabase.co/auth/v1/callback` (not the app URL). App origins belong under **Authorized JavaScript origins** and Supabase **Redirect URLs**. |
| Redirect lands on wrong page or `localhost` in production | Add the production exact URL to Supabase **Redirect URLs** and set **Site URL** appropriately. The app redirects to `window.location.origin + window.location.pathname`. |
| Google sign-in says app/test user not allowed | OAuth consent screen is in Testing; add the test Google account as a Test user or publish the app. |
| Sign-in succeeds but Cloud says diary locked | Expected: Google sign-in does not unlock the diary. Unlock with the local passcode. |
| Sync calls blocked in Docker/self-hosted build | CSP `connect-src` must allow `https://<project>.supabase.co` and `wss://<project>.supabase.co`; the bundled nginx config allows `*.supabase.co`. Camera QR scanning also needs HTTPS and `camera=(self)`. |
| RPC errors like `Could not find the function public.register_device(...)` | Migration not applied, or PostgREST schema cache stale. Re-run the migration and reload schema. |
| `permission denied` / `new row violates row-level security` on table writes | Expected for direct table writes; the app uses RPCs. If the app itself shows this, the migration or deployed build is mismatched. |
| “Cloud diary account is not initialized” | No account row yet. First device must use **Enable cloud backup** (or recovery enrollment for an existing account); publishing a recovery envelope without the create flag is refused. |
| “This Google account already has an encrypted diary…” (`account-exists`) | This local profile holds a different diary. Use pair with trusted device or recovery key on a **fresh** profile instead of binding; do not try to merge keys. |
| “This browser already holds a diary…” (`local-diary-exists`) | Pairing/recovery enrollment only works on a fresh profile. Erase this profile only if its content is safe/backed up, or use another isolated profile. |
| “Key epoch is stale; this device must re-enroll or rotate.” / `rekey-required` | Another device rotated the master key. Local pages remain readable, but this device must erase/re-enroll with pairing or the new recovery key. |
| “Device has been revoked.” | The device was revoked from another device. Revoke is server-side; re-enroll on a fresh profile with the new epoch key if appropriate. |
| No live updates between devices | Realtime publication may not include the tables, or the browser/network blocks WebSockets. Click Sync/refresh; see Database → Publications and ensure `diary_revisions` and `key_envelopes` are in `supabase_realtime`. |
| Some cloud rows arrive but cannot be decrypted | A row is from a different key/epoch or was tampered with; it is quarantined in `syncIncoming` and never overwrites local pages. Check epoch/rotation and browser profile isolation. |
| `crypto.subtle`/“Secure Cryptography Unavailable” on hosted app | Serve over HTTPS (or `http://localhost`). Plain HTTP remote origins are not secure contexts. |

## 8. What is verified vs. unverified here

- **Automated (verified in this environment):** all cryptographic, enrollment, sync, conflict, rotation, revocation-history, backup, and encryption tests in Vitest (fake-indexeddb + memory backend); production build; local-only real-browser smoke checks (writing persistence, lock/unlock, Cloud guidance, v2 upgrade on synthetic data).
- **Not executed here (manual acceptance required):** applying `0001_e2ee_sync.sql` on live PostgreSQL/Supabase; PostgREST RPC behavior and grants; live RLS; Supabase Realtime delivery; Google OAuth redirect/consent flow; camera QR scanning on a physical device; cross-browser/mobile behavior; live Supabase Storage of rows; deployed Vercel/Docker environment with real env vars.
- No push, merge, deploy, or production migration was performed from this workspace.
