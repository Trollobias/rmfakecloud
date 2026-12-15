# rmfakecloud & PDF Pusher Technical Documentation

Architectural reference, HTTP/auth contracts, security guardrails, design
system tokens, and fork customization guide for **rmfakecloud** and the
**rmfakecloud PDF Pusher** Manifest V3 Chrome extension.

---

## Table of Contents

1. [End-to-End Architecture & Data Flow](#end-to-end-architecture--data-flow)
   - [System Component Diagram](#system-component-diagram)
   - [MV3 Capture & Upload Lifecycle](#mv3-capture--upload-lifecycle)
   - [Project File Map](#project-file-map)
2. [HTTP Upload & Authentication Contracts](#http-upload--authentication-contracts)
   - [Connection Probe: GET /](#connection-probe-get-)
   - [PDF Upload: POST {baseUrl}{uploadPath}](#pdf-upload-post-baseurluploadpath)
   - [Authentication Modes (`buildAuthHeaders` & `authMiddleware`)](#authentication-modes-buildauthheaders--authmiddleware)
   - [Fork Payload Customization (`pipeline.ts`)](#fork-payload-customization-pipelinets)
3. [Storage, State Sync & Messaging Schema](#storage-state-sync--messaging-schema)
   - [Canonical Data Root & Upstream Migration (`DATA_DIR` / `DATADIR`)](#canonical-data-root--upstream-migration-data_dir--datadir)
   - [Document Tag Synchronization](#document-tag-synchronization)
   - [`rmfc_settings_v1` Schema](#rmfc_settings_v1-schema)
   - [`rmfc_push_status_v1` & `JOB_STATUS_UPDATE` Lifecycle](#rmfc_push_status_v1--job_status_update-lifecycle)
4. [Server-Side Configuration & Security Guardrails](#server-side-configuration--security-guardrails)
   - [Environment Variables (`.env.example`)](#environment-variables-envexample)
   - [Reverse Proxy, Body Limits & TLS](#reverse-proxy-body-limits--tls)
   - [Defense-in-Depth Security Controls](#defense-in-depth-security-controls)
5. [UI Design System & Accessibility Reference](#ui-design-system--accessibility-reference)
   - [Spacing Grid & Layout Breakpoints](#spacing-grid--layout-breakpoints)
   - [Semantic Design Tokens & Switchable Palettes](#semantic-design-tokens--switchable-palettes)
   - [Typography, Tabular Numerals & WCAG 2.2 AA](#typography-tabular-numerals--wcag-22-aa)
6. [Developer Workflows & Testing](#developer-workflows--testing)
7. [Troubleshooting Matrix](#troubleshooting-matrix)

---

## End-to-End Architecture & Data Flow

### System Component Diagram

```text
+-----------------------------------------------------------------------+
| Chrome Browser / Web Workbench (/extension)                           |
|                                                                       |
|  +------------------+   load/save/subscribe   +--------------------+  |
|  | PopupView        | <---------------------> | chrome.storage     |  |
|  | (PopupView.tsx)  |   JOB_STATUS_UPDATE     | .local             |  |
|  +--------+---------+                         | (localStorage      |  |
|           | START_PUSH_PDF                    |  fallback)         |  |
|           v                                   +---------+----------+  |
|  +------------------+   testRmfakecloudConnection       ^             |
|  | OptionsView      | ----------------------------------|             |
|  | (OptionsView.tsx)|   rmfc_settings_v1                |             |
|  +------------------+                                   |             |
|                                                         |             |
|  +------------------------------------------------------+----------+  |
|  | MV3 Service Worker (background.ts)                              |  |
|  |  1. chrome.debugger.attach(tabId, "1.3")                        |  |
|  |  2. Emulation.setEmulatedMedia({ media: "print" })              |  |
|  |  3. Page.printToPDF(...) -> base64 -> Uint8Array                |  |
|  |  4. finally: restore media "" & chrome.debugger.detach(tabId)   |  |
|  |  5. uploadPdfToRmfakecloud() -> POST {baseUrl}{uploadPath}      |  |
|  +------------------------------+----------------------------------+  |
+---------------------------------|-------------------------------------+
                                  | HTTPS / HTTP (AbortController 10s / 45s)
                                  v
+-----------------------------------------------------------------------+
| rmfakecloud Node.js / Express Server (server.ts)                      |
|                                                                       |
|  - Strict Origin / Extension CORS + CSRF Origin/X-Requested-With      |
|  - authMiddleware: Bearer JWT | Cookie JWT | Header JWT | HTTP Basic  |
|  - GET / (X-RMFC-Connection-Test: 1) -> Connection probe JSON         |
|  - POST /api/v1/upload -> Folder traversal guard + %PDF- magic bytes  |
|  - POST /ui/api/documents/upload -> Web UI & alternate upload route   |
|  - POST /ui/api/register -> Gated by ALLOW_REGISTRATION, >=15ch pass  |
+-----------------------------------------------------------------------+
```

### MV3 Capture & Upload Lifecycle

1. **Trigger:** `PopupView` validates the PDF filename and dispatches
   `START_PUSH_PDF` (or invokes `runPushPipeline()` directly inside the web
   workbench).
2. **Capture Phase (`phase: "capturing"`):** `captureTabPdf()` in
   `ui/src/extension/background.ts` attaches `chrome.debugger` v`1.3` to the
   active tab, enables `"print"` media emulation, and executes
   `Page.printToPDF`.
3. **Guaranteed Debugger Cleanup:** Inside the `finally` block of
   `captureTabPdf()`, media emulation is reset (`media: ""`) and
   `chrome.debugger.detach(target)` completes **before** control passes to the
   network layer—even if `Page.printToPDF` throws.
4. **Upload Phase (`phase: "uploading"`):** `runPushPipeline()` emits the
   byte size (`sizeBytes`) and calls `uploadPdfToRmfakecloud()` with a
   `45000ms` `AbortController` timeout.
5. **Completion (`phase: "uploaded"` / `"error"`):** On HTTP `2xx`, if
   `rememberLastFolder` is `true`, `lastUsedFolder` updates immediately via
   `patchSettings()`. Status is written to `rmfc_push_status_v1` and broadcast
   as `JOB_STATUS_UPDATE` with `debuggerDetached: true`.

### Project File Map

| Path | Responsibility |
| :--- | :--- |
| `server.ts` | Express 5 server: multi-mode auth, `/api/v1/upload`, `/ui/api/*`, CSP/CORS, Vite middleware |
| `ui/public/extension/manifest.json` | Manifest V3 permissions (`debugger`, `activeTab`, `storage`, `scripting`, `https://*/*`, `http://*/*`) |
| `ui/src/extension/types.ts` | TypeScript interfaces for settings, job status, diagnostics, and fork adaptations |
| `ui/src/extension/storage.ts` | `chrome.storage.local` + `localStorage` persistence, URL/folder/filename sanitizers |
| `ui/src/extension/pipeline.ts` | `buildAuthHeaders`, `testRmfakecloudConnection`, `uploadPdfToRmfakecloud`, error mapper |
| `ui/src/extension/background.ts` | MV3 service worker message handlers, `captureTabPdf`, `runPushPipeline` |
| `ui/src/extension/PopupView.tsx` | **Push PDF** card UI, status panel, byte/latency metrics |
| `ui/src/extension/OptionsView.tsx` | **Connection & Auth Options** form, **Test Connection**, immediate toggles |
| `ui/src/pages/Extension/index.tsx` | Integrated `/extension` (**PDF Pusher**) web workbench |
| `ui/src/App.scss` | Dual-theme tokens, switchable palettes, typography, tabular rules, breakpoints |
| `tests/security.test.ts` | Server auth, RBAC, registration, path traversal, SSRF, and header security tests |
| `tests/extension.test.ts` | Extension auth headers, multi-auth upload, debugger detach order, and error mapping tests |

---

## HTTP Upload & Authentication Contracts

### Connection Probe: `GET /`

Used by `testRmfakecloudConnection()` (`10000ms` `AbortController` timeout).

- **URL:** `{normalizedBaseUrl}/` (trailing slashes stripped).
- **Headers:** Active auth headers + `X-RMFC-Connection-Test: 1` +
  `Accept: application/json, text/html;q=0.9`.
- **Server Response (`200 OK`):**
  ```json
  {
    "ok": true,
    "server": "rmfakecloud",
    "user": "admin",
    "authMode": "bearer",
    "uploadPath": "/api/v1/upload"
  }
  ```
- **Fork Fallback:** If pointed at another fork returning HTML `200 OK` at `/`,
  `testRmfakecloudConnection()` reports reachability cleanly without requiring
  the JSON body.

### PDF Upload: `POST {baseUrl}{uploadPath}`

Used by `uploadPdfToRmfakecloud()` (`45000ms` `AbortController` timeout).

- **Default URL:** `{normalizedBaseUrl}/api/v1/upload` (runtime editable in
  `OptionsView`).
- **Headers:**
  - Active authentication headers (or `credentials: 'include'` for Cookie).
  - `X-RMFC-Folder: <normalizedFolder>` *(only emitted when a target folder
    is non-empty, e.g. `/Web Articles`)*.
- **Body (`multipart/form-data`):**

| Form Field | Type | Condition | Notes |
| :--- | :--- | :--- | :--- |
| `file` | `Blob` (`application/pdf`) | Always | Binary PDF payload with sanitized `.pdf` filename |
| `filename` | `string` | Always | Sanitized `.pdf` filename |
| `folder` | `string` | When folder specified | Normalized POSIX path (e.g. `/Web Articles`) |
| `parent` | `string` | When folder specified | Mirrors `folder` for forks expecting `parent` |

- **Server Success Response (`201 Created` / `200 OK`):**
  ```json
  {
    "id": "uuid",
    "name": "Article Title",
    "filename": "Article Title.pdf",
    "folder": "/Web Articles",
    "type": "pdf",
    "lastModified": "2026-12-15T18:00:00.000Z",
    "size": 48120
  }
  ```

### Authentication Modes (`buildAuthHeaders` & `authMiddleware`)

| `authMode` | Client Request (`buildAuthHeaders`) | Server Verification (`authMiddleware`) |
| :--- | :--- | :--- |
| `bearer` | `Authorization: Bearer <token>` *(strips duplicate `Bearer `)*, `credentials: "omit"` | Verifies `HS256` JWT (`aud: "web"`, `iss: "rmFake WEB"`) and active user lookup |
| `cookie` | `credentials: "include"`, `X-Requested-With: XMLHttpRequest` | Reads `HttpOnly` `.Authrmfakecloud` cookie + enforces Origin/Referer/CSRF check on mutations |
| `header` | `<authHeaderName>: <token>` *(default `X-Session-Token`)* | Reads configurable `RMFC_AUTH_HEADER_NAME` header and verifies `HS256` JWT |
| `basic` | `Authorization: Basic <base64(username:password)>` | Decodes UTF-8 `user:pass`, verifies `scrypt` password hash, rate-limits failures |

### Fork Payload Customization (`pipeline.ts`)

Fork-specific schema differences are isolated inside `uploadPdfToRmfakecloud()`
via the `ForkUploadAdaptation` parameter in `ui/src/extension/pipeline.ts`:

```ts
export interface ForkUploadAdaptation {
  bodyMode?: "multipart" | "raw"; // "raw" sends application/pdf + X-RMFC-Filename
  fileFieldName?: string;         // default: "file"
  filenameFieldName?: string;     // default: "filename"
  folderFieldName?: string;       // default: "folder"
  parentFieldName?: string;       // default: "parent"
  folderHeaderName?: string;      // default: "X-RMFC-Folder"
  extraFields?: Record<string, string>;
}
```

To adapt the extension for a fork expecting `bodyMode: "raw"` or a custom
multipart key such as `document`, pass `forkAdaptation` in `background.ts` or
adjust the default object inside `uploadPdfToRmfakecloud()`.

---

## Storage, State Sync & Messaging Schema

### Canonical Data Root & Upstream Migration (`DATA_DIR` / `DATADIR`)

`server.ts` (`resolveDefaultDataDir()`) resolves the persistent root
explicitly at startup and logs its absolute path (`[startup] storage=...`):

1. `DATA_DIR` or `DATADIR` environment variable (resolved via
   `path.resolve()` so relative paths resolve cleanly).
2. `/data` when present on disk (container / TrueNAS default).
3. `./data` relative to `process.cwd()` when `/data` is absent.

Inside the resolved root, `server/storage.ts` initializes `state/`
(`users.json`, `docs.json`, `config.json`, `pairing-codes.json`,
`passcode-resets.json`), `files/` (`<docId>.bin`, `<docId>.metadata`), and
`tmp/`, clearing orphaned `*.tmp` files on boot and performing all writes
atomically (`writeFile -> fsync -> rename`).

When `LEGACY_IMPORT_ENABLED !== "false"`, `server/legacyImporter.ts` scans
`LEGACY_DATA_DIR` (if configured) and auto-detects upstream
`ddvk/rmfakecloud` layouts placed directly inside `DATA_DIR`:

1. **Hidden `.userprofile` YAML Discovery (`users/<username>/.userprofile`):**
   Dotfiles are never skipped when scanning user folders. Each `.userprofile`
   is parsed with `js-yaml`, extracting `username`, bcrypt/scrypt password hash
   (`$2a$` / `$2b$` / `$2y$` / `$2x$` preserved transparently alongside
   `scrypt`), `email`, `admin` / `isAdmin`, `sync15`, and `integrations`.
2. **Legacy v1 Format (`sync15: false`):** Reads `[UUID].metadata` +
   `[UUID].zip` archives (and `trash/` subdirectories, mapping trashed entries
   to `parentId: "trash"`). Embedded `.content` JSON provides `fileType` and
   `tags`; `.pdf` / `.epub` payloads are extracted and magic-byte verified,
   while `.rm` notebook archives remain `.zip` / `.rmdoc` payloads.
3. **Sync 1.5 Hash-Tree (`users/<username>/sync/`):** Reads `sync/root` (or
   `sync/root.schema` / `sync/index`) and walks the content-addressable root
   index → document index → subfile blobs (`<hash>` or `<hash[0..1]>/<hash>`)
   to reconstruct folders (`CollectionType`), titles (`visibleName`), `parent`,
   `deleted` / `trash` state, `tags`, and `.pdf` / `.epub` / packaged `.rmdoc`
   notebook payloads.
4. **Verify-Then-Purge Invariant:** Every user, folder, and document is
   written atomically and verified (file existence, non-zero byte size,
   SHA-256 digest match, and valid `.metadata` / index JSON parse) before
   unlinking legacy source files and pruning empty `sync/`, `trash/`,
   `users/<username>/`, and `users/` folders. Any failed or corrupt item keeps
   its legacy source files intact.

### Document Tag Synchronization

Tags extracted from upstream `.metadata` and `.content` entries are normalized
via `normalizeTags()` (control-character stripped, trimmed, case-insensitively
deduplicated, capped at `12` tags × `32` chars) and stored on `DocRecord.tags`
and `<docId>.metadata`. Edits via **Documents** (`PATCH /ui/api/documents/:id/tags`),
uploads (`POST /api/v1/upload`, `POST /ui/api/documents/upload`), and tablet
sync (`GET /document-storage/json/2/docs`, `PUT /sync/v2/files/:docid/metadata`)
stay synchronized atomically.

### `rmfc_settings_v1` Schema

Persisted in `chrome.storage.local` with automatic `localStorage` fallback for
the `/extension` web workbench (`ui/src/extension/storage.ts`).

```json
{
  "baseUrl": "https://cloud.example.com",
  "uploadPath": "/api/v1/upload",
  "defaultFolder": "/Web Articles",
  "authMode": "bearer",
  "authToken": "",
  "authHeaderName": "X-Session-Token",
  "rememberLastFolder": true,
  "lastUsedFolder": "",
  "themePreference": "system"
}
```

### `rmfc_push_status_v1` & `JOB_STATUS_UPDATE` Lifecycle

`savePushStatus()` writes to `rmfc_push_status_v1` and emits a
`{ type: "JOB_STATUS_UPDATE", payload: PushJobStatus }` runtime message (plus a
window `CustomEvent` for same-tab workbench views):

- `capturing` -> `{ phase, jobId, filename, folder, debuggerDetached: false }`
- `uploading` -> `{ phase, jobId, filename, folder, sizeBytes, debuggerDetached: true }`
- `uploaded` -> `{ phase, jobId, filename, folder, sizeBytes, durationMs, httpStatus, debuggerDetached: true, documentId }`
- `error` -> `{ phase, jobId, filename, folder, httpStatus, debuggerDetached: true, message, actionHint }`

---

## Server-Side Configuration & Security Guardrails

### Environment Variables (`.env.example`)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `DATA_DIR` / `DATADIR` | `/data` if present, else `./data` | Canonical persistent root (`state/`, `files/`, `tmp/`); relative paths resolve via `path.resolve()` |
| `LEGACY_IMPORT_ENABLED` | `true` | Enables automatic verify-then-purge import of upstream `ddvk/rmfakecloud` data |
| `LEGACY_DATA_DIR` | *(empty)* | Optional separate mount path for legacy upstream `data/` migration |
| `PORT` | `3000` | HTTP listen port |
| `JWT_SECRET_KEY` | *(required >= 32 chars in prod)* | `HS256` signing secret; production fails closed if weak or unset |
| `USER` / `PASS` | *(empty)* | Optional seeded admin credentials; when unset, first-run `/setup` claims admin once |
| `ALLOW_REGISTRATION` | `false` | Enables `/register` UI and `POST /ui/api/register` when `"true"` |
| `TRUSTED_PROXY_RANGES` | `loopback,linklocal,uniquelocal` | Reverse-proxy trust list for accurate client IP & HTTPS detection |
| `CORS_ALLOWED_ORIGINS` | *(empty)* | Comma-separated web origins permitted for cross-origin API access |
| `ALLOWED_EXTENSION_IDS` | *(empty)* | Chrome extension IDs allowed as `chrome-extension://<id>` CORS origins |
| `ENABLE_CSP_ENFORCE` | `false` | Switches `Content-Security-Policy-Report-Only` to enforcing mode |
| `ENABLE_X_FRAME_OPTIONS` | `false` | Adds `X-Frame-Options: SAMEORIGIN` when enabled |
| `SESSION_TTL` | `24h` | Web JWT expiration interval |
| `RMFC_AUTH_HEADER_NAME` | `X-Session-Token` | Custom header accepted by `authMiddleware` and CORS preflight |

### Reverse Proxy, Body Limits & TLS

- **Large PDF Uploads:** Express `multer` permits up to `100 MB` per file (`20`
  files max). Configure Nginx (`client_max_body_size 100m;`) or your proxy to
  match; otherwise the proxy rejects payloads with `413` before reaching
  `server.ts`.
- **TLS & Self-Signed Certificates:** For `cookie` mode over HTTPS (`x-forwarded-proto: https`),
  cookies emit with `HttpOnly; Secure; SameSite=None; Partitioned`. Chrome MV3
  `fetch()` trusts certificates trusted by the OS/Chrome store—import local
  CA roots into your OS trust store or terminate TLS with a valid certificate.
- **CORS for Extension & Workbench:** Add your unpacked extension ID to
  `ALLOWED_EXTENSION_IDS` so preflight `OPTIONS` requests succeed with
  `Access-Control-Allow-Credentials: true` and `Access-Control-Allow-Headers`
  for `Authorization`, `X-RMFC-Folder`, `X-Session-Token`, and
  `X-RMFC-Connection-Test`.

### Defense-in-Depth Security Controls

- **Deny-by-Default Auth & Ownership:** Every `/ui/api/*` data route and
  `/api/v1/upload` requires `authMiddleware`. Documents, folders, and
  integrations scope strictly by `userId`. Deleting a user immediately
  invalidates active JWTs on the next request.
- **Password Policy & Least Privilege:** Self-registration (`POST /ui/api/register`)
  requires `>= 15` characters (`<= 128`), validates optional email format,
  returns `409` on duplicate username/email, and hardcodes `isAdmin: false`.
  Passwords are hashed with per-user random 16-byte salts via `crypto.scryptSync`.
- **Rate Limiting:** Auth (`login`, `register`, `setup`, `profile`, `pairing`,
  `basic-auth`) enforces sliding-window limits and responds with `429` +
  `Retry-After`.
- **Path, Upload & SSRF Protections:** Folder paths reject null bytes,
  control characters, backslashes, `..` traversal, and depth `> 20`. Uploads
  verify `%PDF-` / EPUB / ZIP magic bytes and return `Content-Disposition: attachment`
  with `X-Content-Type-Options: nosniff`. Integrations block `localfs`,
  loopback, private CIDRs, and link-local metadata endpoints. Express error
  handlers never expose stack traces or filesystem paths.

---

## UI Design System & Accessibility Reference

### Spacing Grid & Layout Breakpoints

- **Spatial Grid:** `4px` (`4dp`) micro-step and `8px` (`8dp`) base unit
  (`gap: 4px/8px/12px/16px/24px`, `44px` minimum interactive touch targets).
- **Responsive Breakpoints (`Documents.module.scss`, `App.scss`, `Extension.module.scss`):**

| Tier | Width Range | Layout Behavior |
| :--- | :--- | :--- |
| **Compact** | `< 600px` (`< 600dp`) | Single-column file view; **Folders** slide-out drawer; stacked **Popup** / **Connection Options** tabs in workbench |
| **Medium** | `600px – 959px` | Persistent `240px` folder rail + Size column in file table |
| **Expanded** | `>= 960px` | `288px` folder rail + Size & Last Modified columns; side-by-side **PDF Pusher** workbench (`>= 992px`) |

### Semantic Design Tokens & Switchable Palettes

Defined in `ui/src/App.scss` (`data-theme="light" | "dark"`, `data-palette="terracotta" | "cobalt" | "forest" | "plum"`):

| Semantic Role | CSS Custom Property (`App.scss`) | Light Default | Dark Default |
| :--- | :--- | :--- | :--- |
| Canvas background (`--bg-canvas`) | `--rm-canvas` | `#f2f2ee` | `#111317` |
| Card / panel surface (`--bg-surface`) | `--rm-surface` | `#fbfbfa` | `#181b21` |
| Subtle raised surface | `--rm-surface-alt` | `#eaeae4` | `#20242c` |
| Primary text (`--text-primary`) | `--rm-text` | `#1a1b1e` | `#eceef2` |
| Secondary text | `--rm-text-secondary` | `#43464e` | `#cfd4dd` |
| Muted metadata (`--text-muted`) | `--rm-text-muted` | `#585c66` | `#9da4b2` |
| Hairline divider | `--rm-border-subtle` | `#dcdcd5` | `#2b303b` |
| Control border (`--border-control`) | `--rm-border-control` | `#6b6e78` | `#737b8a` |
| Primary accent (`--accent`) | `--rm-accent` | `#b84b0b` *(Terracotta)* | `#f08a43` *(Terracotta)* |
| Focus outline (`--focus-ring`) | `--rm-focus-ring` | `#1d4ed8` | `#60a5fa` |

Preset overrides via `:root[data-palette="..."]` adjust `--rm-accent`,
`--rm-accent-hover`, `--rm-accent-text`, `--rm-selected`, and `--rm-focus-ring`
for **Cobalt**, **Forest**, and **Plum** across both Light and Dark themes.

### Typography, Tabular Numerals & WCAG 2.2 AA

- **Fonts:** `Fraunces` (display headings), `Plus Jakarta Sans` (body &
  controls), and `JetBrains Mono` (code, pairing codes, status metrics).
- **Tabular Alignment:** `.tabular-nums` (`font-variant-numeric: tabular-nums`)
  keeps file sizes, timestamps, password character counts, byte metrics, HTTP
  statuses, and latencies vertically aligned.
- **WCAG 2.2 AA:** Normal text maintains `>= 4.5:1` contrast, interactive
  borders/focus rings maintain `>= 3:1` contrast (`outline: 2px solid var(--rm-focus-ring)`),
  and status banners pair color with explicit icons and text labels (never
  color alone).

---

## Developer Workflows & Testing

| Task | Command |
| :--- | :--- |
| Start dev server (Express + Vite middleware on port `3000`) | `npm run dev` |
| Type-check & build production UI bundle (`ui/dist/`) | `npm run build` |
| Start production server | `JWT_SECRET_KEY=<32+ chars> npm start` |
| Lint workspace (`eslint`) | `npm run lint` |
| Run security & extension integration tests | `npx tsx --test tests/security.test.ts tests/extension.test.ts` |

---

## Troubleshooting Matrix

| Symptom / Status | Root Cause | Resolution |
| :--- | :--- | :--- |
| `HTTP 400` | Invalid folder path (`..`, `\`, control chars), bad filename, or targeting `Trash` | Use normalized paths like `/Web Articles` and plain `.pdf` filenames. |
| `HTTP 401` | Expired/invalid JWT, wrong Basic password, or unauthenticated Cookie session | Refresh token in **Options**, check `username:password`, or sign in to the web UI. |
| `HTTP 403` (Upload / API) | Unlisted Chrome extension origin or missing CSRF `X-Requested-With` header | Add the extension ID to `ALLOWED_EXTENSION_IDS`; ensure `buildAuthHeaders()` cookie mode sets `X-Requested-With`. |
| `HTTP 403` (`/ui/api/register`) | `ALLOW_REGISTRATION` is unset or `"false"`, or initial admin setup is unfinished | Complete first-run setup and set `ALLOW_REGISTRATION=true` in environment config. |
| `HTTP 404` / `405` | Configured `uploadPath` does not match server route or target folder missing | Set `uploadPath` to `/api/v1/upload` (or `/ui/api/documents/upload`) in **Options**. |
| `HTTP 413` | File exceeds proxy `client_max_body_size` or Express `100 MB` `multer` limit | Raise proxy body limit or print fewer pages/disable heavy backgrounds. |
| `HTTP 422` | Uploaded buffer failed `%PDF-` magic-byte verification | Ensure `Page.printToPDF` produced valid binary PDF bytes (`Uint8Array`). |
| `HTTP 429` | Sliding-window rate limit exceeded on auth endpoint | Wait for the `Retry-After` seconds header before retrying. |
| `HTTP 5xx` | Unhandled server or upstream reverse-proxy error | Check `rmfakecloud` stdout logs (`[server-error]`) and proxy upstream status. |
| `AbortError` (`10s` / `45s`) | Connection test exceeded `10000ms` or upload exceeded `45000ms` | Verify server reachability, TLS handshake, and network latency. |
| Cannot attach `chrome.debugger` | Restricted URL (`chrome://`, `chrome-extension://`, Chrome Web Store) or DevTools already attached | Switch to a standard `http://` or `https://` tab and close open Chrome DevTools on that tab. |
