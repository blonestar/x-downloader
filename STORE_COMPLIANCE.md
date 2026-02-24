# Store Compliance Notes (v0.2)

Last updated: February 23, 2026

## Single-purpose statement

This extension has one primary purpose: help users download video streams from X posts where streams are directly accessible.

## Intended use statement

The extension is intended only for lawful downloading of content users own or are explicitly authorized to download.

## Permission justification

- `downloads`: required to trigger user-initiated downloads.
- `webRequest`: required to observe video stream URL requests (`video.twimg.com`) used to resolve quality variants.
- Host permissions:
  - `https://x.com/*`, `https://twitter.com/*`: inject UI button and read post context.
  - `https://video.twimg.com/*`, `https://cdn.syndication.twimg.com/*`: resolve and fetch stream metadata and media segments.

## User transparency

- In-product About popup includes:
  - allowed-use warning,
  - privacy summary.
- `PRIVACY.md` describes data handling.

## Policy risk controls

- User-initiated only: downloads start from an explicit click in-page.
- No bypass behavior: no DRM circumvention, no paywall bypass, and no private account bypass logic.
- No bulk scraping automation: the extension does not auto-crawl profiles or auto-download timelines.
- No hidden data flow: no external analytics endpoint, no credential capture, no remote code execution.

## Recommended listing disclaimer

Use clear listing text such as:
"Download publicly accessible X video streams for which you have ownership or explicit permission. You are responsible for legal compliance and platform terms."

## Release checklist

1. Provide complete Chrome Web Store privacy answers consistent with `PRIVACY.md`.
2. Use screenshots that match real product behavior.
3. Ensure listing description clearly explains user-initiated download behavior.
4. Add publisher support email before submitting.
