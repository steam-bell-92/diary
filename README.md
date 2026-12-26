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
- **Local-First Storage & Encryption (`database.js`, `encryption.js`, `diaryStorage.js`)**:
  - IndexedDB storage via `idb` with sync-ready metadata (`syncVersion`, `updatedAt`, `isDeleted`).
  - Web Crypto API (`PBKDF2` SHA-256 + `AES-GCM` 256-bit) encrypting entry titles and contents in IndexedDB using an in-memory key derived from the user's passcode.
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
