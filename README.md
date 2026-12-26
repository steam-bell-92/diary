# The Quiet Pages

An immersive, private, local-first digital diary crafted with dark academia, antique leather-bound bookcraft, pressed botanicals, and subtle magical realism.

## Installation

1. Ensure **Node.js** (v18+ recommended) and **npm** are installed.
2. Install dependencies:
   ```bash
   npm install
   ```

## Development Commands

- **Start development server**:
  ```bash
  npm run dev
  ```
- **Build for production**:
  ```bash
  npm run build
  ```
- **Preview production build**:
  ```bash
  npm run preview
  ```
- **Run automated tests**:
  ```bash
  npm test
  ```

## Docker Deployment (Production)

The Quiet Pages is packaged as a stateless, local-first static web application using a multi-stage `Dockerfile` (Node 22 Alpine builder → non-root `nginxinc/nginx-unprivileged:1.27-alpine` runtime). No diary data or encryption keys are ever stored inside the container.

### Prerequisites

- **Docker Engine** (24+) and **Docker Compose** v2 (`docker compose`)
- `package-lock.json` present in the project root

### Build, Start & Stop

- **Build the image**:
  ```bash
  docker compose build
  ```
- **Start in detached mode**:
  ```bash
  docker compose up -d
  ```
  Then open `http://localhost:8080`.
- **Stop and remove the container**:
  ```bash
  docker compose down
  ```

### Port Configuration

Set `QUIET_PAGES_PORT` before starting to bind a different host port:
```bash
QUIET_PAGES_PORT=3000 docker compose up -d
```

### HTTPS Deployment (Required for Public Hosting)

Browsers only expose `window.crypto.subtle` (Web Crypto API) in **secure contexts** (`https://` or `http://localhost`). If you deploy to a remote server or LAN IP over plain HTTP, The Quiet Pages will **refuse to unlock or store plaintext** (fail-closed).

To serve publicly over HTTPS, place the container behind a TLS-terminating reverse proxy:

- **Caddy** (automatic Let's Encrypt HTTPS):
  ```caddyfile
  diary.example.com {
      reverse_proxy 127.0.0.1:8080
  }
  ```
- **Nginx reverse proxy**: Proxy `https://diary.example.com` to `http://127.0.0.1:8080` with valid TLS certificates (`certbot`) and `Strict-Transport-Security`.
- **Cloud platforms** (Cloudflare Tunnel, Fly.io, Railway, Render): Point the platform's HTTPS ingress to container port `8080`.

### Docker Troubleshooting

- **`"Secure Cryptography Unavailable"` in browser**: You are accessing a non-localhost IP over plain `http://`. Access via `http://localhost:8080` locally or put an HTTPS reverse proxy in front of the container.
- **Port 8080 already in use**: Run `QUIET_PAGES_PORT=8081 docker compose up -d`.
- **Healthcheck failing**: Inspect container logs with `docker compose logs quiet-pages` and test `curl -i http://localhost:8080/healthz`.

## Project Structure

```text
├── index.html
├── package.json
├── vite.config.js
├── public/
│   ├── favicon.svg
│   ├── manifest.webmanifest
│   └── sw.js
└── src/
    ├── App.jsx
    ├── main.jsx
    ├── components/
    │   ├── Authentication/
    │   │   ├── LockScreen.jsx
    │   │   └── LockScreen.css
    │   ├── Desk/
    │   │   ├── Desk.jsx
    │   │   └── Desk.css
    │   ├── Diary/
    │   │   ├── DiaryBook.jsx
    │   │   ├── DiaryBook.css
    │   │   ├── DiaryCover.jsx
    │   │   ├── DiaryCover.css
    │   │   ├── DiaryPage.jsx
    │   │   ├── DiaryPage.css
    │   │   ├── PageFlip.jsx
    │   │   └── PageFlip.css
    │   ├── Effects/
    │   │   ├── AmbientEffects.jsx
    │   │   └── AmbientEffects.css
    │   └── Navigation/
    │       ├── Calendar.jsx
    │       ├── Calendar.css
    │       ├── EntryNavigation.jsx
    │       └── EntryNavigation.css
    ├── hooks/
    │   ├── useDiary.js
    │   └── useEntries.js
    ├── services/
    │   ├── database.js
    │   ├── diaryStorage.js
    │   └── encryption.js
    └── styles/
        ├── global.css
        ├── typography.css
        └── variables.css
```

## Implemented Functionality

- **Atmospheric Desk Scene (`Desk`)**: Rustic dark walnut wood grain, warm candlelight vignette, dried botanical sprig, brass & walnut fountain pen, toggleable leather cover (`Walnut` or `Forest`), and subtle floating dust/firefly ambience with a pause control (`prefers-reduced-motion` respected).
- **Optional Local Soundscape**: Web Audio API synthesized hearth/night-wind ambience, off by default.
- **Interactive Diary Opening, Closing & Lock (`DiaryCover` & `LockScreen`)**:
  - 3D CSS perspective cover swing (`rotateY(-164deg)` around the anchored spine) on unlock, and reverse 3D closing swing when sealing or auto-locking.
  - Native `<dialog>` passcode clasp for first-time passcode binding, confirmation, and subsequent unlocking.
  - Configurable inactivity auto-lock (`1 min`, `5 min`, `15 min`, `30 min`, `Never`) persisted in IndexedDB `meta`.
- **Open Physical Book & Page Turning (`DiaryBook`, `PageFlip`, `DiaryPage`)**:
  - Desktop two-page spread with layered page-stack thickness, central spine shadow, leather rim, animated silk bookmark ribbon, and realistic page-turning via `react-pageflip`.
  - Mobile single-page portrait mode with touch swipe and responsive typography.
  - Keyboard navigation (`ArrowLeft` / `ArrowRight`) when not actively typing, plus `Ctrl+S` / `Cmd+S` manual save and `beforeunload` unsaved-changes protection.
  - One logical entry per calendar date (`Today’s Page` reopens today's existing entry rather than creating duplicates).
  - Editable entry title, handwritten-style body (`Caveat`) with a subtle quill pen cursor, automatic date, page numbers, and cyclable pressed botanical illustrations (`fern`, `lavender`, `rose`, `ginkgo`, `none`).
  - Debounced autosave with unobtrusive status indicator (`Saving…` / `Saved` / `Unable to save`).
- **Index, Search, Bookmarks & Calendar (`EntryNavigation`, `Calendar`)**:
  - Full-text client-side search across titles, bodies, and dates.
  - Bookmark filter and monthly calendar view highlighting dates with entries (and allowing creation on any date).
  - Native `<dialog>` confirmation before deleting an entry.
- **Key Hierarchy & Fail-Closed Encryption (`encryption.js`, `authService.js`, `diaryStorage.js`)**:
  - **Master Key**: A random 256-bit `AES-GCM` key encrypts all private entry fields (`title`, `content`, `botanicalAccent`, `isBookmarked`) with a fresh 96-bit IV per save.
  - **Passcode & Recovery Wrapping**: The passcode (6+ chars/passphrase) and a 160-bit Crockford Base32 recovery key independently wrap the Master Key via versioned `PBKDF2-SHA256` (`210,000` iterations) + `AES-GCM`.
  - **Fail-Closed**: If `window.crypto.subtle` is unavailable or no active key is unlocked, the app refuses to initialize, unlock, or save—never falling back to plaintext.
  - **Rate Limiting & Session Protection**: Persisted progressive lockout delays after repeated failed attempts, configurable inactivity auto-lock, and optional automatic lock on browser tab switch (`visibilitychange`).
  - **Recovery, Passcode Change & Encrypted Backup (`SecurityModal`, `backupService.js`)**: One-time recovery key setup with copy/download, recovery-key unlock, passcode change, recovery key rotation, destructive erase, and `.qpages.json` encrypted backup export/restore.
- **PWA Foundation**: `manifest.webmanifest` and offline-first `sw.js` registered in production builds.

## Incomplete Functionality & Security Notes

- **Passcode Reset / Recovery**: There is currently no recovery mechanism if a user forgets their passcode, because the AES-GCM key is derived directly from the passcode and never stored.
- **Passcode Change / Re-encryption**: Changing the passcode (which requires decrypting all entries with the old key and re-encrypting with the new key) is not yet implemented.
- **Encrypted Backup / Export**: JSON or encrypted archive export/import is not yet implemented.
- **Cloud Sync**: The data model includes `syncVersion` and `updatedAt` fields, but no remote sync adapter is implemented in this local-first version.
- **Raster PWA Icons**: `manifest.webmanifest` currently uses an SVG icon (`favicon.svg`); adding 192×192 and 512×512 PNG icons is recommended for broader mobile install prompt compatibility.

## Future Development Recommendations

1. Add an encrypted backup export/import flow (`.qpages` encrypted JSON bundle) so users can back up their diary across devices.
2. Implement passcode change with atomic IndexedDB re-encryption.
3. Add optional WebAuthn / Passkey wrapping of a random master key to support biometric unlock alongside a recovery key.
4. Add PNG app icons (`192x192`, `512x512`) and an offline font caching strategy for Google Fonts.
