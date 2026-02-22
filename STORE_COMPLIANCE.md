# Store Compliance Notes (v0.1)

Last updated: February 22, 2026

## Single-purpose statement

This extension has one primary purpose: help users download video streams from X posts where streams are directly accessible.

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

## Release checklist

1. Provide complete Chrome Web Store privacy answers consistent with `PRIVACY.md`.
2. Use screenshots that match real product behavior.
3. Ensure listing description clearly explains user-initiated download behavior.
4. Add publisher support email before submitting.
