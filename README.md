# Drive on Click

Cross-platform (**Windows, macOS, Linux, Android, and iOS/iPadOS**) bidirectional and on-demand Google Drive sync plugin for Obsidian. Built purely with Obsidian's official API and Web Standards (zero Node.js, Electron, or third-party backend dependencies).

## Features

- **Cross-platform OAuth 2.0 (PKCE) sign-in**: Uses the `obsidian://drive-on-click` protocol callback with a transparent, self-hostable static redirect page (`docs/oauth-callback.html`) so desktop, Android, and iPad share the same sign-in flow. Also supports exporting and importing credentials between your own devices.
- **Event-driven & incremental sync (Google Drive Changes API)**: Automatically pushes only modified local files seconds after you pause editing (zero idle requests), syncs once on startup, pulls cloud updates when resuming Obsidian from the background, and supports optional periodic polling.
- **Native status bar menu & sync activity log**: Click the bottom-right status bar icon on desktop to view live sync state, total vault storage usage (notes, PDFs, media), open the persistent **Sync activity** log, toggle auto-sync, or jump straight to plugin settings.
- **Mobile lightweight mode (smart on-demand attachments)**: Automatically syncs Markdown/Canvas/Base notes and `.db` study databases (such as LearnKit vaults) bidirectionally while keeping large PDFs and media in the cloud. Embedded images (PNG, JPG, WebP, SVG) auto-download and render in place when you open a note, and tapping any undownloaded PDF link downloads it on demand and jumps straight to `#page=N`.
- **Concurrent transfer engine & mobile memory safety**: Uses parallel worker pools for folder scanning, full sync, incremental pull, and image loading (auto **6x on mobile/iPad**, **8x on desktop**, configurable up to **16x** in settings), with batched localStorage checkpoints and a memory-safe concurrency cap for large files (`>4 MB`).
- **Optional plugins & settings sync**: Enable **Sync plugins and settings** in settings to sync Obsidian preferences, themes, CSS snippets, community plugins, and plugin ON/OFF states across devices (prioritized ahead of regular notes, with cloud `community-plugins.json` reconciliation and live auto-enable, auto-disable, and reload after sync) while automatically excluding workspace layouts, caches, and Drive on Click itself.
- **Data-safety first**:
  - Never auto-deletes local or cloud files.
  - Backs up previous local Markdown notes to `_history/` before applying a newer cloud revision (excluded from upload).
  - Preserves both versions (`[Drive Conflict <hash>]`) whenever both sides were modified concurrently, with an interactive conflict center featuring inline diffs (including `.obsidian/` config files), one-click **Keep local (upload to Drive)** or **Use cloud (overwrite local)** resolution, and optional conflict-copy cleanup accessible directly from the status bar menu, Sync activity log, Settings, Drive panel, and Command Palette.

---

## Setup Guide

### 1. Create Your Own Google Cloud OAuth Client (Free, One-Time)

1. Open [Google Cloud Console -> APIs & Services -> Credentials](https://console.cloud.google.com/apis/credentials) and enable the **Google Drive API**.
2. In **Google Auth Platform -> Branding**, fill in an app name, support email, homepage, and privacy policy URL, then switch **Audience -> Publishing status** to **In production** (personal use does not require Google verification, and avoids the 7-day Testing token expiration).
3. Under **Clients**, create a **Web application** OAuth 2.0 Client ID and add your redirect URI under **Authorised redirect URIs**:
   ```
   https://flaminghh.github.io/obsidian-gdrive-sync/oauth-callback.html
   ```
   *(You may also fork this repository and host `docs/oauth-callback.html` on your own GitHub Pages or static site, then set that URL in plugin settings.)*

### 2. Connect & Sync in Obsidian

1. Open **Settings -> Drive on Click** (or open the right sidebar Drive view).
2. Enter your **Client ID** and **Client secret**, verify the redirect URL, and click **Sign in with Google**.
3. Browse to a folder in your Google Drive and click **Set as sync folder**.
4. Click **Folder/mode** to select your local mapped folder (e.g., entire vault or a subfolder) and choose **All files** (desktop) or **Lightweight: notes only** (mobile/iPad).
5. Click **Full sync** once to match existing files by MD5 without redundant uploads and activate Changes API incremental sync.

---

## Network & Privacy Disclosure

- **External services contacted**:
  - `https://accounts.google.com` and `https://oauth2.googleapis.com`: OAuth 2.0 authorization and token refresh.
  - `https://www.googleapis.com`: Direct Google Drive API v3 calls (`files`, `upload`, `changes`, `about`) for listing, downloading, uploading, and synchronizing files in your chosen folder.
  - User-configured static OAuth callback page (default `https://flaminghh.github.io/obsidian-gdrive-sync/oauth-callback.html`, full source in `docs/oauth-callback.html`): Runs 100% client-side in your browser solely to redirect the OAuth `code` and `state` back to `obsidian://drive-on-click`. It does not log, store, or transmit any tokens or user data.
- **No telemetry or third-party servers**: All note and attachment data flows directly between your device and Google Drive. Your OAuth credentials are stored strictly locally on your device.
- **Privacy policy**: See [docs/privacy.html](docs/privacy.html).
