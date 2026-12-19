# ⚡ LSDM — Light Speed Download Manager

A fast, open-source download manager for Windows built with **Electron**, **Node.js**, and **aria2** — with a native **HLS/M3U8 video engine**, **BitTorrent** support, **Google Drive** handling, and a **Chrome/Edge extension** that sniffs media streams and captures browser downloads.

![License: MIT](https://img.shields.io/badge/License-MIT-green)
![Platform: Windows 10/11](https://img.shields.io/badge/Platform-Windows_10%2F11-0078d6)
![Electron](https://img.shields.io/badge/Electron-43-black)
![Engine: aria2](https://img.shields.io/badge/Engine-aria2-purple)
![Version](https://img.shields.io/badge/version-1.2.0-cyan)
[![CI — test + build](https://github.com/terrox1/Light-Speed--Download-Manager/actions/workflows/ci.yml/badge.svg)](https://github.com/terrox1/Light-Speed--Download-Manager/actions)

---

## Table of Contents

- [Overview](#overview)
- [Features](#features)
- [Screenshots & Tutorials](#screenshots--tutorials)
- [Installation](#installation)
- [Browser Extension](#browser-extension)
- [Usage Guide](#usage-guide)
- [Configuration](#configuration)
- [Tech Stack](#tech-stack)
- [Architecture](#architecture)
- [Security Model](#security-model)
- [Building from Source](#building-from-source)
- [Testing](#testing)
- [Running Headless (Docker)](#running-headless-docker)
- [Known Limitations](#known-limitations)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

---

## Overview

Browsers download through a single connection, lose progress when a tab closes, and can't save segmented HLS streams as a single playable file. Commercial download managers are closed-source and paid.

**LSDM** brings the missing pieces together in one desktop app:

- **aria2 RPC engine** — multi-connection HTTP/HTTPS downloads, resume, BitTorrent and magnet links.
- **HLS engine** — parallel segment fetching with AES-128 decryption, adaptive header fallback for hotlink-protected CDNs, and strict per-segment retries.
- **Google Drive resolver** — handles the virus-scan interstitial and forwards session cookies so large files download reliably.
- **Browser extension** — detects direct media and HLS playlists on any page, names downloads from the real page title, and routes browser downloads into LSDM.
- **Modern desktop UI** — six themes, live WebSocket progress, speed sparkline, global speed cap, search/sort, compact density, batch URL add, and non-blocking toast notifications.

---

## Features

### Download Engines

| Feature | Details |
|---|---|
| **Multi-connection downloads** | Up to 16 parallel connections per file via aria2 RPC, with resume and per-host connection limits. |
| **HLS / M3U8 video downloads** | 32–64 parallel segment workers, master-playlist resolution, AES-128-CBC decryption, fMP4 (`EXT-X-MAP`) and MPEG-TS output, Referer/Origin fallback for CDNs that return 403 on cross-origin headers. |
| **BitTorrent & magnets** | DHT + public trackers through aria2 — no separate torrent client. |
| **Google Drive** | Resolves share links and confirmation forms; forwards session cookies; detects HTML error pages instead of saving them as files. |
| **Torrent files** | Add `.torrent` files directly from the add modal. |
| **Smart retries** | Per-segment timeouts, 429/503 `Retry-After` backoff, and failure surfacing instead of silently corrupt files. |

### Desktop UI

- **Six themes** — Neon Abyss, Midnight Indigo, Emerald Terminal, Sunset Drive, Cyberpunk 2077, and Daylight Paper (light), persisted and applied before first paint.
- **Live dashboard** — progress, speed, ETA, connections, and segment bars streamed over WebSocket.
- **Speed sparkline** — 60-sample global throughput history.
- **Global speed limit** — cap aria2 throughput (1 / 5 / 10 / 50 MB/s or unlimited), persisted across restarts.
- **Search, sort, compact mode** — filter by name/URL/state, sort by name/progress/speed/size/status, and switch to dense rows.
- **Batch add** — paste one URL per line and add them sequentially with a started/already-active/failed summary.
- **Task actions** — pause/resume/retry, cancel with partial cleanup, copy source link, open downloads folder.
- **Completion notifications** — toast, desktop notification, and a short chime when a download finishes.
- **Clipboard watcher & tray** — copy a link and get a download prompt; minimize to tray.

### Browser Extension (Chrome / Edge, Manifest V3)

- Detects direct media (MP4/WebM/MKV/MOV) and HLS playlists as you browse.
- Resolves master playlists into selectable qualities with bitrate/resolution labels.
- Uses the **real page title** for download filenames instead of generic CDN names (`index`, `master_854x480`, `_TPL_av1`).
- Collapses duplicate HLS variants under one master entry.
- Auto-captures regular Chrome downloads into LSDM (toggleable).
- Popup sender with remembered split/per-server settings, connection status, and quick links to the main UI and monitor page.
- Forwards page cookies and Referer to the server for authenticated streams.

---

## Screenshots & Tutorials

### Main Window

![LSDM main window](SS/Screenshot%202026-09-03%20160200.png)

### Walkthrough Videos

- [🎬 **Download tutorial** — paste a link, watch multi-connection speed, download completes](SS/Download_Tutorial.mp4)
- [🧩 **Chrome extension tutorial** — capture a stream from a page and send it to LSDM](SS/Extension_Tutorial.mp4)

> Right-click → **Save link as…** to download the videos (GitHub doesn't inline-play MP4s in previews).

---

## Installation

### Option 1 — Download a Release (Recommended)

Grab the latest installer from the [**Releases**](https://github.com/terrox1/Light-Speed--Download-Manager/releases) page.

**Windows 10/11 (x64)**

1. Download `LSDM.Setup.<version>.exe`.
2. Run the installer (custom install directory supported; desktop and Start Menu shortcuts are created).
3. Launch **LSDM**. aria2 is bundled with the installer.

**macOS (Apple Silicon)** — download `LSDM-<version>-arm64.dmg`, open it, and drag **LSDM** into Applications. First launch: right-click → **Open** (builds are unsigned).

**Linux (x64)** — download `LSDM-<version>.AppImage`, run `chmod +x LSDM-*.AppImage`, then `./LSDM-*.AppImage`. Install `aria2` from your package manager.

> **Note:** Builds are currently unsigned. Windows SmartScreen may show a warning on first launch — choose **More info → Run anyway**.

### Option 2 — Run from Source

**Prerequisites:** [Node.js](https://nodejs.org/) 18+ and Windows 10/11.

```bash
git clone https://github.com/terrox1/Light-Speed--Download-Manager.git
cd Light-Speed--Download-Manager

npm install

# Install aria2 into tools/aria2 (Windows)
powershell -ExecutionPolicy Bypass -File tools\install-aria2.ps1

npm start
```

On macOS/Linux you can install aria2 from your package manager instead:

```bash
# macOS
brew install aria2
# Ubuntu / Debian
sudo apt-get install aria2
```

The app opens its dashboard at `http://127.0.0.1:3000` inside the Electron window.

---

## Browser Extension

1. Open `chrome://extensions` (or `edge://extensions`) in Chrome, Brave, or Edge.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder from this repository.
4. Open a page with video — a floating **Detected Media** widget appears with available qualities.
5. Click **Download** on a quality, or use the extension popup to paste a URL/magnet and send it to LSDM.

**Popup features**

- **Auto-capture browser downloads** — Chrome downloads are handed off to LSDM instead of the browser's single-connection downloader.
- **Split / per-server connections** — remembered between sessions.
- **Open UI / Monitor** — jump to the main dashboard or the aria2 task monitor.

> Reload the extension from `chrome://extensions` after pulling updates to pick up changes.

---

## Usage Guide

### Add a Download

- Click **Add URL / Torrent**, paste one or more URLs (one per line), or pick a `.torrent` file.
- Copy a link — LSDM's clipboard watcher opens the add-prompt window automatically.
- The extension can send links directly via **Send to LSDM**.

### Manage Downloads

- **Pause / Resume / Retry** from each row or use **Pause All / Resume All** in the toolbar.
- **Cancel** removes the task and its partial file; **Remove from list** on finished/error tasks keeps the file on disk.
- **Clear Finished** removes completed/failed entries from the list without deleting files.
- **Copy link** (🔗) copies the original URL/magnet.
- **Open folder** (📂) opens the download directory.

### HLS Streams

- Paste an `.m3u8` URL (or capture one with the extension). LSDM detects playlists automatically and routes them through the HLS engine instead of aria2.
- Segment workers default to **32** and can be raised to **64** from the add-prompt window for CDNs that throttle per connection.
- Output is saved as `.ts` for MPEG-TS streams, or `.mp4` when the playlist uses fMP4 (`EXT-X-MAP`).
- If a CDN rejects cross-origin Referer/Origin headers, LSDM automatically retries with playlist-derived or bare headers.

### Monitor Page

Open `/ariang` (or **Monitor** in the extension popup) for a compact aria2 task monitor with per-task split settings.

---

## Configuration

Configuration is stored in `config.json` next to the server/app and is managed from **Settings** in the sidebar.

| Setting | Description | Default |
|---|---|---|
| `downloadDir` | Where files and torrents are saved | User's Downloads/LSDM folder |
| `defaultSplit` | Default connections per file (1–16) | `16` |
| `diskCache` | aria2 disk cache size | `128M` |
| `speedLimit` | Global aria2 download cap in bytes/sec (`0` = unlimited) | `0` |
| `perHostMaxConnections` | Max connections per host | `16` |

Renderer preferences (theme, compact rows, completion notifications) are stored in `localStorage`.

### Environment Variables

| Variable | Purpose |
|---|---|
| `PORT` | Override the local server port (default `3000`) |
| `ARIA2_SECRET` | Override the aria2 RPC secret (standalone mode generates one automatically) |

---

## Tech Stack

| Area | Technology |
|---|---|
| Desktop shell | Electron 43 (main process, context-isolated preload, tray, clipboard watcher) |
| Backend | Node.js + Express (local server on `127.0.0.1:3000`) |
| Real-time UI | WebSocket (`ws`) — live progress, speed, ETA |
| Download engine | aria2 RPC daemon, provisioned via PowerShell or system package |
| HLS engine | Native Node.js engine — manifest parsing, AES-128-CBC, parallel segment workers |
| Browser integration | Chrome/Edge Manifest V3 extension |
| Installer | electron-builder → NSIS (x64), DMG, AppImage |

---

## Architecture

```text
main.js          Electron main process — window, tray, clipboard watcher, aria2 lifecycle, IPC
preload.js       Context-isolated IPC bridge (renderer ⇄ main)
server.js        Express + WebSocket server — aria2 RPC, HLS engine, Google Drive resolver, tasks
lib/
  security.js    URL/SSRF validation, redirect-safe fetch, origin cache, body limits, redaction
  files.js       Collision-safe unique file creation
public/
  index.html     Main dashboard markup
  app.js         Renderer — WebSocket state, row diffing, themes, controls, notifications
  styles.css     Theme variables and component styles
  theme.js       Pre-paint theme bootstrap (no flash on startup)
  prompt.html    Add-download prompt window
  ariang.*       aria2 task monitor
extension/
  background.js  Service worker — webRequest sniffer, HLS resolution, download capture
  content.js     Floating media widget with real page-title naming
  popup.*        Link sender popup UI
tools/           install-aria2.ps1, run-aria2.ps1 (binary is downloaded, not committed)
scripts/         make-icon.js — generates build icons
tests/           Node test runner suite (security, files, smoke)
```

**Data flow**

```text
Clipboard / UI / Extension
        │
        ▼
  Express API  ──►  Engine selection
        │              ├─ aria2 RPC (HTTP, torrents, magnets)
        │              ├─ HLS engine (m3u8, AES-128, segments)
        │              └─ Google Drive resolver
        ▼
  WebSocket broadcast  ──►  Renderer live rows + sparkline
```

---

## Security Model

- **Loopback-only server** — Express binds to `127.0.0.1`; API origin checks allow only the local app and the unpacked extension.
- **SSRF protection** — every remote URL is validated against private/loopback/link-local address ranges (IPv4, IPv6, IPv4-mapped, 6to4, Teredo, NAT64). Redirects are re-validated at each hop, with an origin validation cache (30 s TTL) for high-volume HLS segments.
- **Path confinement** — opening folders from the renderer is restricted to directories; files (including executables) are refused.
- **CSP** — renderer pages ship strict Content-Security-Policy meta tags with no remote scripts.
- **Secret redaction** — aria2 options containing cookies/auth headers are redacted before being exposed through the API.
- **No telemetry** — LSDM makes no network requests except the downloads you start and optional aria2 provisioning.

---

## Building from Source

```bash
# Windows NSIS installer → release/
npm run dist

# macOS DMG/ZIP
npm run dist:mac

# Linux AppImage
npm run dist:linux
```

The build script regenerates `build/icon.ico` and `build/icon256x256.png` via `scripts/make-icon.js` before invoking electron-builder.

On Windows, run `tools/install-aria2.ps1` first so `aria2c.exe` is bundled into the installer. Tagged releases (`v*`) trigger the CI workflow to build all three platforms and publish them to GitHub Releases automatically.

---

## Testing

```bash
npm test
```

Uses Node's built-in test runner (`node --test "tests/*.test.js"`):

- `tests/security.test.js` — SSRF validation, URL checks, origin/redaction rules, request validation.
- `tests/files.test.js` — collision-safe output naming.
- `tests/lsdm.test.js` — source-level smoke checks.

The suite does not run live aria2/network download scenarios; those require a separate integration environment.

---

## Running Headless (Docker)

The Express + WebSocket server and aria2 RPC engine are portable and run unchanged on Linux:

```bash
docker build -t lsdm-server .
docker run --rm -p 3000:3000 lsdm-server
# open http://localhost:3000
```

The Windows-only pieces are the Electron shell, NSIS installer, and PowerShell aria2 provisioning script.

---

## Known Limitations

- **Windows-first packaging** — the primary installer is Windows x64 (NSIS). macOS and Linux builds are produced by CI and require `aria2c` on `PATH` or in `tools/aria2/`.
- **aria2 binary is not committed** — it is downloaded on setup/CI and git-ignored to keep the repository lean.
- **No code signing** — Windows SmartScreen / macOS Gatekeeper may warn on first launch until builds are signed.
- **HLS output format** — MPEG-TS streams are saved as `.ts`; no built-in remux to `.mp4` without `EXT-X-MAP`.
- **CDN rate limits** — aggregate HLS throughput is bounded by the source CDN's per-IP limits, not by local connection count.

---

## Roadmap

- [ ] Download scheduler / time-based queue
- [ ] Optional FFmpeg remux (`.ts` → `.mp4`)
- [ ] Per-task category folders
- [ ] Multi-select and bulk actions
- [ ] Portable ZIP build
- [ ] Code signing for Windows/macOS releases

---

## Contributing

1. Fork the repository and create a feature branch.
2. Keep changes consistent with existing style and conventions.
3. Run `npm test` and syntax-check modified files before opening a PR.
4. Describe the change and any testing performed.

Bug reports and feature requests are welcome on [GitHub Issues](https://github.com/terrox1/Light-Speed--Download-Manager/issues).

---

## License

MIT — see [LICENSE](LICENSE).

---

Built with Electron, Express, WebSocket, and aria2. Lots of aria2. ⚡

**⚡ LSDM — Light Speed Download Manager** · by [Terrox1](https://github.com/terrox1) · [Rk1276026@gmail.com](mailto:Rk1276026@gmail.com)
