"use strict";

const MP4_RE = /\.mp4(?:\?|$)/i;
const M3U8_RE = /\.m3u8(?:\?|$)/i;
const NUMERIC_MEDIA_ID_RE =
  /https:\/\/video\.twimg\.com\/(?:ext_tw_video|amplify_video)\/(\d+)\//i;
const TWEET_VIDEO_MEDIA_ID_RE =
  /https:\/\/video\.twimg\.com\/tweet_video\/([a-z0-9_-]+)\.mp4(?:\?|$)/i;
const RESOLUTION_RE = /\/(\d+)x(\d+)\//;
const SYNDICATION_URL = "https://cdn.syndication.twimg.com/tweet-result";

const CAPTURE_LIMIT_PER_MEDIA = 30;
const PLAYLIST_LIMIT_PER_MEDIA = 30;
const FETCH_TIMEOUT_MS = 9000;
const HLS_PART_TIMEOUT_MS = 12000;
const PROBE_RANGE_END = 65535;
const MIN_PROGRESSIVE_BYTES = 24 * 1024;
const MIN_TWEET_GIF_BYTES = 1024;
const MAX_HLS_ASSEMBLY_BYTES = 160 * 1024 * 1024;
const HLS_SEGMENT_LIMIT = 600;
const MAX_OBSERVED_MEDIA_ENTRIES = 140;
const OBSERVED_MEDIA_ENTRY_TTL_MS = 30 * 60 * 1000;
const VARIANT_CACHE_TTL_MS = 12000;
const MAX_VARIANT_CACHE_ENTRIES = 120;
const HLS_SIZE_ESTIMATE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_HLS_SIZE_ESTIMATE_CACHE_ENTRIES = 180;
const HLS_ESTIMATE_SAMPLE_SEGMENTS = 4;
const HLS_ESTIMATE_URL_PROBE_TIMEOUT_MS = 7000;
const MP4_AUDIO_PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_MP4_AUDIO_PROBE_CACHE_ENTRIES = 240;
const MP4_AUDIO_PROBE_RANGE_SIZE = 1024 * 1024;

const BAD_MP4_PATH_RE = /\/pl\/|\.m4s(?:\?|$)|container=fmp4/i;
const INIT_SEGMENT_PATH_RE = /\/(?:aud|vid)\/[^/]+\/0\/0\//i;
const AUDIO_TRACK_RE = /\/aud\//i;
const CONTENT_RANGE_TOTAL_RE = /\/(\d+)\s*$/;
const SPLIT_STREAM_MERGE_REQUIRED_ERROR =
  "This post uses separate video and audio streams on X. Browser-only mode cannot save a single file with sound yet.";
const NO_AUDIO_TRACK_DETECTED_ERROR =
  "No audio track was detected in the currently available direct MP4 streams for this post.";

// mediaId -> { mp4ByUrl: Map<string, Candidate>, playlists: Map<string, number> }
const observedMedia = new Map();
// key(tweetId|mediaId) -> { ts: number, variants: Array }
const variantCache = new Map();
// cacheKey -> { ts: number, bytes: number }
const hlsSizeEstimateCache = new Map();
// mp4Url -> { ts: number, hasAudio: boolean }
const mp4AudioProbeCache = new Map();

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
        const tweetId = sanitizeTweetId(message.tweetId);
        const mediaId = sanitizeMediaId(message.mediaId);
        const forceRefresh = Boolean(message.forceRefresh);
        const mediaHints = sanitizeMediaHints(message.mediaHints);
        const effectiveMediaId = deriveEffectiveMediaId(mediaId, mediaHints);
        const playlistHints = sanitizePlaylistHints(message.playlistHints);
        rememberMediaHints(mediaHints, effectiveMediaId || tweetId);
        rememberPlaylistHints(playlistHints, effectiveMediaId || tweetId);
        if (forceRefresh || playlistHints.length || mediaHints.length) {
          invalidateVariantCache(tweetId, effectiveMediaId);
        }
        const variants = await collectDownloadVariantsCached(tweetId, effectiveMediaId);
        sendResponse({ ok: true, variants });
        return;
      }

      if (message.action === "xvd_download_video") {
        const tweetId = sanitizeTweetId(message.tweetId);
        const mediaId = sanitizeMediaId(message.mediaId);
        const mediaHints = sanitizeMediaHints(message.mediaHints);
        const effectiveMediaId = deriveEffectiveMediaId(mediaId, mediaHints);
        const playlistHints = sanitizePlaylistHints(message.playlistHints);
        rememberMediaHints(mediaHints, effectiveMediaId || tweetId);
        rememberPlaylistHints(playlistHints, effectiveMediaId || tweetId);
        let selectedVariant = sanitizeVariant(message.selectedVariant);
        let retrySelectedVariant = selectedVariant;
        let selectedVariantFailed = false;
        let result = null;

        if (
          selectedVariant &&
          selectedVariant.kind === "hls" &&
          selectedVariant.requiresAudioMux
        ) {
          const freshVariants = await collectDownloadVariantsCached(
            tweetId,
            effectiveMediaId
          );
          const preferredWithAudio = pickAudioIncludedVariant(freshVariants);
          if (preferredWithAudio) {
            selectedVariant = preferredWithAudio;
            retrySelectedVariant = preferredWithAudio;
          }
        }

        const deferSelectedDownload =
          selectedVariant && selectedVariant.kind === "mp4";

        if (selectedVariant && !deferSelectedDownload) {
          try {
            const selectedFilename = buildFilename(
              tweetId || effectiveMediaId,
              selectedVariant
            );
            result = await downloadOneVariant(selectedVariant, selectedFilename);
          } catch (_error) {
            selectedVariantFailed = true;
            retrySelectedVariant = null;
            // Fallback to freshly resolved variants if selected variant is stale.
          }
        }

        if (!result) {
          if (selectedVariantFailed || playlistHints.length || mediaHints.length) {
            invalidateVariantCache(tweetId, effectiveMediaId);
          }
          const variants = await collectDownloadVariantsCached(tweetId, effectiveMediaId);
          if (!variants.length) {
            throw new Error(
              "Video stream not found. Play the video for a few seconds and try again."
            );
          }

          if (!retrySelectedVariant) {
            retrySelectedVariant = pickAudioIncludedVariant(variants);
          }

          const filename = buildFilename(
            tweetId || effectiveMediaId,
            retrySelectedVariant || variants[0]
          );
          result = await downloadWithVariants(variants, retrySelectedVariant, filename);
        }

        sendResponse({
          ok: true,
          note: buildDownloadNote(result)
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
  const hasSplitHlsVariants = hlsVariants.some(
    (variant) => variant && variant.kind === "hls" && variant.requiresAudioMux
  );
  const hasSplitSignalFromCandidates = directMp4Variants.some(
    (variant) => variant && variant.splitHlsDetected
  );
  const hasSplitSignal = hasSplitHlsVariants || hasSplitSignalFromCandidates;
  const effectiveHlsVariants = hlsVariants.filter(
    (variant) => variant && variant.kind === "hls" && !variant.requiresAudioMux
  );

  // Prefer MP4 when the same resolution exists in both MP4 and HLS.
  const byResolution = new Map();

  for (const variant of directMp4Variants) {
    const mp4Variant = hasSplitSignal
      ? { ...variant, splitHlsDetected: true }
      : variant;
    const key = variant.width && variant.height ? `${variant.width}x${variant.height}` : "";
    if (!byResolution.has(key)) {
      byResolution.set(key, mp4Variant);
    }
  }

  for (const variant of effectiveHlsVariants) {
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
    if (selectedVariant.kind === "mp4") {
      const mp4Variants = variants.filter((item) => item && item.kind === "mp4");
      const prioritizedMp4 = await prioritizeMp4VariantsForAudio(mp4Variants);
      const splitHlsDetected = prioritizedMp4.some(
        (item) => item && item.splitHlsDetected
      );
      const safeSplitFallback = pickPreferredAudioSafeVariant(
        prioritizedMp4,
        variants
      );
      const hasUnknownAudioCandidate = prioritizedMp4.some(
        (item) => item.hasAudio === null
      );
      const selectedFromPrioritized = prioritizedMp4.find(
        (item) => item.url === selectedVariant.url
      );
      const hasAudioAlternative = prioritizedMp4.some((item) => item.hasAudio === true);
      const unknownAudioCandidate = prioritizedMp4.find(
        (item) => item.hasAudio === null
      );
      const preferredSelected =
        hasAudioAlternative && selectedFromPrioritized && selectedFromPrioritized.hasAudio === false
          ? prioritizedMp4.find((item) => item.hasAudio === true) || selectedVariant
          : unknownAudioCandidate &&
            selectedFromPrioritized &&
            selectedFromPrioritized.hasAudio === false
          ? unknownAudioCandidate
          : selectedFromPrioritized || prioritizedMp4[0] || selectedVariant;
      if (splitHlsDetected) {
        if (preferredSelected && preferredSelected.hasAudio === true) {
          return downloadOneVariant(preferredSelected, filename);
        }
        if (safeSplitFallback) {
          return downloadOneVariant(safeSplitFallback, filename);
        }
        throw new Error(SPLIT_STREAM_MERGE_REQUIRED_ERROR);
      }
      if (
        preferredSelected &&
        preferredSelected.hasAudio === false &&
        !hasAudioAlternative &&
        !hasUnknownAudioCandidate
      ) {
        throw new Error(NO_AUDIO_TRACK_DETECTED_ERROR);
      }
      return downloadOneVariant(preferredSelected, filename);
    }

    const preferredSelected =
      selectedVariant.kind === "hls" && selectedVariant.requiresAudioMux
        ? pickAudioIncludedVariant(variants)
        : selectedVariant;
    if (!preferredSelected) {
      throw new Error(
        "Only split HLS streams were found (audio/video separate). Play the post for a few seconds and retry to expose MP4 variants with audio."
      );
    }
    return downloadOneVariant(preferredSelected, filename);
  }

  let lastError = null;

  // Without explicit selection, try direct MP4 variants first.
  const prioritizedMp4 = await prioritizeMp4VariantsForAudio(
    variants.filter((item) => item.kind === "mp4")
  );
  const splitHlsDetected = prioritizedMp4.some(
    (item) => item && item.splitHlsDetected
  );
  const safeSplitFallback = pickPreferredAudioSafeVariant(prioritizedMp4, variants);
  const hasMp4WithAudio = prioritizedMp4.some((item) => item.hasAudio === true);
  const hasUnknownAudioCandidate = prioritizedMp4.some(
    (item) => item.hasAudio === null
  );
  if (splitHlsDetected) {
    if (safeSplitFallback) {
      return downloadOneVariant(safeSplitFallback, filename);
    }
    throw new Error(SPLIT_STREAM_MERGE_REQUIRED_ERROR);
  }
  if (prioritizedMp4.length && !hasMp4WithAudio && !hasUnknownAudioCandidate) {
    throw new Error(NO_AUDIO_TRACK_DETECTED_ERROR);
  }
  for (const variant of prioritizedMp4) {
    try {
      return await downloadOneVariant(variant, filename);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      // Try the next one.
    }
  }

  // Fallback to HLS variants.
  for (const variant of variants.filter(
    (item) => item.kind === "hls" && !item.requiresAudioMux
  )) {
    try {
      return await downloadOneVariant(variant, filename);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      // Try the next one.
    }
  }

  const suffix = lastError ? ` Last error: ${lastError.message}` : "";
  throw new Error(
    `Variants were found, but none are currently downloadable.${suffix}`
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
    const audioDetected =
      variant.hasAudio === true
        ? true
        : variant.hasAudio === false
        ? false
        : null;
    console.info("[XVD] Saved MP4", {
      filename,
      url: variant.url,
      label: variant.label || "",
      audioDetected
    });
    return {
      mode: "mp4",
      audioIncluded: variant.hasAudio !== false,
      audioDetected,
      label: variant.label || "",
      sourceUrl: variant.url
    };
  }

  if (variant.kind === "hls") {
    if (variant.requiresAudioMux) {
      throw new Error(
        "This HLS variant requires audio/video muxing and cannot be saved as a single MP4 yet."
      );
    }
    const dataUrl = await buildVideoDataUrlFromHlsPlaylist(variant.playlistUrl);
    await chrome.downloads.download({
      url: dataUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
    console.info("[XVD] Saved HLS fallback", {
      filename,
      playlistUrl: variant.playlistUrl,
      label: variant.label || "",
      requiresAudioMux: Boolean(variant.requiresAudioMux)
    });
    return {
      mode: "hls",
      audioIncluded: !variant.requiresAudioMux,
      audioDetected: variant.requiresAudioMux ? false : null,
      label: variant.label || "",
      sourceUrl: variant.playlistUrl
    };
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
  const requestUrls = buildSyndicationRequestUrls(tweetId);

  for (const requestUrl of requestUrls) {
    try {
      const response = await fetchWithTimeout(
        requestUrl,
        {
          method: "GET",
          cache: "no-store",
          credentials: "omit"
        },
        FETCH_TIMEOUT_MS
      );

      if (!response.ok) {
        continue;
      }

      const data = await response.json();
      if (!data || Object.keys(data).length === 0) {
        continue;
      }

      const candidates = collectMp4Candidates(data, "syndication");
      if (candidates.length) {
        return candidates;
      }
    } catch (_error) {
      // Try the next syndication URL.
    }
  }

  return [];
}

function buildSyndicationRequestUrls(tweetId) {
  const urls = [];
  const base = new URL(SYNDICATION_URL);
  base.searchParams.set("id", tweetId);
  base.searchParams.set("lang", "en");

  // Since early 2026, this endpoint frequently returns {} without token.
  const withToken = new URL(base.toString());
  withToken.searchParams.set("token", buildSyndicationToken(tweetId));
  urls.push(withToken.toString());

  // Keep a legacy fallback for environments that still serve without token.
  urls.push(base.toString());

  return urls;
}

function buildSyndicationToken(tweetId) {
  const nowMinute = Math.floor(Date.now() / 60000);
  return `${tweetId}.${nowMinute}.xvd`;
}

function normalizeVideoTwimgUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return "";
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return "";
  }

  const withHttps = trimmed.replace(
    /^http:\/\/video\.twimg\.com\//i,
    "https://video.twimg.com/"
  );
  if (!/^https:\/\/video\.twimg\.com\//i.test(withHttps)) {
    return "";
  }

  return stripHash(withHttps);
}

function extractVideoTwimgUrlsFromText(text) {
  if (typeof text !== "string" || !text) {
    return [];
  }

  const normalizedText = text.replace(/\\\//g, "/");
  const regex = /https?:\/\/video\.twimg\.com\/[^\s"'\\<>()]+/gi;
  const found = [];
  let match;

  while ((match = regex.exec(normalizedText))) {
    const normalizedUrl = normalizeVideoTwimgUrl(match[0]);
    if (normalizedUrl) {
      found.push(normalizedUrl);
    }
  }

  return Array.from(new Set(found));
}

function collectMp4Candidates(root, source = "observed") {
  const candidates = [];
  const stack = [root];
  const seen = new Set();
  const parsedStringPayloads = new Set();

  while (stack.length) {
    const node = stack.pop();
    if (!node) {
      continue;
    }

    if (typeof node === "string") {
      const text = node.trim();
      if (!text) {
        continue;
      }

      const extractedUrls = extractVideoTwimgUrlsFromText(text);
      for (const normalizedUrl of extractedUrls) {
        if (MP4_RE.test(normalizedUrl)) {
          candidates.push(buildCandidate(normalizedUrl, 0, 0, source));
        }
      }

      const looksLikeJsonPayload =
        (text.startsWith("{") || text.startsWith("[")) &&
        text.length <= 900_000;
      if (looksLikeJsonPayload && !parsedStringPayloads.has(text)) {
        parsedStringPayloads.add(text);
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            stack.push(parsed);
          }
        } catch (_error) {
          // Ignore non-JSON string payloads.
        }
      }
      continue;
    }

    if (typeof node !== "object") {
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

    let hasHlsSiblingInNode = false;
    if (Array.isArray(node.variants)) {
      const normalizedVariants = [];
      for (const variant of node.variants) {
        if (!variant || typeof variant !== "object") {
          continue;
        }

        const rawUrl =
          typeof variant.url === "string"
            ? variant.url
            : typeof variant.src === "string"
            ? variant.src
            : "";
        const normalizedUrl = normalizeVideoTwimgUrl(rawUrl);
        if (!normalizedUrl) {
          continue;
        }
        normalizedVariants.push({
          url: normalizedUrl,
          bitrate: variant.bitrate || 0,
          contentType: String(
            variant.content_type || variant.contentType || variant.type || ""
          ).toLowerCase()
        });
      }

      hasHlsSiblingInNode = normalizedVariants.some((variant) =>
        M3U8_RE.test(variant.url)
      );

      for (const variant of normalizedVariants) {
        if (!MP4_RE.test(variant.url)) {
          continue;
        }
        if (
          variant.contentType &&
          variant.contentType !== "video/mp4" &&
          variant.contentType !== "application/octet-stream"
        ) {
          continue;
        }
        candidates.push(
          buildCandidate(variant.url, variant.bitrate, 0, source, {
            hasHlsSibling: hasHlsSiblingInNode
          })
        );
      }
    }

    const directUrl =
      typeof node.url === "string"
        ? node.url
        : typeof node.src === "string"
        ? node.src
        : "";
    const normalizedDirectUrl = normalizeVideoTwimgUrl(directUrl);
    if (normalizedDirectUrl && MP4_RE.test(normalizedDirectUrl)) {
      candidates.push(
        buildCandidate(normalizedDirectUrl, node.bitrate || 0, 0, source, {
          hasHlsSibling: hasHlsSiblingInNode
        })
      );
    }

    for (const value of Object.values(node)) {
      if (value === null || value === undefined) {
        continue;
      }
      if (typeof value === "object" || typeof value === "string") {
        stack.push(value);
      }
    }
  }

  return dedupeCandidates(candidates);
}

function rememberObservedUrl(url) {
  const normalizedUrl = normalizeVideoTwimgUrl(url);
  if (!normalizedUrl) {
    return;
  }

  const mediaId = extractMediaKeyFromVideoUrl(normalizedUrl);
  if (!mediaId) {
    return;
  }

  const entry = ensureObservedMediaEntry(mediaId);

  if (MP4_RE.test(normalizedUrl)) {
    entry.mp4ByUrl.set(
      normalizedUrl,
      buildCandidate(normalizedUrl, 0, Date.now(), "observed")
    );
    trimMapByLimit(entry.mp4ByUrl, CAPTURE_LIMIT_PER_MEDIA, (item) => item.seenAt);
    return;
  }

  if (M3U8_RE.test(normalizedUrl)) {
    const cleanUrl = stripHash(normalizedUrl);
    entry.playlists.set(cleanUrl, Date.now());
    trimMapByLimit(entry.playlists, PLAYLIST_LIMIT_PER_MEDIA, (seenAt) => seenAt);
  }
}

function rememberMediaHints(mediaHints, fallbackMediaId) {
  for (const rawUrl of mediaHints) {
    const cleanUrl = normalizeVideoTwimgUrl(rawUrl);
    if (!cleanUrl) {
      continue;
    }
    const mediaIdFromUrl = extractMediaKeyFromVideoUrl(cleanUrl);
    const mediaId = mediaIdFromUrl || fallbackMediaId;
    if (!mediaId) {
      continue;
    }

    const entry = ensureObservedMediaEntry(mediaId);

    if (MP4_RE.test(cleanUrl)) {
      entry.mp4ByUrl.set(
        cleanUrl,
        buildCandidate(cleanUrl, 0, Date.now(), "hint")
      );
      trimMapByLimit(entry.mp4ByUrl, CAPTURE_LIMIT_PER_MEDIA, (item) => item.seenAt);
      continue;
    }

    if (M3U8_RE.test(cleanUrl)) {
      entry.playlists.set(cleanUrl, Date.now());
      trimMapByLimit(entry.playlists, PLAYLIST_LIMIT_PER_MEDIA, (seenAt) => seenAt);
    }
  }
}

function rememberPlaylistHints(playlistHints, fallbackMediaId) {
  for (const rawUrl of playlistHints) {
    const cleanUrl = normalizeVideoTwimgUrl(rawUrl);
    if (!cleanUrl || !M3U8_RE.test(cleanUrl)) {
      continue;
    }
    const mediaIdFromUrl = extractMediaKeyFromVideoUrl(cleanUrl);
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

function buildCandidate(url, bitrate = 0, seenAt = 0, source = "observed", options = {}) {
  const { width, height } = parseResolutionFromText(url);
  const isAudio = AUDIO_TRACK_RE.test(url);
  const isInit = INIT_SEGMENT_PATH_RE.test(url);
  const isGifLike = /\/tweet_video\//i.test(url);
  const hasHlsSibling = Boolean(options.hasHlsSibling);

  return {
    url,
    bitrate: Number.isFinite(Number(bitrate)) ? Number(bitrate) : 0,
    width,
    height,
    seenAt,
    source,
    isAudio,
    isInit,
    isGifLike,
    isLikelyDirectVideo: isLikelyDirectVideoMp4(url),
    hasHlsSibling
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
      mediaKind: candidate.isGifLike ? "gif" : "video",
      label: formatVariantLabel(candidate.width, candidate.height),
      score: rankCandidate(candidate),
      splitHlsDetected: Boolean(candidate.hasHlsSibling)
    };
    const existing = byUrl.get(variant.url);
    if (!existing || variant.score > existing.score) {
      byUrl.set(variant.url, variant);
    }
  }

  return Array.from(byUrl.values()).sort(variantSortDesc);
}

async function resolveHlsVariants(playlistUrls) {
  const uniqueUrls = expandPlaylistCandidates(playlistUrls).slice(0, 20);
  let bestMasterVariants = [];
  let bestMasterResolutionCount = 0;

  // 1) Try to find a master playlist with multiple resolutions.
  for (const playlistUrl of uniqueUrls) {
    try {
      const text = await fetchTextWithTimeout(playlistUrl, FETCH_TIMEOUT_MS);
      if (!text.includes("#EXT-X-STREAM-INF")) {
        continue;
      }
      const variants = parseMasterPlaylist(text, playlistUrl).map(
        normalizeVariantResolution
      );
      const resolutionCount = countDistinctResolutionKeys(variants);
      if (
        resolutionCount > bestMasterResolutionCount ||
        (resolutionCount === bestMasterResolutionCount &&
          variants.length > bestMasterVariants.length)
      ) {
        bestMasterVariants = variants;
        bestMasterResolutionCount = resolutionCount;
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
      audioPlaylistUrl: "",
      hasAudioCodec: false,
      // Resolution-specific fallback playlists are usually video-only on X.
      requiresAudioMux: true,
      label: formatVariantLabel(width, height)
    });
  }
  const dedupedFallback = dedupeVariantsByPlaylistUrl(fallback).map(
    normalizeVariantResolution
  );
  const fallbackResolutionCount = countDistinctResolutionKeys(dedupedFallback);

  let chosen = [];
  if (bestMasterVariants.length && bestMasterResolutionCount >= fallbackResolutionCount) {
    chosen = dedupeVariantsByPlaylistUrl(bestMasterVariants).sort(variantSortDesc);
  } else if (dedupedFallback.length) {
    chosen = dedupedFallback.sort(variantSortDesc);
  } else {
    chosen = dedupeVariantsByPlaylistUrl(bestMasterVariants).sort(variantSortDesc);
  }

  if (!chosen.length) {
    return chosen;
  }

  return addEstimatedSizesToHlsVariants(chosen);
}

function expandPlaylistCandidates(playlistUrls) {
  const ordered = [];
  const seen = new Set();

  for (const rawUrl of playlistUrls) {
    if (typeof rawUrl !== "string" || !rawUrl) {
      continue;
    }

    if (!seen.has(rawUrl)) {
      seen.add(rawUrl);
      ordered.push(rawUrl);
    }

    const inferredMaster = inferMasterPlaylistUrl(rawUrl);
    if (inferredMaster && !seen.has(inferredMaster)) {
      seen.add(inferredMaster);
      ordered.push(inferredMaster);
    }
  }

  return ordered;
}

function inferMasterPlaylistUrl(playlistUrl) {
  try {
    const parsed = new URL(playlistUrl);
    const originalPath = parsed.pathname;
    const masterPath = originalPath
      .replace(/\/pl\/(?:avc1|hevc|vp9)\/\d+x\d+\//i, "/pl/")
      .replace(/\/pl\/\d+x\d+\//i, "/pl/");

    if (masterPath === originalPath) {
      return "";
    }

    parsed.pathname = masterPath;
    return parsed.toString();
  } catch (_error) {
    return "";
  }
}

function parseMasterPlaylist(text, masterUrl) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const audioByGroup = new Map();
  const variants = [];

  // First pass: collect all declared audio groups, regardless of ordering.
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=AUDIO")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (attrs["GROUP-ID"]) {
        audioByGroup.set(
          attrs["GROUP-ID"],
          attrs.URI ? toAbsoluteUrl(attrs.URI, masterUrl) : ""
        );
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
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
    const audioPlaylistUrl = audioByGroup.get(audioGroup) || "";
    const codecs = String(attrs.CODECS || "").toLowerCase();
    const hasAudioCodec = /(?:mp4a|aac|ac-3|ec-3|opus|vorbis)/i.test(codecs);
    const requiresAudioMux = Boolean(audioGroup) || !hasAudioCodec;

    variants.push({
      kind: "hls",
      playlistUrl,
      width: parsed.width,
      height: parsed.height,
      bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
      audioPlaylistUrl,
      hasAudioCodec,
      requiresAudioMux,
      label: formatVariantLabel(parsed.width, parsed.height)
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

async function addEstimatedSizesToHlsVariants(variants) {
  let fallbackDurationSeconds = 0;
  const output = [];

  for (const variant of variants) {
    let estimatedBytes = await estimateHlsVariantBytes(variant);

    if (!(estimatedBytes > 0)) {
      if (!(fallbackDurationSeconds > 0)) {
        fallbackDurationSeconds = await resolveCommonHlsDurationSeconds(variants);
      }
      estimatedBytes = estimateHlsBytesFromBandwidth(
        variant,
        fallbackDurationSeconds
      );
    }

    if (estimatedBytes > 0) {
      output.push({
        ...variant,
        estimatedBytes,
        label: formatVariantLabel(variant.width, variant.height, estimatedBytes)
      });
    } else {
      output.push(variant);
    }
  }

  return output;
}

async function estimateHlsVariantBytes(variant) {
  if (!variant || typeof variant.playlistUrl !== "string") {
    return 0;
  }

  const playlistCacheKey = `playlist:${variant.playlistUrl}`;
  const cached = getCachedHlsSizeEstimate(playlistCacheKey);
  if (cached > 0) {
    return cached;
  }

  try {
    const media = await resolveMediaPlaylistForHls(variant.playlistUrl);
    if (!media.segmentUrls.length) {
      return 0;
    }

    const sampleUrls = selectSampleUrls(
      media.segmentUrls,
      HLS_ESTIMATE_SAMPLE_SEGMENTS
    );
    if (!sampleUrls.length) {
      return 0;
    }

    let sampledBytes = 0;
    let sampledCount = 0;

    for (const segmentUrl of sampleUrls) {
      const bytes = await probeUrlTotalBytesCached(segmentUrl);
      if (bytes > 0) {
        sampledBytes += bytes;
        sampledCount += 1;
      }
    }

    if (!sampledCount) {
      return 0;
    }

    const avgSegmentBytes = sampledBytes / sampledCount;
    let estimatedBytes = Math.round(avgSegmentBytes * media.segmentUrls.length);

    if (media.initSegmentUrl) {
      const initBytes = await probeUrlTotalBytesCached(media.initSegmentUrl);
      if (initBytes > 0) {
        estimatedBytes += initBytes;
      }
    }

    if (estimatedBytes > 0) {
      setCachedHlsSizeEstimate(playlistCacheKey, estimatedBytes);
      if (media.playlistUrl && media.playlistUrl !== variant.playlistUrl) {
        setCachedHlsSizeEstimate(`playlist:${media.playlistUrl}`, estimatedBytes);
      }
      return estimatedBytes;
    }
  } catch (_error) {
    return 0;
  }

  return 0;
}

function estimateHlsBytesFromBandwidth(variant, durationSeconds) {
  if (!(durationSeconds > 0)) {
    return 0;
  }

  const bandwidth = Number.isFinite(Number(variant.bandwidth))
    ? Number(variant.bandwidth)
    : 0;
  if (bandwidth <= 0) {
    return 0;
  }

  return Math.round((durationSeconds * bandwidth) / 8);
}

function selectSampleUrls(urls, sampleCount) {
  if (!Array.isArray(urls) || !urls.length || sampleCount <= 0) {
    return [];
  }
  if (urls.length <= sampleCount) {
    return urls.slice();
  }

  const chosenIndexes = new Set();
  const spread = sampleCount - 1;
  for (let i = 0; i < sampleCount; i += 1) {
    const ratio = spread > 0 ? i / spread : 0;
    const index = Math.round(ratio * (urls.length - 1));
    chosenIndexes.add(index);
  }

  return Array.from(chosenIndexes)
    .sort((a, b) => a - b)
    .map((index) => urls[index]);
}

async function probeUrlTotalBytesCached(url) {
  const cacheKey = `url:${url}`;
  const cached = getCachedHlsSizeEstimate(cacheKey);
  if (cached > 0) {
    return cached;
  }

  const bytes = await probeUrlTotalBytes(url);
  if (bytes > 0) {
    setCachedHlsSizeEstimate(cacheKey, bytes);
  }
  return bytes;
}

async function probeUrlTotalBytes(url) {
  try {
    const headResponse = await fetchWithTimeout(
      url,
      {
        method: "HEAD",
        cache: "no-store",
        credentials: "omit"
      },
      HLS_ESTIMATE_URL_PROBE_TIMEOUT_MS
    );
    if (headResponse.ok) {
      const total = extractTotalBytes(
        headResponse.headers.get("content-range"),
        headResponse.headers.get("content-length")
      );
      if (total > 0) {
        return total;
      }
    }
  } catch (_error) {
    // Fallback to ranged GET.
  }

  try {
    const getResponse = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        cache: "no-store",
        credentials: "omit"
      },
      HLS_ESTIMATE_URL_PROBE_TIMEOUT_MS
    );
    if (!getResponse.ok) {
      return 0;
    }

    const total = extractTotalBytes(
      getResponse.headers.get("content-range"),
      getResponse.headers.get("content-length")
    );

    if (getResponse.body) {
      try {
        await getResponse.body.cancel();
      } catch (_error) {
        // Ignore body cancellation errors.
      }
    }

    return total > 0 ? total : 0;
  } catch (_error) {
    return 0;
  }
}

async function resolveCommonHlsDurationSeconds(variants) {
  for (const variant of variants.slice(0, 4)) {
    if (!variant || typeof variant.playlistUrl !== "string") {
      continue;
    }

    try {
      const media = await resolveMediaPlaylistForHls(variant.playlistUrl);
      const duration = media.durationSeconds || 0;
      if (duration > 0) {
        return duration;
      }
    } catch (_error) {
      // Try next candidate.
    }
  }

  return 0;
}

async function resolveMediaPlaylistForHls(playlistUrl) {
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

  return {
    ...parseMediaPlaylist(text, resolvedPlaylistUrl),
    playlistUrl: resolvedPlaylistUrl
  };
}

async function buildVideoDataUrlFromHlsPlaylist(playlistUrl) {
  const media = await resolveMediaPlaylistForHls(playlistUrl);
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
  let durationSeconds = 0;
  let pendingExtInfSeconds = 0;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) {
        initSegmentUrl = toAbsoluteUrl(attrs.URI, playlistUrl);
      }
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      const value = line.slice("#EXTINF:".length).split(",")[0].trim();
      const seconds = Number.parseFloat(value);
      pendingExtInfSeconds =
        Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      continue;
    }

    if (!line.startsWith("#")) {
      segmentUrls.push(toAbsoluteUrl(line, playlistUrl));
      durationSeconds += pendingExtInfSeconds;
      pendingExtInfSeconds = 0;
    }
  }

  return { initSegmentUrl, segmentUrls, durationSeconds };
}

async function probeDirectMp4Url(url) {
  if (!isLikelyDirectVideoMp4(url)) {
    return false;
  }

  const isTweetGif = /\/tweet_video\//i.test(url);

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
    const minBytes = isTweetGif ? MIN_TWEET_GIF_BYTES : MIN_PROGRESSIVE_BYTES;
    if (total > 0 && total < minBytes) {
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
      // X animated GIFs can still be valid MP4 streams even when this quick signature test is inconclusive.
      if (!isTweetGif) {
        return false;
      }
    }

    return true;
  } catch (_error) {
    return false;
  }
}

async function prioritizeMp4VariantsForAudio(mp4Variants) {
  if (!Array.isArray(mp4Variants) || !mp4Variants.length) {
    return [];
  }

  const enriched = [];
  for (const variant of mp4Variants) {
    if (!variant || typeof variant.url !== "string") {
      continue;
    }
    const hasAudio = await probeMp4HasAudioTrack(variant.url);
    enriched.push({
      ...variant,
      hasAudio
    });
  }

  enriched.sort((a, b) => {
    const aAudio = getAudioProbeRank(a.hasAudio);
    const bAudio = getAudioProbeRank(b.hasAudio);
    if (bAudio !== aAudio) {
      return bAudio - aAudio;
    }
    return variantSortDesc(a, b);
  });

  return enriched;
}

function getAudioProbeRank(hasAudio) {
  if (hasAudio === true) {
    return 2;
  }
  if (hasAudio === null) {
    return 1;
  }
  return 0;
}

async function probeMp4HasAudioTrack(url) {
  const cached = getCachedMp4AudioProbe(url);
  if (cached !== null) {
    return cached;
  }

  try {
    const firstChunkResponse = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: { Range: `bytes=0-${MP4_AUDIO_PROBE_RANGE_SIZE - 1}` },
        cache: "no-store",
        credentials: "omit"
      },
      FETCH_TIMEOUT_MS
    );
    if (!firstChunkResponse.ok) {
      return null;
    }

    const totalBytes = extractTotalBytes(
      firstChunkResponse.headers.get("content-range"),
      firstChunkResponse.headers.get("content-length")
    );
    const firstChunk = new Uint8Array(await firstChunkResponse.arrayBuffer());
    let inspectedStructureCount = 0;

    const firstInspection = inspectMp4ChunkForAudioTrack(firstChunk);
    if (firstInspection.inspectedStructure) {
      inspectedStructureCount += 1;
    }
    if (firstInspection.hasAudio) {
      setCachedMp4AudioProbe(url, true);
      return true;
    }

    if (totalBytes > MP4_AUDIO_PROBE_RANGE_SIZE * 2) {
      const start = Math.max(0, totalBytes - MP4_AUDIO_PROBE_RANGE_SIZE);
      try {
        const tailResponse = await fetchWithTimeout(
          url,
          {
            method: "GET",
            headers: { Range: `bytes=${start}-${totalBytes - 1}` },
            cache: "no-store",
            credentials: "omit"
          },
          FETCH_TIMEOUT_MS
        );

        if (tailResponse.ok) {
          const tailChunk = new Uint8Array(await tailResponse.arrayBuffer());
          const tailInspection = inspectMp4ChunkForAudioTrack(tailChunk);
          if (tailInspection.inspectedStructure) {
            inspectedStructureCount += 1;
          }
          if (tailInspection.hasAudio) {
            setCachedMp4AudioProbe(url, true);
            return true;
          }
        }
      } catch (_error) {
        // Keep probe as unknown when tail request fails.
      }
    }

    if (totalBytes > MP4_AUDIO_PROBE_RANGE_SIZE * 4) {
      const middleStart = Math.max(
        0,
        Math.floor(totalBytes / 2) - Math.floor(MP4_AUDIO_PROBE_RANGE_SIZE / 2)
      );
      const middleEnd = Math.min(
        totalBytes - 1,
        middleStart + MP4_AUDIO_PROBE_RANGE_SIZE - 1
      );
      try {
        const middleResponse = await fetchWithTimeout(
          url,
          {
            method: "GET",
            headers: { Range: `bytes=${middleStart}-${middleEnd}` },
            cache: "no-store",
            credentials: "omit"
          },
          FETCH_TIMEOUT_MS
        );
        if (middleResponse.ok) {
          const middleChunk = new Uint8Array(await middleResponse.arrayBuffer());
          const middleInspection = inspectMp4ChunkForAudioTrack(middleChunk);
          if (middleInspection.inspectedStructure) {
            inspectedStructureCount += 1;
          }
          if (middleInspection.hasAudio) {
            setCachedMp4AudioProbe(url, true);
            return true;
          }
        }
      } catch (_error) {
        // Keep probe as unknown when middle request fails.
      }
    }

    // If the file is smaller than our first probe range, we effectively inspected all bytes.
    if (totalBytes > 0 && totalBytes <= MP4_AUDIO_PROBE_RANGE_SIZE) {
      setCachedMp4AudioProbe(url, false);
      return false;
    }

    if (inspectedStructureCount > 0) {
      setCachedMp4AudioProbe(url, false);
      return false;
    }

    return null;
  } catch (_error) {
    return null;
  }
}

function inspectMp4ChunkForAudioTrack(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 16) {
    return { hasAudio: false, inspectedStructure: false };
  }

  const result = {
    hasAudio: false,
    inspectedStructure: false
  };
  scanMp4BoxesForAudio(bytes, 0, bytes.length, result, 0, "");
  return result;
}

function scanMp4BoxesForAudio(bytes, start, end, result, depth, path) {
  if (depth > 14) {
    return;
  }

  let offset = start;
  while (offset + 8 <= end) {
    const size32 = readU32(bytes, offset);
    const type = readAscii4(bytes, offset + 4);
    if (!type) {
      return;
    }

    let headerSize = 8;
    let boxSize = size32;

    if (size32 === 1) {
      if (offset + 16 > end) {
        return;
      }
      boxSize = readU64Safe(bytes, offset + 8);
      headerSize = 16;
      if (!(boxSize > 0)) {
        return;
      }
    } else if (size32 === 0) {
      boxSize = end - offset;
    }

    if (boxSize < headerSize) {
      return;
    }

    const boxEnd = offset + boxSize;
    if (boxEnd > end) {
      // Partial box in this chunk.
      return;
    }

    const payloadStart = offset + headerSize;
    const payloadEnd = boxEnd;
    const nextPath = path ? `${path}/${type}` : type;
    const isTrackHandler = isTrackMediaHandlerPath(path);

    if (type === "hdlr") {
      const handlerType = readAscii4(bytes, payloadStart + 8);
      if (handlerType && isTrackHandler) {
        result.inspectedStructure = true;
      }
      if (handlerType === "soun" && isTrackHandler) {
        result.hasAudio = true;
        return;
      }
    }

    if (isMp4ContainerBox(type) && payloadEnd > payloadStart + 7) {
      scanMp4BoxesForAudio(
        bytes,
        payloadStart,
        payloadEnd,
        result,
        depth + 1,
        nextPath
      );
      if (result.hasAudio) {
        return;
      }
    }

    offset = boxEnd;
  }
}

function isTrackMediaHandlerPath(path) {
  return typeof path === "string" && path.endsWith("moov/trak/mdia");
}

function isMp4ContainerBox(type) {
  switch (type) {
    case "moov":
    case "trak":
    case "mdia":
    case "minf":
    case "stbl":
    case "edts":
    case "dinf":
    case "mvex":
    case "moof":
    case "traf":
    case "mfra":
    case "udta":
    case "meta":
    case "ilst":
      return true;
    default:
      return false;
  }
}

function readU32(bytes, offset) {
  if (offset + 4 > bytes.length) {
    return 0;
  }
  return (
    (bytes[offset] * 0x1000000) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function readU64Safe(bytes, offset) {
  if (offset + 8 > bytes.length) {
    return 0;
  }
  const high = readU32(bytes, offset);
  const low = readU32(bytes, offset + 4);
  // Clamp to MAX_SAFE_INTEGER boundaries.
  if (high > 0x1fffff) {
    return 0;
  }
  return high * 0x100000000 + low;
}

function readAscii4(bytes, offset) {
  if (offset + 4 > bytes.length) {
    return "";
  }
  const a = bytes[offset];
  const b = bytes[offset + 1];
  const c = bytes[offset + 2];
  const d = bytes[offset + 3];
  if (
    a < 0x20 || a > 0x7e ||
    b < 0x20 || b > 0x7e ||
    c < 0x20 || c > 0x7e ||
    d < 0x20 || d > 0x7e
  ) {
    return "";
  }
  return String.fromCharCode(a, b, c, d);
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
      continue;
    }
    if (
      existing &&
      candidate.hasHlsSibling &&
      !existing.hasHlsSibling
    ) {
      byUrl.set(candidate.url, {
        ...existing,
        hasHlsSibling: true
      });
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

function normalizeVariantResolution(variant) {
  if (!variant || typeof variant !== "object") {
    return variant;
  }
  if (variant.width && variant.height) {
    return variant;
  }
  const parsed = parseResolutionFromText(variant.playlistUrl || "");
  return {
    ...variant,
    width: parsed.width,
    height: parsed.height,
    label: formatVariantLabel(parsed.width, parsed.height)
  };
}

function countDistinctResolutionKeys(variants) {
  const keys = new Set();
  for (const variant of variants) {
    if (!variant || typeof variant !== "object") {
      continue;
    }
    const key =
      variant.width && variant.height
        ? `${variant.width}x${variant.height}`
        : "";
    if (key) {
      keys.add(key);
    }
  }
  return keys.size;
}

function pickAudioIncludedVariant(variants) {
  if (!Array.isArray(variants) || !variants.length) {
    return null;
  }

  const mp4WithAudio = variants.find(
    (variant) => variant && variant.kind === "mp4" && variant.hasAudio === true
  );
  if (mp4WithAudio) {
    return mp4WithAudio;
  }

  return (
    variants.find(
      (variant) =>
        variant && variant.kind === "hls" && !variant.requiresAudioMux
    ) || null
  );
}

function pickPreferredAudioSafeVariant(prioritizedMp4, variants) {
  const mp4WithAudio = pickAudioIncludedVariant(prioritizedMp4);
  if (mp4WithAudio) {
    return mp4WithAudio;
  }

  return pickAudioIncludedVariant(variants);
}

function buildDownloadNote(result) {
  if (!result || typeof result !== "object") {
    return "Download started.";
  }

  const modeLabel = result.mode === "hls" ? "HLS" : "MP4";
  const quality = typeof result.label === "string" && result.label.trim()
    ? ` ${result.label.trim()}`
    : "";
  const audioText =
    result.audioDetected === true
      ? "audio detected"
      : result.audioDetected === false
      ? "no audio detected"
      : result.audioIncluded === false
      ? "no audio"
      : "audio unknown";
  const shortUrl = summarizeUrlForNote(result.sourceUrl);

  return `Saved ${modeLabel}${quality} (${audioText})${shortUrl ? ` - ${shortUrl}` : ""}`;
}

function summarizeUrlForNote(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return "";
  }
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname || "";
    const parts = path.split("/").filter(Boolean);
    return parts.slice(-3).join("/");
  } catch (_error) {
    return "";
  }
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

function formatVariantLabel(width, height, estimatedBytes = 0) {
  const base = width && height ? `${width}x${height}` : "Auto";
  if (!estimatedBytes || estimatedBytes <= 0) {
    return base;
  }

  const estimatedMb = estimatedBytes / (1024 * 1024);
  const sizeText =
    estimatedMb >= 100
      ? `${Math.round(estimatedMb)}MB`
      : `${estimatedMb.toFixed(1)}MB`;

  return `${base} (~${sizeText})`;
}

function sanitizeVariant(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const mediaKind =
    value.mediaKind === "gif" || value.mediaKind === "video" ? value.mediaKind : "video";

  if (value.kind === "mp4" && typeof value.url === "string") {
    return {
      kind: "mp4",
      url: value.url,
      width: Number.parseInt(value.width || 0, 10) || 0,
      height: Number.parseInt(value.height || 0, 10) || 0,
      label: typeof value.label === "string" ? value.label : "",
      hasAudio: typeof value.hasAudio === "boolean" ? value.hasAudio : undefined,
      mediaKind
    };
  }
  if (value.kind === "hls" && typeof value.playlistUrl === "string") {
    return {
      kind: "hls",
      playlistUrl: value.playlistUrl,
      width: Number.parseInt(value.width || 0, 10) || 0,
      height: Number.parseInt(value.height || 0, 10) || 0,
      label: typeof value.label === "string" ? value.label : "",
      requiresAudioMux: Boolean(value.requiresAudioMux),
      mediaKind: "video"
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

function sanitizeMediaHints(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  const hints = [];
  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }

    const url = item.trim();
    if (!url.startsWith("https://video.twimg.com/")) {
      continue;
    }
    if (!M3U8_RE.test(url) && !MP4_RE.test(url)) {
      continue;
    }
    hints.push(url);
    if (hints.length >= 40) {
      break;
    }
  }

  return hints;
}

function deriveEffectiveMediaId(mediaId, mediaHints) {
  if (mediaId) {
    return mediaId;
  }

  for (const hint of mediaHints) {
    const key = extractMediaKeyFromVideoUrl(stripHash(hint));
    if (key) {
      return key;
    }
  }

  return "";
}

function buildVariantCacheKey(tweetId, mediaId) {
  if (!tweetId && !mediaId) {
    return "";
  }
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

function getCachedHlsSizeEstimate(cacheKey) {
  if (!cacheKey) {
    return 0;
  }

  const entry = hlsSizeEstimateCache.get(cacheKey);
  if (!entry) {
    return 0;
  }

  if (Date.now() - entry.ts > HLS_SIZE_ESTIMATE_CACHE_TTL_MS) {
    hlsSizeEstimateCache.delete(cacheKey);
    return 0;
  }

  return entry.bytes > 0 ? entry.bytes : 0;
}

function setCachedHlsSizeEstimate(cacheKey, bytes) {
  if (!cacheKey || !(bytes > 0)) {
    return;
  }

  hlsSizeEstimateCache.set(cacheKey, {
    ts: Date.now(),
    bytes: Math.round(bytes)
  });
  trimHlsSizeEstimateCache();
}

function trimHlsSizeEstimateCache() {
  const now = Date.now();
  for (const [cacheKey, entry] of hlsSizeEstimateCache.entries()) {
    if (now - entry.ts > HLS_SIZE_ESTIMATE_CACHE_TTL_MS) {
      hlsSizeEstimateCache.delete(cacheKey);
    }
  }

  if (hlsSizeEstimateCache.size <= MAX_HLS_SIZE_ESTIMATE_CACHE_ENTRIES) {
    return;
  }

  const ordered = Array.from(hlsSizeEstimateCache.entries()).sort(
    (a, b) => a[1].ts - b[1].ts
  );
  for (
    let i = 0;
    i < ordered.length - MAX_HLS_SIZE_ESTIMATE_CACHE_ENTRIES;
    i += 1
  ) {
    hlsSizeEstimateCache.delete(ordered[i][0]);
  }
}

function getCachedMp4AudioProbe(url) {
  if (!url) {
    return null;
  }

  const entry = mp4AudioProbeCache.get(url);
  if (!entry) {
    return null;
  }

  if (Date.now() - entry.ts > MP4_AUDIO_PROBE_CACHE_TTL_MS) {
    mp4AudioProbeCache.delete(url);
    return null;
  }

  return Boolean(entry.hasAudio);
}

function setCachedMp4AudioProbe(url, hasAudio) {
  if (!url) {
    return;
  }

  mp4AudioProbeCache.set(url, {
    ts: Date.now(),
    hasAudio: Boolean(hasAudio)
  });
  trimMp4AudioProbeCache();
}

function trimMp4AudioProbeCache() {
  const now = Date.now();
  for (const [url, entry] of mp4AudioProbeCache.entries()) {
    if (now - entry.ts > MP4_AUDIO_PROBE_CACHE_TTL_MS) {
      mp4AudioProbeCache.delete(url);
    }
  }

  if (mp4AudioProbeCache.size <= MAX_MP4_AUDIO_PROBE_CACHE_ENTRIES) {
    return;
  }

  const ordered = Array.from(mp4AudioProbeCache.entries()).sort(
    (a, b) => a[1].ts - b[1].ts
  );
  for (
    let i = 0;
    i < ordered.length - MAX_MP4_AUDIO_PROBE_CACHE_ENTRIES;
    i += 1
  ) {
    mp4AudioProbeCache.delete(ordered[i][0]);
  }
}

function extractMediaKeyFromVideoUrl(url) {
  const value = String(url || "");
  const numericMatch = value.match(NUMERIC_MEDIA_ID_RE);
  if (numericMatch) {
    return numericMatch[1];
  }
  const tweetVideoMatch = value.match(TWEET_VIDEO_MEDIA_ID_RE);
  return tweetVideoMatch ? tweetVideoMatch[1] : "";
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

function sanitizeTweetId(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  const cleaned = String(value).trim();
  return /^\d+$/.test(cleaned) ? cleaned : "";
}

function sanitizeMediaId(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  const cleaned = String(value).trim();
  if (/^\d+$/.test(cleaned)) {
    return cleaned;
  }
  return /^[a-z0-9_-]{3,120}$/i.test(cleaned) ? cleaned : "";
}

function buildFilename(id, variant) {
  const safeId = sanitizeFilenameToken(id) || Date.now().toString();
  const prefix = variant && variant.mediaKind === "gif" ? "x-gif" : "x-video";
  const resolution =
    variant && variant.width && variant.height
      ? `-${variant.width}x${variant.height}`
      : "";
  return `${prefix}-${safeId}${resolution}.mp4`;
}

function sanitizeFilenameToken(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }
  const cleaned = String(value).trim().replace(/[^a-z0-9_-]+/gi, "");
  return cleaned.slice(0, 48);
}
