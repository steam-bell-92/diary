# Development Notes & Handoff Summary

## Architectural Decisions

### 1. Local-First Data & Encryption (`src/services/`)
- **IndexedDB (`database.js`)**: Uses `idb` (`the-quiet-pages-db`, v1) with two object stores: `entries` (indexed by `entryDate`, `updatedAt`, `isBookmarked`) and `meta` (stores `coverTheme`, `passcodeSalt`, `passcodeVerifier`).
- **Web Crypto (`encryption.js`)**:
  - Passcodes are never stored. Verification uses a domain-separated PBKDF2-SHA256 verifier hash (`quiet-pages-verifier:<salt>`, 120,000 iterations) compared in constant time.
  - The AES-GCM 256-bit `CryptoKey` is derived in-memory on unlock (`extractable: false`) and held only in React state inside `useDiary`. Locking the diary clears the key from memory.
  - Note: In non-secure HTTP contexts (where `window.crypto.subtle` is unavailable), the app gracefully falls back to unencrypted local storage so local LAN testing still works; production deployments must serve over HTTPS or `localhost`.
- **Sync-Ready Schema (`diaryStorage.js`)**: Every entry stores `id` (UUID), `entryDate` (`YYYY-MM-DD`), `createdAt`, `updatedAt`, `syncVersion`, and `isDeleted` outside the encrypted payload so future zero-knowledge sync engines can reconcile versions without reading plaintext.

### 2. Page-Turning & Editable Content (`src/components/Diary/PageFlip.jsx`, `DiaryPage.jsx`)
- `HTMLFlipBook` (`react-pageflip` v2.0.3) is wrapped in `PageFlip.jsx` with `disableFlipByClick={true}` and `clickEventForward={false}`.
- All interactive elements inside `DiaryPage` (`input`, `textarea`, `button`) call `e.stopPropagation()` on `onMouseDown`, `onTouchStart`, and `onPointerDown` so clicking, typing, or selecting text never triggers an accidental page turn.
- On desktop (`> 820px`), `HTMLFlipBook` renders a 2-page spread (`usePortrait={false}`); when the entry count is odd, an `EndpaperPage` is appended so the right-hand page always remains balanced.
- On mobile (`<= 820px`), `usePortrait={true}` renders a single-page book with `touch-action: pan-y` on textareas so vertical scrolling inside long entries coexists with horizontal page swipes.
- `HTMLFlipBook` is keyed by layout mode, page count, and dimensions so `StPageFlip` re-initializes cleanly whenever entries are added/deleted or the viewport crosses the mobile breakpoint, preserving `startPage`.

### 3. Accessibility & Motion
- **Native `<dialog>`**: Both `LockScreen` and the delete confirmation modal in `DiaryBook` use native `<dialog>` with `.showModal()`, `overscroll-behavior: contain` on `dialog:modal` and `dialog::backdrop`, and `autofocus` on the safe Cancel action (`Keep Page`).
- **Reduced Motion**: Ambient dust and firefly animations in `AmbientEffects.css` are opted-in inside `@media (prefers-reduced-motion: no-preference)` and can also be paused/resumed at any time via the toolbar button (WCAG 2.2.2).

## Handoff Summary for Next Assistant

- **Verified**:
  - `npm test` (Vitest 2.1.8 + `fake-indexeddb`, 5/5 tests passing in `src/services/diaryStorage.test.js` covering PBKDF2 passcode verification, fresh-IV AES-GCM encryption, IndexedDB CRUD without plaintext leakage, and local date formatting).
  - `npm run build` (Vite 5.4.21, 0 errors).
  - `npm run dev` (HTTP 200 on port 5173).
- **Important**: In this Windows environment, Node/npm are managed via `fnm`. Run `fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression` before invoking `node` or `npm` in a fresh PowerShell session.
- **Suggested Next Steps**:
  1. Add UI component & end-to-end browser tests (e.g., Playwright) for the full 3D open/close, passcode, and page-flip flow.
  2. Implement passcode change (re-encrypting existing IndexedDB entries) and encrypted `.qpages` export/import.
  3. Generate PNG PWA icons (`192x192`, `512x512`) and reference them in `public/manifest.webmanifest`.
