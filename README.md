# X Video Downloader (Minimal)

Minimal browser extension that adds a download button on X.com videos and animated GIF posts, then downloads the best available stream.

Current version: `v0.2.0`

## What It Does

- When a video player appears on the page, a download icon is added automatically.
- Click the icon:
  - if multiple resolutions are available, it opens a dropdown selection,
  - if only one is available, it starts download immediately.
- Download strategy:
  - first tries direct MP4 streams,
  - if the video is segmented (HLS/fMP4), it uses a fallback by assembling video segments only when audio is already embedded in the selected stream,
  - animated GIF posts on X are downloaded in their native MP4 form.
- Downloads are triggered via `chrome.downloads`.

## Install (Chrome/Chromium/Brave)

1. Open `chrome://extensions`.
2. Enable `Developer mode`.
3. Click `Load unpacked`.
4. Select this project folder (`x-downloader`).

## Usage

1. Open `https://x.com`.
2. Find a post with video.
3. Click the download icon in the top-right corner of the player. For posts with multiple videos, use the icon on each video you want to save.

If it fails on first click, play the video for 1-2 seconds and try again.

## Responsible Use (Important)

- Use only for content you own or have explicit permission to download.
- You are responsible for complying with copyright law, local regulations, and X platform terms.
- Do not use this tool for private/protected content, DRM-protected media, or unauthorized redistribution.
- This extension is not affiliated with or endorsed by X Corp.
- This repository does not provide legal advice.

## About & Privacy

- Extension popup includes a short usage policy and privacy summary.
- See `PRIVACY.md` for the full privacy statement.
- See `STORE_COMPLIANCE.md` for publish-time permission justifications and checklist.
- See `CHANGELOG.md` for release notes.
