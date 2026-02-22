"use strict";

const MP4_RE = /\.mp4(?:\?|$)/i;
const M3U8_RE = /\.m3u8(?:\?|$)/i;
const MEDIA_ID_RE =
  /https:\/\/video\.twimg\.com\/(?:ext_tw_video|amplify_video)\/(\d+)\//i;
const RESOLUTION_RE = /\/(\d+)x(\d+)\//;
const SYNDICATION_URL = "https://cdn.syndication.twimg.com/tweet-result";

const CAPTURE_LIMIT_PER_MEDIA = 30;
const PLAYLIST_LIMIT_PER_MEDIA = 30;
const FETCH_TIMEOUT_MS = 9000;
const HLS_PART_TIMEOUT_MS = 12000;
const PROBE_RANGE_END = 65535;
const MIN_PROGRESSIVE_BYTES = 24 * 1024;
const MAX_HLS_ASSEMBLY_BYTES = 20 * 1024 * 1024;
const HLS_SEGMENT_LIMIT = 600;
const MAX_OBSERVED_MEDIA_ENTRIES = 140;
const OBSERVED_MEDIA_ENTRY_TTL_MS = 30 * 60 * 1000;
const VARIANT_CACHE_TTL_MS = 12000;
const MAX_VARIANT_CACHE_ENTRIES = 120;

const BAD_MP4_PATH_RE = /\/pl\/|\.m4s(?:\?|$)|container=fmp4/i;
const INIT_SEGMENT_PATH_RE = /\/(?:aud|vid)\/[^/]+\/0\/0\//i;
const AUDIO_TRACK_RE = /\/aud\//i;
const CONTENT_RANGE_TOTAL_RE = /\/(\d+)\s*$/;

// mediaId -> { mp4ByUrl: Map<string, Candidate>, playlists: Map<string, number> }
const observedMedia = new Map();
// key(tweetId|mediaId) -> { ts: number, variants: Array }
const variantCache = new Map();

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    rememberObservedUrl(details.url);
  },
  { urls: ["https://video.twimg.com/*"] }
);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.action !== "string") {
    return false;
  }

  (async () => {
    try {
      if (message.action === "xvd_get_variants") {
        const tweetId = sanitizeNumericId(message.tweetId);
        const mediaId = sanitizeNumericId(message.mediaId);
        const playlistHints = sanitizePlaylistHints(message.playlistHints);
        rememberPlaylistHints(playlistHints, mediaId || tweetId);
        if (playlistHints.length) {
          invalidateVariantCache(tweetId, mediaId);
        }
        const variants = await collectDownloadVariantsCached(tweetId, mediaId);
        sendResponse({ ok: true, variants });
        return;
      }

      if (message.action === "xvd_download_video") {
        const tweetId = sanitizeNumericId(message.tweetId);
        const mediaId = sanitizeNumericId(message.mediaId);
        const playlistHints = sanitizePlaylistHints(message.playlistHints);
        rememberPlaylistHints(playlistHints, mediaId || tweetId);
        const selectedVariant = sanitizeVariant(message.selectedVariant);
        let result = null;

        if (selectedVariant) {
          try {
            const selectedFilename = buildFilename(tweetId || mediaId, selectedVariant);
            result = await downloadOneVariant(selectedVariant, selectedFilename);
          } catch (_error) {
            // Fallback to freshly resolved variants if selected variant is stale.
          }
        }

        if (!result) {
          if (playlistHints.length) {
            invalidateVariantCache(tweetId, mediaId);
          }
          const variants = await collectDownloadVariantsCached(tweetId, mediaId);
          if (!variants.length) {
            throw new Error(
              "Video stream not found. Play the video for a few seconds and try again."
            );
          }

          const filename = buildFilename(tweetId || mediaId, selectedVariant || variants[0]);
          result = await downloadWithVariants(variants, selectedVariant, filename);
        }

        sendResponse({
          ok: true,
          note:
            result.mode === "hls"
              ? "HLS fallback: downloaded the selected video stream."
              : ""
        });
        return;
      }

      sendResponse({ ok: false, error: "Unknown action." });
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })();

  return true;
});

async function collectDownloadVariants(tweetId, mediaId) {
  const mp4Candidates = await resolveMp4Candidates(tweetId, mediaId);
  const directMp4Variants = toDirectMp4Variants(mp4Candidates);

  const playlistUrls = getObservedPlaylistUrls(mediaId, tweetId);
  const hlsVariants = await resolveHlsVariants(playlistUrls);

  // Prefer MP4 when the same resolution exists in both MP4 and HLS.
  const byResolution = new Map();

  for (const variant of directMp4Variants) {
    const key = variant.width && variant.height ? `${variant.width}x${variant.height}` : "";
    if (!byResolution.has(key)) {
      byResolution.set(key, variant);
    } else if (variant.kind === "mp4") {
      byResolution.set(key, variant);
    }
  }

  for (const variant of hlsVariants) {
    const key = variant.width && variant.height ? `${variant.width}x${variant.height}` : "";
    if (!byResolution.has(key)) {
      byResolution.set(key, variant);
    }
  }

  const variants = Array.from(byResolution.values()).sort(variantSortDesc);
  return variants;
}

async function collectDownloadVariantsCached(tweetId, mediaId) {
  const cacheKey = buildVariantCacheKey(tweetId, mediaId);
  const cached = getCachedVariants(cacheKey);
  if (cached) {
    return cached;
  }

  const variants = await collectDownloadVariants(tweetId, mediaId);
  setCachedVariants(cacheKey, variants);
  return variants;
}

async function downloadWithVariants(variants, selectedVariant, filename) {
  if (selectedVariant) {
    return downloadOneVariant(selectedVariant, filename);
  }

  // Without explicit selection, try direct MP4 variants first.
  for (const variant of variants.filter((item) => item.kind === "mp4")) {
    try {
      return await downloadOneVariant(variant, filename);
    } catch (_error) {
      // Try the next one.
    }
  }

  // Fallback to HLS variants.
  for (const variant of variants.filter((item) => item.kind === "hls")) {
    try {
      return await downloadOneVariant(variant, filename);
    } catch (_error) {
      // Try the next one.
    }
  }

  throw new Error(
    "Variants were found, but none are currently downloadable. Play the video and try again."
  );
}

async function downloadOneVariant(variant, filename) {
  if (!variant || typeof variant !== "object") {
    throw new Error("Invalid variant.");
  }

  if (variant.kind === "mp4") {
    const ok = await probeDirectMp4Url(variant.url);
    if (!ok) {
      throw new Error("Selected MP4 variant is not valid.");
    }
    await chrome.downloads.download({
      url: variant.url,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
    return { mode: "mp4" };
  }

  if (variant.kind === "hls") {
    const dataUrl = await buildVideoDataUrlFromHlsPlaylist(variant.playlistUrl);
    await chrome.downloads.download({
      url: dataUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
    return { mode: "hls" };
  }

  throw new Error("Unknown variant type.");
}

async function resolveMp4Candidates(tweetId, mediaId) {
  const all = [];

  if (tweetId) {
    const syndicationCandidates = await getCandidatesFromSyndication(tweetId);
    all.push(...syndicationCandidates);
  }

  if (mediaId) {
    all.push(...getObservedCandidates(mediaId));
  }

  // Fallback: mediaId in URL is sometimes the same as tweetId.
  if (tweetId) {
    all.push(...getObservedCandidates(tweetId));
  }

  return dedupeCandidates(all);
}

async function getCandidatesFromSyndication(tweetId) {
  const url = new URL(SYNDICATION_URL);
  url.searchParams.set("id", tweetId);
  url.searchParams.set("lang", "en");

  try {
    const response = await fetchWithTimeout(
      url.toString(),
      {
        method: "GET",
        cache: "no-store",
        credentials: "omit"
      },
      FETCH_TIMEOUT_MS
    );

    if (!response.ok) {
      return [];
    }

    const data = await response.json();
    if (!data || Object.keys(data).length === 0) {
      return [];
    }

    return collectMp4Candidates(data, "syndication");
  } catch (_error) {
    return [];
  }
}

function collectMp4Candidates(root, source = "observed") {
  const candidates = [];
  const stack = [root];
  const seen = new Set();

  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") {
      continue;
    }
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        stack.push(item);
      }
      continue;
    }

    if (Array.isArray(node.variants)) {
      for (const variant of node.variants) {
        if (!variant || typeof variant.url !== "string") {
          continue;
        }
        if (!MP4_RE.test(variant.url)) {
          continue;
        }
        if (
          variant.content_type &&
          variant.content_type !== "video/mp4" &&
          variant.content_type !== "application/octet-stream"
        ) {
          continue;
        }
        candidates.push(
          buildCandidate(variant.url, variant.bitrate || 0, 0, source)
        );
      }
    }

    if (typeof node.url === "string" && MP4_RE.test(node.url)) {
      candidates.push(buildCandidate(node.url, node.bitrate || 0, 0, source));
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }

  return dedupeCandidates(candidates);
}

function rememberObservedUrl(url) {
  const mediaId = extractMediaIdFromVideoUrl(url);
  if (!mediaId) {
    return;
  }

  const entry = ensureObservedMediaEntry(mediaId);

  if (MP4_RE.test(url)) {
    entry.mp4ByUrl.set(url, buildCandidate(url, 0, Date.now(), "observed"));
    trimMapByLimit(entry.mp4ByUrl, CAPTURE_LIMIT_PER_MEDIA, (item) => item.seenAt);
    return;
  }

  if (M3U8_RE.test(url)) {
    const cleanUrl = stripHash(url);
    entry.playlists.set(cleanUrl, Date.now());
    trimMapByLimit(entry.playlists, PLAYLIST_LIMIT_PER_MEDIA, (seenAt) => seenAt);
  }
}

function rememberPlaylistHints(playlistHints, fallbackMediaId) {
  for (const rawUrl of playlistHints) {
    if (!M3U8_RE.test(rawUrl)) {
      continue;
    }

    const cleanUrl = stripHash(rawUrl);
    const mediaIdFromUrl = extractMediaIdFromVideoUrl(cleanUrl);
    const mediaId = mediaIdFromUrl || fallbackMediaId;
    if (!mediaId) {
      continue;
    }

    const entry = ensureObservedMediaEntry(mediaId);
    entry.playlists.set(cleanUrl, Date.now());
    trimMapByLimit(entry.playlists, PLAYLIST_LIMIT_PER_MEDIA, (seenAt) => seenAt);
  }
}

function ensureObservedMediaEntry(mediaId) {
  const now = Date.now();
  let entry = observedMedia.get(mediaId);
  if (!entry) {
    entry = {
      mp4ByUrl: new Map(),
      playlists: new Map(),
      touchedAt: now
    };
    observedMedia.set(mediaId, entry);
  }
  entry.touchedAt = now;
  pruneObservedMedia();
  return entry;
}

function trimMapByLimit(map, limit, valueRanker) {
  if (map.size <= limit) {
    return;
  }
  const ordered = Array.from(map.entries()).sort(
    (a, b) => valueRanker(a[1]) - valueRanker(b[1])
  );
  for (let i = 0; i < ordered.length - limit; i += 1) {
    map.delete(ordered[i][0]);
  }
}

function getObservedCandidates(mediaId) {
  if (!mediaId) {
    return [];
  }
  const entry = observedMedia.get(mediaId);
  if (!entry) {
    return [];
  }
  entry.touchedAt = Date.now();
  return Array.from(entry.mp4ByUrl.values());
}

function getObservedPlaylistUrls(mediaId, tweetId) {
  const combined = new Map();

  const fromMedia = mediaId ? observedMedia.get(mediaId) : null;
  if (fromMedia) {
    fromMedia.touchedAt = Date.now();
    for (const [url, seenAt] of fromMedia.playlists.entries()) {
      combined.set(url, seenAt);
    }
  }

  const fromTweet = tweetId ? observedMedia.get(tweetId) : null;
  if (fromTweet) {
    fromTweet.touchedAt = Date.now();
    for (const [url, seenAt] of fromTweet.playlists.entries()) {
      const existing = combined.get(url) || 0;
      combined.set(url, Math.max(existing, seenAt));
    }
  }

  return Array.from(combined.entries())
    .sort((a, b) => b[1] - a[1])
    .map((item) => item[0]);
}

function pruneObservedMedia() {
  const now = Date.now();

  for (const [mediaId, entry] of observedMedia.entries()) {
    if (now - (entry.touchedAt || 0) > OBSERVED_MEDIA_ENTRY_TTL_MS) {
      observedMedia.delete(mediaId);
    }
  }

  if (observedMedia.size <= MAX_OBSERVED_MEDIA_ENTRIES) {
    return;
  }

  const ordered = Array.from(observedMedia.entries()).sort(
    (a, b) => (a[1].touchedAt || 0) - (b[1].touchedAt || 0)
  );
  for (let i = 0; i < ordered.length - MAX_OBSERVED_MEDIA_ENTRIES; i += 1) {
    observedMedia.delete(ordered[i][0]);
  }
}

function buildCandidate(url, bitrate = 0, seenAt = 0, source = "observed") {
  const { width, height } = parseResolutionFromText(url);
  const isAudio = AUDIO_TRACK_RE.test(url);
  const isInit = INIT_SEGMENT_PATH_RE.test(url);

  return {
    url,
    bitrate: Number.isFinite(Number(bitrate)) ? Number(bitrate) : 0,
    width,
    height,
    seenAt,
    source,
    isAudio,
    isInit,
    isLikelyDirectVideo: isLikelyDirectVideoMp4(url)
  };
}

function isLikelyDirectVideoMp4(url) {
  if (typeof url !== "string" || !MP4_RE.test(url)) {
    return false;
  }
  if (AUDIO_TRACK_RE.test(url)) {
    return false;
  }
  if (BAD_MP4_PATH_RE.test(url)) {
    return false;
  }
  if (INIT_SEGMENT_PATH_RE.test(url)) {
    return false;
  }
  if (/\/tweet_video\//i.test(url)) {
    return true;
  }
  if (/\/vid\//i.test(url)) {
    return true;
  }
  return /\/(?:ext_tw_video|amplify_video)\//i.test(url);
}

function toDirectMp4Variants(candidates) {
  const byUrl = new Map();
  for (const candidate of candidates) {
    if (!candidate || !candidate.isLikelyDirectVideo) {
      continue;
    }
    const variant = {
      kind: "mp4",
      url: candidate.url,
      width: candidate.width,
      height: candidate.height,
      bitrate: candidate.bitrate || 0,
      label: formatVariantLabel(candidate.width, candidate.height, "MP4"),
      score: rankCandidate(candidate)
    };
    const existing = byUrl.get(variant.url);
    if (!existing || variant.score > existing.score) {
      byUrl.set(variant.url, variant);
    }
  }

  return Array.from(byUrl.values()).sort(variantSortDesc);
}

async function resolveHlsVariants(playlistUrls) {
  const uniqueUrls = Array.from(new Set(playlistUrls)).slice(0, 10);

  // 1) Try to find a master playlist with multiple resolutions.
  for (const playlistUrl of uniqueUrls) {
    try {
      const text = await fetchTextWithTimeout(playlistUrl, FETCH_TIMEOUT_MS);
      if (!text.includes("#EXT-X-STREAM-INF")) {
        continue;
      }
      const variants = parseMasterPlaylist(text, playlistUrl);
      if (variants.length) {
        return dedupeVariantsByPlaylistUrl(variants).sort(variantSortDesc);
      }
    } catch (_error) {
      // Next URL.
    }
  }

  // 2) Fallback: use playlist URLs that already include a resolution.
  const fallback = [];
  for (const playlistUrl of uniqueUrls) {
    const { width, height } = parseResolutionFromText(playlistUrl);
    if (!width || !height) {
      continue;
    }
    fallback.push({
      kind: "hls",
      playlistUrl,
      width,
      height,
      bandwidth: 0,
      label: formatVariantLabel(width, height, "HLS")
    });
  }

  return dedupeVariantsByPlaylistUrl(fallback).sort(variantSortDesc);
}

function parseMasterPlaylist(text, masterUrl) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const audioByGroup = new Map();
  const variants = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=AUDIO")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs["GROUP-ID"] && attrs.URI) {
        audioByGroup.set(
          attrs["GROUP-ID"],
          toAbsoluteUrl(attrs.URI, masterUrl)
        );
      }
      continue;
    }

    if (!line.startsWith("#EXT-X-STREAM-INF:")) {
      continue;
    }

    const attrs = parseHlsAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    let uriLine = "";
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].startsWith("#")) {
        uriLine = lines[j];
        break;
      }
    }
    if (!uriLine) {
      continue;
    }

    const playlistUrl = toAbsoluteUrl(uriLine, masterUrl);
    const parsed = parseResolutionFromText(attrs.RESOLUTION || uriLine);
    const bandwidth = Number.parseInt(
      attrs["AVERAGE-BANDWIDTH"] || attrs.BANDWIDTH || "0",
      10
    );
    const audioGroup = attrs.AUDIO || "";

    variants.push({
      kind: "hls",
      playlistUrl,
      width: parsed.width,
      height: parsed.height,
      bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
      audioPlaylistUrl: audioByGroup.get(audioGroup) || "",
      label: formatVariantLabel(parsed.width, parsed.height, "HLS")
    });
  }

  return variants;
}

function parseHlsAttributes(input) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = regex.exec(input))) {
    attrs[match[1]] = match[3] ?? match[2] ?? "";
  }
  return attrs;
}

async function buildVideoDataUrlFromHlsPlaylist(playlistUrl) {
  let text = await fetchTextWithTimeout(playlistUrl, FETCH_TIMEOUT_MS);
  let resolvedPlaylistUrl = playlistUrl;

  // If a master playlist is provided, pick the best variant first.
  if (text.includes("#EXT-X-STREAM-INF")) {
    const variants = parseMasterPlaylist(text, playlistUrl).sort(variantSortDesc);
    if (!variants.length) {
    throw new Error("HLS master playlist is empty.");
    }
    resolvedPlaylistUrl = variants[0].playlistUrl;
    text = await fetchTextWithTimeout(resolvedPlaylistUrl, FETCH_TIMEOUT_MS);
  }

  const media = parseMediaPlaylist(text, resolvedPlaylistUrl);
  if (!media.initSegmentUrl || !media.segmentUrls.length) {
    throw new Error("HLS media playlist does not contain required segments.");
  }
  if (media.segmentUrls.length > HLS_SEGMENT_LIMIT) {
    throw new Error("Video has too many segments for browser-only fallback.");
  }

  const allPartUrls = [media.initSegmentUrl, ...media.segmentUrls];
  let totalBytes = 0;
  const base64Parts = [];
  let carry = new Uint8Array(0);

  for (const partUrl of allPartUrls) {
    const bytes = await fetchBinaryWithTimeout(partUrl, HLS_PART_TIMEOUT_MS);
    totalBytes += bytes.length;
    if (totalBytes > MAX_HLS_ASSEMBLY_BYTES) {
      throw new Error(
        "Video is too large for browser fallback. Choose a lower resolution."
      );
    }

    const withCarry =
      carry.length > 0 ? concatTwoUint8Arrays(carry, bytes) : bytes;
    const alignedLength = withCarry.length - (withCarry.length % 3);

    if (alignedLength > 0) {
      base64Parts.push(uint8ToBase64(withCarry.subarray(0, alignedLength)));
    }

    carry =
      alignedLength < withCarry.length
        ? withCarry.subarray(alignedLength)
        : new Uint8Array(0);
  }

  if (totalBytes < MIN_PROGRESSIVE_BYTES) {
    throw new Error("Assembled video is too small and appears invalid.");
  }

  if (carry.length > 0) {
    base64Parts.push(uint8ToBase64(carry));
  }

  const base64 = base64Parts.join("");
  return `data:video/mp4;base64,${base64}`;
}

function parseMediaPlaylist(text, playlistUrl) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let initSegmentUrl = "";
  const segmentUrls = [];

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) {
        initSegmentUrl = toAbsoluteUrl(attrs.URI, playlistUrl);
      }
      continue;
    }

    if (!line.startsWith("#")) {
      segmentUrls.push(toAbsoluteUrl(line, playlistUrl));
    }
  }

  return { initSegmentUrl, segmentUrls };
}

async function probeDirectMp4Url(url) {
  if (!isLikelyDirectVideoMp4(url)) {
    return false;
  }

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: { Range: `bytes=0-${PROBE_RANGE_END}` },
        cache: "no-store",
        credentials: "omit"
      },
      FETCH_TIMEOUT_MS
    );
    if (!response.ok) {
      return false;
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (
      contentType &&
      !contentType.includes("video/mp4") &&
      !contentType.includes("application/octet-stream")
    ) {
      return false;
    }

    const total = extractTotalBytes(
      response.headers.get("content-range"),
      response.headers.get("content-length")
    );
    if (total > 0 && total < MIN_PROGRESSIVE_BYTES) {
      return false;
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 12) {
      return false;
    }
    if (looksLikeErrorPayload(bytes)) {
      return false;
    }
    if (!looksLikeMp4(bytes)) {
      return false;
    }

    return true;
  } catch (_error) {
    return false;
  }
}

async function fetchTextWithTimeout(url, timeoutMs) {
  const response = await fetchWithTimeout(
    url,
    {
      method: "GET",
      cache: "no-store",
      credentials: "omit"
    },
    timeoutMs
  );
  if (!response.ok) {
    throw new Error(`Cannot fetch playlist (${response.status}).`);
  }
  return response.text();
}

async function fetchBinaryWithTimeout(url, timeoutMs) {
  const response = await fetchWithTimeout(
    url,
    {
      method: "GET",
      cache: "no-store",
      credentials: "omit"
    },
    timeoutMs
  );
  if (!response.ok) {
    throw new Error(`Cannot fetch segment (${response.status}).`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function dedupeCandidates(candidates) {
  const byUrl = new Map();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.url !== "string") {
      continue;
    }
    const existing = byUrl.get(candidate.url);
    if (!existing || rankCandidate(candidate) > rankCandidate(existing)) {
      byUrl.set(candidate.url, candidate);
    }
  }
  return Array.from(byUrl.values());
}

function rankCandidate(candidate) {
  const sourceWeight = candidate.source === "syndication" ? 1 : 0;
  const area = (candidate.width || 0) * (candidate.height || 0);
  return sourceWeight * 1_000_000_000 + (candidate.bitrate || 0) * 1000 + area;
}

function dedupeVariantsByPlaylistUrl(variants) {
  const byUrl = new Map();
  for (const variant of variants) {
    if (!variant || typeof variant.playlistUrl !== "string") {
      continue;
    }
    const existing = byUrl.get(variant.playlistUrl);
    if (!existing || variantSortDesc(variant, existing) < 0) {
      byUrl.set(variant.playlistUrl, variant);
    }
  }
  return Array.from(byUrl.values());
}

function variantSortDesc(a, b) {
  const areaA = (a.width || 0) * (a.height || 0);
  const areaB = (b.width || 0) * (b.height || 0);
  if (areaB !== areaA) {
    return areaB - areaA;
  }

  const bitrateA = a.bitrate || a.bandwidth || 0;
  const bitrateB = b.bitrate || b.bandwidth || 0;
  return bitrateB - bitrateA;
}

function parseResolutionFromText(text) {
  if (typeof text !== "string") {
    return { width: 0, height: 0 };
  }
  const match = text.match(RESOLUTION_RE);
  return {
    width: match ? Number.parseInt(match[1], 10) : 0,
    height: match ? Number.parseInt(match[2], 10) : 0
  };
}

function formatVariantLabel(width, height, suffix) {
  if (width && height) {
    return `${width}x${height}${suffix ? ` (${suffix})` : ""}`;
  }
  return suffix || "Default";
}

function sanitizeVariant(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (value.kind === "mp4" && typeof value.url === "string") {
    return {
      kind: "mp4",
      url: value.url,
      width: Number.parseInt(value.width || 0, 10) || 0,
      height: Number.parseInt(value.height || 0, 10) || 0,
      label: typeof value.label === "string" ? value.label : ""
    };
  }
  if (value.kind === "hls" && typeof value.playlistUrl === "string") {
    return {
      kind: "hls",
      playlistUrl: value.playlistUrl,
      width: Number.parseInt(value.width || 0, 10) || 0,
      height: Number.parseInt(value.height || 0, 10) || 0,
      label: typeof value.label === "string" ? value.label : ""
    };
  }
  return null;
}

function sanitizePlaylistHints(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 40);
}

function buildVariantCacheKey(tweetId, mediaId) {
  return `${tweetId || ""}|${mediaId || ""}`;
}

function getCachedVariants(cacheKey) {
  if (!cacheKey) {
    return null;
  }
  const entry = variantCache.get(cacheKey);
  if (!entry) {
    return null;
  }
  if (Date.now() - entry.ts > VARIANT_CACHE_TTL_MS) {
    variantCache.delete(cacheKey);
    return null;
  }
  return entry.variants;
}

function setCachedVariants(cacheKey, variants) {
  if (!cacheKey) {
    return;
  }
  variantCache.set(cacheKey, {
    ts: Date.now(),
    variants
  });
  trimVariantCache();
}

function invalidateVariantCache(tweetId, mediaId) {
  const cacheKey = buildVariantCacheKey(tweetId, mediaId);
  variantCache.delete(cacheKey);
}

function trimVariantCache() {
  if (variantCache.size <= MAX_VARIANT_CACHE_ENTRIES) {
    return;
  }
  const ordered = Array.from(variantCache.entries()).sort(
    (a, b) => a[1].ts - b[1].ts
  );
  for (let i = 0; i < ordered.length - MAX_VARIANT_CACHE_ENTRIES; i += 1) {
    variantCache.delete(ordered[i][0]);
  }
}

function extractMediaIdFromVideoUrl(url) {
  const match = String(url || "").match(MEDIA_ID_RE);
  return match ? match[1] : "";
}

function stripHash(url) {
  const hashIndex = url.indexOf("#");
  return hashIndex === -1 ? url : url.slice(0, hashIndex);
}

function toAbsoluteUrl(possiblyRelativeUrl, baseUrl) {
  try {
    return new URL(possiblyRelativeUrl, baseUrl).toString();
  } catch (_error) {
    return possiblyRelativeUrl;
  }
}

function looksLikeErrorPayload(bytes) {
  const sample = bytes.slice(0, 120);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(sample).toLowerCase();
  return (
    text.startsWith("<!doctype") ||
    text.startsWith("<html") ||
    text.includes("accessdenied") ||
    text.includes("forbidden") ||
    text.includes("\"error\"")
  );
}

function looksLikeMp4(bytes) {
  const limit = Math.min(bytes.length - 3, 64);
  for (let i = 0; i < limit; i += 1) {
    if (
      bytes[i] === 0x66 &&
      bytes[i + 1] === 0x74 &&
      bytes[i + 2] === 0x79 &&
      bytes[i + 3] === 0x70
    ) {
      return true;
    }
  }
  return false;
}

function extractTotalBytes(contentRange, contentLength) {
  if (contentRange) {
    const match = contentRange.match(CONTENT_RANGE_TOTAL_RE);
    if (match) {
      const total = Number.parseInt(match[1], 10);
      if (Number.isFinite(total)) {
        return total;
      }
    }
  }

  if (contentLength) {
    const total = Number.parseInt(contentLength, 10);
    if (Number.isFinite(total)) {
      return total;
    }
  }

  return 0;
}

function concatTwoUint8Arrays(first, second) {
  const merged = new Uint8Array(first.length + second.length);
  merged.set(first, 0);
  merged.set(second, first.length);
  return merged;
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function sanitizeNumericId(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  const cleaned = String(value).trim();
  return /^\d+$/.test(cleaned) ? cleaned : "";
}

function buildFilename(id, variant) {
  const safeId = id && /^\d+$/.test(id) ? id : Date.now().toString();
  const resolution =
    variant && variant.width && variant.height
      ? `-${variant.width}x${variant.height}`
      : "";
  return `x-video-${safeId}${resolution}.mp4`;
}
