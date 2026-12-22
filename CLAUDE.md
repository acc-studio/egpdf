# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

egPDF is a minimal, fully-local PDF reader/editor (Electron desktop + static web build). Privacy is a hard constraint: documents must never leave the machine — no network calls, no telemetry, no server component. OCR, fonts, and spellcheck all run locally.

## Commands

```
npm run build          # esbuild bundle: src/renderer.js → dist/renderer.js
npm start              # build + run the Electron app
npm test               # e2e suite against dev electron (test/run.mjs)
npm run test:packaged  # same suite against a real packaged .exe (electron-builder --dir)
npm run dist           # native installer for current platform → release/
npm run release        # build installer + publish a GitHub Release (replaces CI; see below)
node build-web.mjs     # static web build → web-dist/ (deployed to egpdf.vercel.app)
npm run build:extension # build extension viewer bundle → extension/viewer/
npm run build:android  # Android APK → release/egPDF.apk (scripts/android.mjs; --debug for a debug APK)
```

There is no lint/typecheck step and no unit tests. The test suite is one monolithic e2e scenario: `test/run.mjs` builds, generates a fixture (`test/make-sample.mjs`), launches the app with `--autotest=<dir>`, and the app drives itself via `src/autotest.js`, writing `test-results.json` + screenshots to `test/.out/<mode>/`. Individual checks cannot be run in isolation — to add coverage, extend the scenario in `src/autotest.js` and add a matching assertion to the `checks` array in `test/run.mjs`.

## Architecture

Two build targets share one renderer codebase; the split point is the `window.native` bridge:

- **Desktop**: `main.js` (Electron main: windows, dialogs, file IO, font path resolution, Tesseract OCR, printers, single-instance lock) + `preload.js` (exposes `window.native` via contextBridge, incl. the OS spellchecker probe) + `index.html` + `dist/renderer.js`.
- **Web**: `src/web-main.js` installs `src/native-web.js` as `window.native` (File System Access API, bundled Liberation fonts, tesseract.js in a Web Worker), then dynamically imports the same `renderer.js`. `build-web.mjs` assembles the static site and rewrites the CSP in `index.html`. Web has no spellcheck-repair stage (that needs the OS dictionary).
- **Browser Extension**: `src/ext-main.js` boots the web renderer in `extension/viewer/index.html#<pdf-url>`, fetching the target PDF directly into the in-tab egPDF viewer. `extension/background.js` uses declarativeNetRequest dynamic redirect rules for `*.pdf` URLs, `onHeadersReceived` detection for content-type based PDF links, and `webNavigation.onBeforeNavigate` for local `file:///` PDFs (e.g. from Chrome's download shelf). Desktop app association in Explorer is untouched.

Renderer modules (all bundled by esbuild, pdf.js for viewing / pdf-lib for writing):

- `src/renderer.js` — app shell: tabs, split view, toolbar wiring.
- `src/viewer.js` — pdf.js document/page rendering, text layer, zoom (persisted in localStorage under `egpdf.zoom`).
- `src/edits.js` — edit model. Edits are stored per-tab in **PDF user-space coordinates** (origin bottom-left, points) so they survive zoom; kinds: redact, whiteout, highlight, text, image, note. Nothing touches the file until save.
- `src/save.js` — the save pipeline (see gotchas) plus structural page ops (reorder/rotate/delete) and `makeFontLoader` (per-family TTF subset embedding with cache).
- `src/ocr.js` / `src/ocrbox.js` — full-page OCR (invisible text layer written into the PDF) and area OCR (popup text only); `ocrbox.js` also holds the conservative text-cleanup pass (ligatures, merged words, hyphenation, image preprocessing) shared by both.
- `src/spellfix.js` — dictionary-backed OCR spelling repair: bundled tr+en frequency lists (`vendor/dict`, loaded via the `dictText` bridge so it works on desktop *and* web) generate candidate corrections, but a candidate is only ever accepted when it differs from the OCR output purely by known glyph confusions (`CONFUSION_PAIRS`) — **a fix must never change what the page visually says**; keep that invariant when touching anything here. The OS spellchecker (desktop only) is a fallback candidate source behind the same gate.
- `src/print.js` — renders pages at print DPI **through the save pipeline** (so redactions/forms/edits print exactly as saved), M365-style preview, silent `webContents.print`.
- `src/search.js`, `src/compare.js` (word-level Myers diff), `src/organizer.js` (thumbnail sidebar), `src/fonts.js`, `src/icons.js`.
- `src/combine.js` — the Combine overlay: one thumbnail column per open tab, drag pages across documents to copy them in. A drop calls back into the renderer, which runs `insertPagesFrom` (save.js) as a structural op on the *target* tab (so it's undoable and remaps overlay edits); the source is never modified. Copies come from the source's `buildSavedPdf` output, so its edits/redactions come across baked in. Works on both desktop and web.
- `src/udf.js` — UYAP document (.udf) reader: unzips content.xml (DecompressionStream, no deps) and lays its paragraphs/tables/lists/header/footer/images out into a PDF with pdf-lib + the bundled Liberation faces (`web/fonts`, fetched via the `bundledFont` bridge — IPC on desktop, fetch on web/Android). `openBytes` converts any ZIP-with-content.xml on open; the tab gets `filePath: null` (Save → Save As, the .udf is never overwritten) and `sourcePath` = the original path. Covered by the `udf:` checks (fixture written by `test/make-sample.mjs`).
- `src/crypt.js` — password-protected PDFs. pdf-lib cannot decrypt (with `ignoreEncryption` it writes plain objects next to encrypted ones → unreadable output), so `openBytes` decrypts any file containing `/Encrypt` once on open (empty password first for permission-only files, else the password dialog) and the tab works on plain bytes; `tab.password` makes Save (and Android share, via `diskBytes`) re-encrypt with AES-256. Uses the `@cantoo/pdf-lib` fork **only here**, bytes in/out. The fork mishandles xref-stream sources (drops `/Info`, leaves the encrypt dict and old xref stream as objects) — `decryptPdf` cleans that up; keep it. Covered by the `password:` checks (fixture `sample-locked.pdf`).
- `src/links.js` — pure hyperlink helpers shared across all targets: decodes PDF UTF-16BE / Latin-1-wrapped UTF-8 strings, gates dangerous URI schemes, parses remote `#` page/dest fragments, formats tooltips, and lazily recovers `/Win`-only `/Launch`/`/GoToR` link targets via pdf-lib. `viewer.js` promotes pdf.js `unsafeUrl` relative/`file:` links so `<a>` elements actually render; `renderer.js` routes clicks through `native.resolveLink` / `native.openPath` / `native.openExternal`. Covered by the `links:` checks (fixture `links.pdf` + `docs/`).
- `src/update.js` — desktop self-update UI (banner + About dialog). All network access lives in `main.js`; this module only relays intent over the `window.native.update` bridge. On web `native.update` is null and the update controls hide themselves.

## Android app

`android/` is a Capacitor 8 project wrapping the web renderer; `node build-web.mjs --android` builds its web layer into `android-www/` (the Capacitor webDir), entry `src/android-main.js`.

- `src/native-android.js` — the `window.native` bridge: spreads the web bridge (OCR, fonts, dictionaries stay identical) and replaces file IO, pickers, print, share and the updater with the native `EgPdf` plugin (`android/app/src/main/java/com/azizcancengiz/egpdf/EgPdfPlugin.java`). Files reachable as plain paths are used as tab paths (Save writes back in place); content:// URIs get `egand/<n>/<name>` keys. Reads go through `Capacitor.convertFileSrc` + fetch (no base64); writes go base64 in 3 MB chunks, staged in a temp file and copied over the target only when complete.
- `src/mobile-ui.js` + `src/mobile.css` — the phone layout over the unchanged desktop renderer: home screen (MediaStore list of every PDF, newest first; needs "All files access"), slim top bar, tools sheet (clicks the hidden desktop toolbar buttons), active-tool pill, status toasts, pinch-zoom (CSS transform during the gesture, one `setZoom` at the end anchored on the page under the fingers), Android back button. Talks to the renderer via `window.egpdfShell`.
- `src/touch-dnd.js` — long-press → synthetic HTML5 drag events, so the organizer and Combine work by touch.
- Rendering must stay pdf.js: Android's own PdfRenderer (PDFium) drops Ş/Ğ/İ/ı from UYAP/iText PDFs with non-embedded Times New Roman (it only uses the native renderer for home-screen thumbnails).
- Version comes from `package.json` (versionCode = major·10000 + minor·100 + patch). Release APKs are signed with the key in `android/keystore.properties` (gitignored; the key lives in `~/.egpdf-signing/`) — every update must use the same key. The updater looks for an `egPDF.apk` asset on the latest GitHub release; releases without one are ignored by Android clients. `npm run release` builds and attaches it automatically when `android/keystore.properties` exists.
- Launcher icon is a vector adaptive icon (`res/drawable/ic_launcher_foreground.xml` + monochrome variant); legacy PNGs are drawn from the same geometry.

## Browser extension (in-tab viewer)

`extension/` is a standalone MV3 Chrome/Edge extension. When viewing a PDF in the browser (via online links or browser downloads), it displays the document directly in an egPDF browser tab rather than delegating to Chrome's built-in PDF viewer or Acrobat. Opening files from the file manager (Explorer) continues to launch the standalone desktop app as usual. Build the extension bundle with `npm run build:extension`.

## Self-update & privacy (desktop only)

The updater is the **only** network access in the app, and it contacts nothing but GitHub: `checkForUpdate` reads the latest release's version; `downloadUpdate` fetches the platform installer asset (`egPDF-Setup.exe` / `.dmg` / `.AppImage`) on explicit request. No document data is ever sent. It auto-checks ~2.5s after launch unless disabled (userData `settings.json` → `autoUpdateCheck`, toggled in the About dialog reachable from the status-bar version button). Install launches the downloaded NSIS oneClick installer (which reinstalls in place and relaunches) and quits. Version comparison is numeric major.minor.patch against `app.getVersion()`. The auto-check is skipped in `--autotest` mode.

## Save-pipeline gotchas (breakage-prone, verified by the test suite)

- Form values are saved via pdf.js `saveDocument()` **first** (writes appearance streams), then pdf-lib applies edits. pdf-lib must save with `{ updateFieldAppearances: false }` — otherwise it re-encodes appearances in WinAnsi and throws on Turkish characters.
- True redaction rasterizes the page at 300 dpi via pdf.js with boxes burned in, then replaces the page in pdf-lib; AcroForm fields on that page must be removed first.
- Unicode text needs an embedded TTF via @pdf-lib/fontkit (subset). Only plain `.ttf` files embed — `.ttc` collections (macOS Helvetica/Times, Windows Cambria) cannot, and are filtered out by the availability probe in `main.js`.
- Comments are real low-level `/Text` annotation dicts (visible in Acrobat); highlights are drawn rects with Multiply blend.
- Structural ops bake form values first, remap overlay-edit page numbers, and keep a 5-deep bytes history for Ctrl+Z.

## OCR gotchas

- `vendor/tessdata` holds **tessdata_best_int** (integerized best) models for tur/eng/ara/deu. Do NOT swap in float `tessdata_best` models: the tesseract.js WASM cores abort at recognition time with `missing function: DotProductSSE` — they only support integer LSTM models, and in Node the core choice ignores `legacyCore` (picked purely by OEM). Source for updates: `https://cdn.jsdelivr.net/npm/@tesseract.js-data/<lang>/4.0.0_best_int/<lang>.traineddata.gz`.
- `vendor/dict/{tr,de,ar}.txt` are CC-BY-SA-4.0 (FrequencyWords/OpenSubtitles); the attribution file `LICENSE-dictionaries.txt` must ship alongside them (both desktop and `web-dist/dict`). The subtitle corpora contain typos in their frequency tail — that's why `spellfix.js` has SOLID_FREQ/BOOST thresholds; don't remove them.
- The invisible OCR text layer picks a font per word by glyph coverage (`pickFont` in `ocr.js`) — Arabic needs this because Liberation (web) and the Linux stand-ins have no Arabic glyphs; the web bundle ships Noto Sans Arabic for it.
- A gated local-LLM refinement stage (node-llama-cpp + Qwen3-0.6B) was built and **removed on 2026-07-14 at the owner's request** after measurement: the 0.6B model missed Turkish OCR errors, proposed rewrites the confusion gate had to block, and cost 7–20s/sentence on CPU — while any fix that passes the gate is already reachable by the dictionary corrector. Don't re-add an LLM stage without new evidence (a larger model changes the economics, not the structural redundancy).

## Chromium gotchas (found by testing — don't "simplify" these away)

- Detaching an IntersectionObserver's root (even `appendChild` back into the same parent) permanently kills it — `DocView.attachTo` rebuilds the observer.
- rAF + IntersectionObserver stop when the window is occluded — hence `backgroundThrottling: false`, setTimeout-based renderVisible fallbacks, and retry-on-aborted-render (epoch check) in renderPage.

## Release & deploy

- **Desktop**: GitHub Actions runs on every push and PR (`.github/workflows/ci.yml`), testing and building on Windows, macOS, and Linux runners. Tag pushes (`v*`) automatically package and attach `egPDF-Setup.exe`, `egPDF.dmg`, and `egPDF.AppImage` to GitHub Releases. Releases can also be built and published locally with `npm run release` (`scripts/release.mjs`).
- **Web**: pushes to `main` auto-deploy to Vercel (egpdf.vercel.app) via `vercel.json` (`node build-web.mjs` → `web-dist/`, `npm install --ignore-scripts`). This is Vercel's own GitHub integration, independent of Actions. `.vercelignore` excludes build outputs and `*.pdf`; if a new asset directory doesn't reach the deploy, check it isn't ignored there.
- Version lives in `package.json`; bump it before tagging/releasing. The self-updater compares against the latest release tag, so a published release with a higher version is what triggers users' update banners.

## Windows dev environment notes

- Never round-trip source files or test JSON through PowerShell 5.1 `Get-Content`/`Set-Content` — it corrupts UTF-8 (Turkish characters). Read results with `[System.IO.File]::ReadAllText(path, [Text.Encoding]::UTF8)` or use the dedicated file tools.
- `--autotest` mode skips the single-instance lock, so tests run fine while a normal egPDF instance is open. Sandboxed preloads don't see app argv — test config reaches the renderer via IPC (`test:config`).
