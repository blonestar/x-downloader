# Changelog

All notable changes to this project are documented in this file.

## [0.2.0] - 2026-02-23

### Added
- Resolution dropdown when multiple variants are available.
- Safer stream selection flow that prefers audio-valid MP4 variants.

### Changed
- Improved candidate extraction from X/twimg payloads and normalized `video.twimg.com` URLs.
- Updated syndication fetch strategy for more reliable variant discovery.
- Filtered split HLS variants that require external audio/video muxing in browser-only mode.

### Fixed
- Prevented downloads of init-only MP4 fragments that produced black/unplayable files.
- Reduced cases where saved files had no audio despite audio being available in the post.

## [0.1.0] - 2026-02-22

### Added
- Initial public release.
- In-player download button for X video posts.
- Basic variant detection and download triggering.
- Privacy and store compliance documentation.
