# Local Video Downloader

A cross-platform (macOS, Linux, Windows) Chromium extension (Brave, Chrome, Edge) and on-demand Native Messaging host without external servers, ads, or license checks.

## How It Works
1. The extension (`extension/`) captures media requests (`.m3u8`, `.mpd`, direct video/audio) and request headers (`Referer`, `Cookie`, `User-Agent`, `Origin`), deduplicates child HLS playlists against their master playlist, and pairs separate HLS video/audio tracks (`#EXT-X-MEDIA:TYPE=AUDIO`).
2. While idle, **no background process runs on your machine**.
3. When you click **Download**, the browser spawns `~/LocalVideoDownloader/host.py` (or `run_host.cmd` on Windows) via Native Messaging, downloads or muxes the stream into `~/Downloads` using system `ffmpeg`, and exits immediately once finished.

## Prerequisites
- **Python 3** (`python3` on macOS/Linux, `python` on Windows)
- **FFmpeg** on `PATH` (for HLS/DASH streams):
  - macOS: `brew install ffmpeg`
  - Linux (Debian/Ubuntu): `sudo apt install ffmpeg`
  - Windows: `winget install Gyan.FFmpeg`

## Installation

### macOS & Linux
```bash
chmod +x install.sh uninstall.sh
./install.sh
```
This installs `host.py` into `~/LocalVideoDownloader/` and registers `com.local.video_downloader.json` in `NativeMessagingHosts` for Brave, Chrome, Chromium, and Edge (matching deterministic Extension ID `omghaipliobiddaombikclohndmjblcb`).

### Windows
Double-click `install.bat` or run in PowerShell:
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
This installs `host.py` + `run_host.cmd` into `%USERPROFILE%\LocalVideoDownloader\`, writes `com.local.video_downloader.json`, and registers it in `HKCU\Software\...\NativeMessagingHosts\com.local.video_downloader` for Chrome, Brave, and Edge.

### Load the Extension
1. Open `brave://extensions`, `chrome://extensions`, or `edge://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory.

## Uninstall
- macOS / Linux: `./uninstall.sh`
- Windows: run `uninstall.bat` or `powershell -ExecutionPolicy Bypass -File .\uninstall.ps1`
