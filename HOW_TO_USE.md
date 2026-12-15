# Using rmfakecloud & PDF Pusher

This guide covers daily use of your self-hosted **rmfakecloud** library
and the **rmfakecloud PDF Pusher** Manifest V3 Chrome extension.

---

## Table of Contents

1. [Getting Started & Account Access](#getting-started--account-access)
   - [First-Run Administrator Setup](#first-run-administrator-setup)
   - [Signing In](#signing-in)
   - [Creating a Self-Service Account](#creating-a-self-service-account)
   - [Switching Light/Dark Themes & Color Palettes](#switching-lightdark-themes--color-palettes)
2. [Managing Your Library in rmfakecloud](#managing-your-library-in-rmfakecloud)
   - [Navigating Documents & Folders](#navigating-documents--folders)
   - [Uploading Files & Creating Folders](#uploading-files--creating-folders)
   - [Deleting, Undoing & Restoring from Trash](#deleting-undoing--restoring-from-trash)
   - [Using Integrations, Connect, Screen Share & Admin](#using-integrations-connect-screen-share--admin)
3. [Connecting Your reMarkable Tablet (rM1, rM2, Paper Pro)](#connecting-your-remarkable-tablet-rm1-rm2-paper-pro)
   - [Prerequisites & Safety Warning](#prerequisites--safety-warning)
   - [Step 1: Back Up & Enable SSH / Developer Mode](#step-1-back-up--enable-ssh--developer-mode)
   - [Step 2: Connect via SSH & Configure Hosts or Client](#step-2-connect-via-ssh--configure-hosts-or-client)
   - [Step 3: Enter the One-Time Pairing Code & Verify Sync](#step-3-enter-the-one-time-pairing-code--verify-sync)
   - [Step 4: Reverting Back to Official reMarkable Cloud](#step-4-reverting-back-to-official-remarkable-cloud)
4. [Installing & Using rmfakecloud PDF Pusher](#installing--using-rmfakecloud-pdf-pusher)
   - [Building & Loading the Unpacked Extension](#building--loading-the-unpacked-extension)
   - [Configuring Server URL & Authentication](#configuring-server-url--authentication)
   - [Verifying Setup with Test Connection](#verifying-setup-with-test-connection)
   - [Immediate-Effect Toggles](#immediate-effect-toggles)
5. [Pushing Webpages as PDFs](#pushing-webpages-as-pdfs)
   - [Using the Push PDF Popup](#using-the-push-pdf-popup)
   - [Capture Options & Paper Sizes](#capture-options--paper-sizes)
   - [Testing in the Web Workbench](#testing-in-the-web-workbench)
6. [Keyboard Shortcuts & Quick Reference](#keyboard-shortcuts--quick-reference)
7. [Common Errors & How to Fix Them](#common-errors--how-to-fix-them)

---

## Getting Started & Account Access

### First-Run Administrator Setup

When starting a brand-new server without preset `USER` and `PASS`
environment variables, **rmfakecloud** opens a one-time setup form:

1. Open your server URL in a browser.
2. Under **Create Admin Account**, enter a **Username** and a **Password**
   of at least `8` characters.
3. Click **Create Admin Account**.
4. Once created, the setup screen locks permanently and future visits show
   **Sign in**.

### Signing In

1. Open `/login` (or your server root).
2. Enter your **Username** (or email address) and **Password**.
3. Click **Sign in** to open **Documents**.

### Creating a Self-Service Account

Self-registration is controlled by the server administrator via
`ALLOW_REGISTRATION`:

| Server Setting | What You See on the Sign-In Card | Behavior |
| :--- | :--- | :--- |
| `ALLOW_REGISTRATION=false` *(default)* | *Registration is currently disabled by the server administrator.* | Sign-in only; ask an admin to add you under **Admin**. |
| `ALLOW_REGISTRATION=true` | `Don't have an account? Register` below **Sign in** | Opens self-service **Create account**. |

When registration is enabled:

1. Below **Sign in**, click **Register** (or open `/register`).
2. Enter a **Username** (`2–64` characters: letters, numbers, `.`, `_`, `-`, or `@`).
3. Optionally enter an **Email** address.
4. Enter a **Password** of at least `15` characters (a live counter shows
   remaining characters) and re-enter it in **Confirm password**.
5. Click **Create account** to sign in and seed your starter folders.
6. Press `Escape` or click **Already have an account? Sign in** at any time
   to return to **Sign in**.

### Switching Light/Dark Themes & Color Palettes

On first visit, **rmfakecloud** follows your system theme
(`prefers-color-scheme`). You can override both theme and accent palette:

1. **Theme (Light / Dark):** Click the **Light** / **Dark** switch in the
   top header bar to toggle immediately. Your choice is saved in
   `localStorage` (`rm-theme`).
2. **Color Palette:** Choose **Terracotta**, **Cobalt**, **Forest**, or
   **Plum** from the user profile menu (`UserID` dropdown), the mobile
   drawer, or the **Color Palette** section on **Sign in**. Your palette
   is saved in `localStorage` (`rm-palette`).

---

## Managing Your Library in rmfakecloud

### Navigating Documents & Folders

The **Documents** workspace (`My Files` and `Trash`) stays synchronized
across three regions:

1. **Left Folder Tree:** Click expand/collapse carets (`>`) next to folders
   to browse nested directories, or select a folder name to open it.
2. **Search Filter:** Click the magnifying glass button in the tree header
   and type under **Filter Folders & Files** to narrow visible folders.
3. **Breadcrumb Bar & Back Button:** Click any ancestor folder in the
   breadcrumb trail or click **Back** to move up one level.
4. **Compact Screens (`< 600px`):** The folder rail collapses automatically
   into a slide-out **Folders** drawer accessible from the **Folders**
   button at the top of the workspace.
5. **View Layout:** Switch between **List** (Name, Size, Last Modified) and
   **Grid** views using the segmented toggle in the toolbar, or click any
   column header to sort.

### Uploading Files & Creating Folders

Supported document formats are `.pdf`, `.epub`, `.rmdoc`, and `.zip`.

1. Open the destination folder in **Documents**.
2. Click **Upload** (primary button) to choose files, or drag and drop
   files directly onto the dropzone above the file list.
3. To add a subfolder, click **Create Folder**, enter a **Folder Name**,
   and click **Create Folder** again.

### Deleting, Undoing & Restoring from Trash

1. Select one or more checkboxes next to items you want to remove. The
   **Delete N items** button stays secondary until at least one item is
   selected.
2. Click **Delete N items**.
3. Review the item list in the confirmation dialog. **Keep items** is
   focused by default to prevent accidental deletion.
4. Click **Delete N items** to move them to **Trash** (or permanently
   delete them when already inside **Trash**).
5. Right after moving items to **Trash**, click **Undo** on the toast
   notification to restore them immediately, or open **Trash** later,
   select items, and click **Restore N items**.

### Using Integrations, Connect, Screen Share & Admin

| Top-Level Section | Purpose | Common Actions |
| :--- | :--- | :--- |
| **Documents** | Browse, preview, upload, and organize files | `Upload`, `Create Folder`, download `.pdf` / `.rmdoc` |
| **Integrations** | Connect external storage and feeds | Click **Add Integration** for WebDAV, FTP, Dropbox, ICS Calendar, or Webhook |
| **Connect** | Pair a reMarkable tablet or desktop client | Copy the 8-character **One-Time Pairing Code**, click **Generate Code**, or remove paired devices |
| **Screen Share** | View a live canvas mirror of your tablet | Connect, rotate, and toggle fullscreen view |
| **PDF Pusher** | Test and configure the web-to-PDF extension | Open **Popup** & **Connection Options** workbench |
| **Admin** *(Admin only)* | Manage server user accounts | Click **Add User**, edit emails/passwords, or delete accounts |

---

## Connecting Your reMarkable Tablet (rM1, rM2, Paper Pro)

Use this walkthrough to connect a **reMarkable 1**, **reMarkable 2**, or
**reMarkable Paper Pro** tablet to your self-hosted **rmfakecloud** server.

### Prerequisites & Safety Warning

Before modifying your tablet, confirm you have:

1. **Reachable Server URL:** Your **rmfakecloud** address (`http://` on a
   trusted LAN or WireGuard/Tailscale VPN, or `https://` behind a reverse
   proxy). If you use a self-signed or private CA certificate over `https://`,
   you must install your root CA certificate on the tablet so TLS validation
   succeeds.
2. **Tablet SSH Credentials:** On your tablet, open **Settings → General →
   Help → Copyrights and licenses** (on older firmware, **Settings → About →
   Copyrights and licenses**) to find the tablet's IP address, `root`
   username, and SSH password.
3. **One-Time Pairing Code:** Sign in to the **rmfakecloud** web UI and open
   **Connect** to generate an 8-character code (valid for `10` minutes).

> **Important Safety Warning (Developer Mode & Factory Reset):**
> On **reMarkable Paper Pro** and newer reMarkable OS firmware versions,
> SSH access requires enabling **Developer Mode** first. Enabling Developer
> Mode **factory-resets your tablet** and erases local notebooks. **Back up
> all local notebooks and files before toggling Developer Mode.**

### Step 1: Back Up & Enable SSH / Developer Mode

1. Export or back up any unsynced notebooks via USB or the official app if
   you have not already done so.
2. If your tablet menu does not show an SSH password under **Copyrights and
   licenses**, enable **Developer Mode** under **Settings → General →
   Software** (follow the on-screen prompts and let the reset finish).
3. Reconnect your tablet to Wi-Fi (or plug in via USB-C for `10.11.99.1`),
   then note the IP address and `root` SSH password from **Settings →
   General → Help → Copyrights and licenses**.

### Step 2: Connect via SSH & Configure Hosts or Client

1. Open a terminal on your computer and connect to the tablet:
   ```bash
   ssh root@<tablet-ip>
   ```
   Enter the `root` password shown on your tablet when prompted.
2. On newer OS releases (OS `3.x+` and **reMarkable Paper Pro**), the root
   filesystem is mounted read-only by default. Remount it read-write before
   making changes:
   ```bash
   mount -o remount,rw /
   ```
3. Choose either the client installer or hosts/certificate configuration:
   - **Option A — Standard `rmfakecloud` Client Installer:** Run the
     `rmfakecloud` tablet client/proxy installer (`rmfakecloud-proxy` or
     `installer.sh`) and enter your reachable server URL when prompted.
   - **Option B — `/etc/hosts` & CA Certificate (Direct Reverse Proxy):**
     Add entries in `/etc/hosts` pointing the five reMarkable cloud domains
     to your server's IP address (or reverse proxy IP):
     ```text
     <SERVER_IP> hwr-production-dot-remarkable-production.appspot.com
     <SERVER_IP> service-manager-production-dot-remarkable-production.appspot.com
     <SERVER_IP> local.appspot.com
     <SERVER_IP> my.remarkable.com
     <SERVER_IP> ping.remarkable.com
     ```
     If your reverse proxy uses a private or self-signed CA over `https://`,
     copy your root CA certificate (`rmfakecloud.crt`) onto the tablet and
     update the trust store:
     ```bash
     cp rmfakecloud.crt /usr/local/share/ca-certificates/rmfakecloud.crt
     update-ca-certificates
     ```
4. If you remounted `/` read-write, restore read-only mode, then restart the
   tablet interface service (or reboot):
   ```bash
   mount -o remount,ro /
   systemctl restart xochitl
   ```

### Step 3: Enter the One-Time Pairing Code & Verify Sync

1. In the **rmfakecloud** web UI, open **Connect** and copy your 8-character
   **One-Time Pairing Code** (click **Generate Code** if it expired).
2. On your tablet, open **Settings → Account → Connect to reMarkable cloud**
   (labeled **Pair** on some firmware versions).
3. Enter the 8-character pairing code and confirm.
4. **Verify your connection:**
   - Reload or check **Paired Devices** on the **Connect** page in the web UI
     and confirm your tablet appears with its pairing timestamp.
   - Upload a test `.pdf` in **Documents** (or push an article using
     **rmfakecloud PDF Pusher**) and run **Check for sync** on the tablet to
     confirm the document downloads cleanly.

### Step 4: Reverting Back to Official reMarkable Cloud

To disconnect cleanly and return your tablet to the official reMarkable
cloud:

1. On the tablet, open **Settings → Account** and unpair / log out.
2. Connect via SSH (`ssh root@<tablet-ip>`) and remount writable if needed:
   ```bash
   mount -o remount,rw /
   ```
3. Undo whichever setup method you used:
   - If you installed an `rmfakecloud` client service/proxy, stop, disable,
     and remove its systemd unit/binary according to the installer's
     uninstall option.
   - If you edited `/etc/hosts`, remove the `rmfakecloud` domain lines.
   - If you added a custom CA certificate, remove it and refresh trusted
     certificates:
     ```bash
     rm -f /usr/local/share/ca-certificates/rmfakecloud.crt
     update-ca-certificates --fresh
     ```
4. Restore read-only mode and restart `xochitl`:
   ```bash
   mount -o remount,ro /
   systemctl restart xochitl
   ```
5. Pair your tablet again under **Settings → Account** using a code from
   `my.remarkable.com`.

---

## Installing & Using rmfakecloud PDF Pusher

### Building & Loading the Unpacked Extension

1. In the repository root, install dependencies and build the bundle:
   ```bash
   npm install && npm run build
   ```
   *(If working directly inside `ui/`, `npm install && npm run build` emits
   compiled assets to `ui/dist/` alongside `ui/public/extension/manifest.json`.)*
2. Open Chrome and go to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the built extension output directory
   (`dist/` or `ui/dist/`).
5. Pin **rmfakecloud PDF Pusher** to your toolbar for one-click access.

### Configuring Server URL & Authentication

Open **Options** (from the extension icon menu or the **Options** button on
the **Push PDF** card) and fill in:

| Setting | Storage Key Field | Default | Description |
| :--- | :--- | :--- | :--- |
| **Server URL** (`Base URL`) | `baseUrl` | Current origin (workbench) | Base URL of your rmfakecloud host; trailing slashes are stripped automatically. |
| **Upload endpoint path** | `uploadPath` | `/api/v1/upload` | Server upload path; editable at runtime without rebuilding the extension. |
| **Default target folder** | `defaultFolder` | `/Web Articles` | Destination folder in **Documents**; missing folders are created automatically. |
| **Authentication mode** | `authMode` | `cookie` / `bearer` | Choose `Cookie`, `Bearer`, `Header`, or `Basic` (see table below). |
| **Token / Credentials** | `authToken` | *(empty)* | JWT/token for `Bearer` or `Header`, or `username` + `password` for `Basic`. |
| **Custom header name** | `authHeaderName` | `X-Session-Token` | Header used when **Authentication mode** is set to `Header`. |

Choose the **Authentication mode** that matches your setup:

| Mode | Best For | Requirements |
| :--- | :--- | :--- |
| **Cookie** | Same-browser use after signing in to rmfakecloud | Active login session cookie in the browser (`credentials: 'include'`) |
| **Bearer** | Token-based automation or cross-profile Chrome use | Valid session JWT (`Authorization: Bearer <token>`) |
| **Header** | Reverse proxies or forks expecting a custom session header | Valid token sent in `<authHeaderName>` (default `X-Session-Token`) |
| **Basic** | Reverse proxies or setups using username/password auth | Username and password encoded as `Authorization: Basic ...` |

Click **Save Connection** after editing **Base URL**, **Upload endpoint
path**, **Default target folder**, or credentials.

### Verifying Setup with Test Connection

1. Under **Connection & Auth Options**, click **Test Connection**.
2. The extension sends an authenticated `GET {baseUrl}/` request with a
   `10s` timeout.
3. A green **Connection verified** banner shows HTTP status, round-trip
   latency (`ms`), and authenticated user ID. If it fails, follow the
   **Next step** guidance in the banner.

### Immediate-Effect Toggles

Two controls in **Options** apply and save immediately without clicking
**Save Connection**:

1. **Remember last used folder:** Saves the folder from each successful
   (`2xx`) upload into `lastUsedFolder` and pre-fills it on your next push.
2. **Extension theme preference:** Switches immediately between **System**,
   **Light**, and **Dark** appearance.

---

## Pushing Webpages as PDFs

### Using the Push PDF Popup

1. Navigate to the article or webpage you want to read on your tablet.
2. Click the **rmfakecloud PDF Pusher** toolbar icon to open **Push PDF**.
3. Review or edit **PDF filename** (unsafe path characters are removed and
   `.pdf` is appended automatically).
4. Review or override **Target folder** for this single capture (leave blank
   for `My Files` root).
5. Click **Push PDF to Server**.
6. Watch the live status panel move from **Capturing page** to **Uploading
   to server** (showing byte size) and finally **Upload complete** with HTTP
   status, duration (`ms`), destination folder, and **Debugger: Detached**.

### Capture Options & Paper Sizes

When printing pages in Chrome (`Page.printToPDF` over Chrome DevTools
Protocol `1.3`), pages render cleanly using print CSS emulation before the
debugger detaches:

| Option | Default Behavior | Customization / Fork Notes |
| :--- | :--- | :--- |
| **CSS media mode** | `print` during capture, restored to `""` on `finally` | Switches layout to print stylesheets; can be set to `screen` in `captureTabPdf()`. |
| **Include background graphics** | `true` (`printBackground: true`) | Preserves diagrams, code blocks, and tinted callouts in generated PDFs. |
| **Paper size & margins** | `0.4 in` margins, `preferCSSPageSize: true` | Fork maintainers can pass `paperWidth` / `paperHeight` to `Page.printToPDF` for **A4** (`8.27 × 11.69 in`), **US Letter** (`8.5 × 11 in`), or **reMarkable (`157 × 209 mm` / `6.18 × 8.23 in`)**. |
| **Orientation** | Portrait (`landscape: false`) | Pass `landscape: true` in `captureTabPdf()` params for wide tables/slides. |
| **Declutter page before capture** | Standard print stylesheet rules | Optional content-script pre-pass can strip sticky navbars or cookie banners prior to `Page.printToPDF`. |

### Testing in the Web Workbench

You do not need to load Chrome unpacked to verify server uploads and error
handling:

1. Sign in to the **rmfakecloud** web UI and click **PDF Pusher** in the top
   navigation bar (route `/extension`).
2. On narrow screens, use the **Popup** and **Connection Options** tabs; on
   desktop, both panels appear side by side.
3. Click **Test Connection** in **Connection Options** to run a live `GET /`
   probe against the running server using any of the 4 auth modes.
4. Click **Push PDF to Server** in **Push PDF** to generate a real valid
   PDF-1.4 document in-browser and upload it via `POST /api/v1/upload`.
5. Click **View uploaded PDF in Documents** in the confirmation card to open
   and preview the uploaded document inside **Documents**.
6. To test HTTP error handling (`401`, `404`/`405`, `422`, invalid host) or
   inspect CDP `1.3` trace logs and export/load the MV3 extension bundle,
   change **Upload endpoint path** (for example `/api/nonexistent` for `404`),
   toggle invalid credentials for `401`, or run the automated suite:
   ```bash
   npx tsx --test tests/extension.test.ts
   ```
   *(The test suite exercises mock CDP 1.3 attach/print/detach traces and all
   HTTP/transport failure mappings end-to-end.)*

---

## Keyboard Shortcuts & Quick Reference

| Context | Key / Control | Action |
| :--- | :--- | :--- |
| **Create account** (`/register`) | `Escape` | Close registration and return to **Sign in** |
| **Forms** (Login, Folder, Options, Popup) | `Enter` | Submit the active form |
| **Delete confirmation dialog** | `Tab` / `Enter` | Focus starts safely on **Keep items** (never Delete) |
| **All interactive controls** | `Tab` / `Shift+Tab` | Move focus with high-contrast `--rm-focus-ring` outline |
| **Mobile Documents / Nav** | **Folders** / Menu button | Open slide-out drawer on `< 600px` screens |

---

## Common Errors & How to Fix Them

| Message / HTTP Code | Likely Cause | Next Step |
| :--- | :--- | :--- |
| `HTTP 401` — Authentication failed | Missing/expired token, wrong Basic credentials, or no active session cookie | Re-enter your token or Basic `username:password`, or sign in to rmfakecloud first when using **Cookie** mode. |
| `HTTP 403` — Access denied | Cross-origin request blocked or insufficient permissions | Add your extension ID to `ALLOWED_EXTENSION_IDS` on the server, or verify account access. |
| `HTTP 404 / 405` — Endpoint not found | **Upload endpoint path** does not match your server fork | Update **Upload endpoint path** in **Options** (e.g. `/api/v1/upload` or `/ui/api/documents/upload`). |
| `HTTP 413` — Payload too large | Reverse proxy or server body limit exceeded | Increase `client_max_body_size` (Nginx) or print a smaller page range. |
| `HTTP 400 / 422` — Validation error | Invalid folder path, filename, or non-PDF payload | Avoid `..`, `\\`, or targeting `Trash`; ensure the uploaded bytes start with `%PDF-`. |
| `HTTP 429` — Too many requests | Rate limit reached on login, registration, or Basic auth | Wait for the `Retry-After` interval before retrying. |
| Timeout (`10s` / `45s`) | Server unreachable, sleeping container, or firewall block | Verify **Base URL**, network/VPN connectivity, and server health (`/health`). |
| Restricted tab (`chrome://` or Web Store) | Chrome blocks `chrome.debugger` on internal browser pages | Focus a normal `http://` or `https://` tab before clicking **Push PDF**. |
| Tablet `Read-only file system` over SSH | Root filesystem on OS `3.x+` / Paper Pro is mounted `ro` | Run `mount -o remount,rw /` before editing `/etc/hosts` or certificates, then remount `ro`. |
| Tablet pairing fails with TLS / `x509` error | Self-signed or private CA certificate not trusted by tablet | Copy your root CA `.crt` to `/usr/local/share/ca-certificates/`, run `update-ca-certificates`, and restart `xochitl`. |
| Tablet pairing code rejected (`400`) | Code expired (`10 min` TTL) or already consumed | Click **Generate Code** on **Connect** and enter the new 8-character code within `10` minutes. |
