"use strict";

const BUTTON_CLASS = "xvd-download-btn";
const HOST_CLASS = "xvd-video-host";
const MENU_CLASS = "xvd-variant-menu";
const MENU_ITEM_CLASS = "xvd-variant-item";
const BOUND_ATTR = "data-xvd-bound";
const STATUS_RESET_MS = 1400;
const VARIANT_CACHE_TTL_MS = 15000;
const MAX_PLAYLIST_HINTS = 100;
const MAX_MUTATION_SCAN_NODES = 40;
const DEBUG_PREFIX = "[xvd]";
const TWEET_ID_RE = /\/status\/(\d+)/i;
const NUMERIC_MEDIA_ID_RE =
  /(?:ext_tw_video_thumb|amplify_video_thumb|ext_tw_video|amplify_video)\/(\d+)\//i;
const TWEET_VIDEO_MEDIA_ID_RE =
  /(?:tweet_video_thumb|tweet_video)\/([a-z0-9_-]+)(?:\.[a-z0-9]+|\/|$)/i;
const M3U8_HINT_RE = /\.m3u8(?:\?|$)/i;
const MP4_HINT_RE = /\.mp4(?:\?|$)/i;

let scanScheduled = false;
const pendingScanRoots = new Set();
const playlistHintSeenAt = new Map();
const videoOrderByTweet = new Map();

start();

function start() {
  window.addEventListener("message", onNetworkHintMessage, false);

  scheduleScan(document);

  const observer = new MutationObserver((mutations) => {
    let scannedNodes = 0;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) {
          continue;
        }
        scannedNodes += 1;
        if (scannedNodes > MAX_MUTATION_SCAN_NODES) {
          scheduleScan(document);
          return;
        }
        scheduleScan(node);
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  // X is an SPA and changes routes without full page reload.
  const originalPushState = history.pushState;
  history.pushState = function pushStateWrapped(...args) {
    const result = originalPushState.apply(this, args);
    scheduleScan(document);
    closeAllMenus();
    return result;
  };

  const originalReplaceState = history.replaceState;
  history.replaceState = function replaceStateWrapped(...args) {
    const result = originalReplaceState.apply(this, args);
    scheduleScan(document);
    closeAllMenus();
    return result;
  };

  window.addEventListener("popstate", () => {
    scheduleScan(document);
    closeAllMenus();
  }, { passive: true });

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        closeAllMenus();
        return;
      }
      if (target.closest(`.${MENU_CLASS}`) || target.closest(`.${BUTTON_CLASS}`)) {
        return;
      }
      closeAllMenus();
    },
    true
  );
}

function scheduleScan(root = document) {
  const normalizedRoot =
    root instanceof Document || root instanceof Element ? root : document;
  pendingScanRoots.add(normalizedRoot);

  if (scanScheduled) {
    return;
  }

  scanScheduled = true;
  requestAnimationFrame(() => {
    scanScheduled = false;
    flushPendingScans();
  });
}

function flushPendingScans() {
  if (!pendingScanRoots.size) {
    return;
  }

  const roots = Array.from(pendingScanRoots);
  pendingScanRoots.clear();

  const processedPlayers = new Set();
  for (const root of roots) {
    attachButtonsInRoot(root, processedPlayers);
  }
}

function attachButtonsInRoot(root, processedPlayers) {
  const players = findVideoPlayersInRoot(root);
  for (const player of players) {
    if (processedPlayers.has(player)) {
      continue;
    }
    processedPlayers.add(player);

    if (player.getAttribute(BOUND_ATTR) === "1") {
      continue;
    }
    player.setAttribute(BOUND_ATTR, "1");
    mountButton(player);
  }
}

function findVideoPlayersInRoot(root) {
  const selectors = [
    "article div[data-testid='videoPlayer']",
    "[role='dialog'] div[data-testid='videoPlayer']",
    "article video",
    "[role='dialog'] video"
  ];

  const players = new Set();

  if (!(root instanceof Document) && !(root instanceof Element)) {
    return players;
  }

  for (const selector of selectors) {
    if (root instanceof Element && root.matches(selector)) {
      players.add(
        root.tagName === "VIDEO"
          ? root.closest("div[data-testid='videoPlayer']") || root.parentElement
          : root
      );
    }

    const nodes =
      root instanceof Document ? root.querySelectorAll(selector) : root.querySelectorAll(selector);
    for (const node of nodes) {
      const player =
        node.tagName === "VIDEO"
          ? node.closest("div[data-testid='videoPlayer']") || node.parentElement
          : node;

      if (player) {
        players.add(player);
      }
    }
  }
  return players;
}

function mountButton(player) {
  if (player.querySelector(`.${BUTTON_CLASS}`)) {
    return;
  }

  player.classList.add(HOST_CLASS);

  const button = document.createElement("button");
  button.type = "button";
  button.className = BUTTON_CLASS;
  button.setAttribute("aria-label", "Download video");
  button.title = "Download video";
  button.appendChild(createDownloadIcon());

  const menu = document.createElement("div");
  menu.className = MENU_CLASS;
  menu.setAttribute("role", "menu");
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  const state = {
    cacheKey: "",
    variants: [],
    fetchedAt: 0
  };

  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (button.dataset.busy === "1") {
      return;
    }

    const context = resolveContextForPlayer(player);
    if (!context.tweetId && !context.mediaId && !context.mediaHints.length) {
      debugMiss("missing_context", player, context);
      setButtonStatus(button, "error", "Cannot read tweet/video ID.");
      return;
    }

    closeAllMenus(menu);

    if (menu.classList.contains("xvd-open")) {
      closeMenu(button, menu);
      return;
    }

    button.dataset.busy = "1";
    button.classList.add("xvd-busy");

    try {
      let variants = await getVariantsForContext(context, state, player);

      if (!variants.length) {
        await warmupVideoPlayer(player);
        refreshContextFromPlayer(context, player);
        state.fetchedAt = 0;
        variants = await getVariantsForContext(context, state, player, true);
      }

      // If only one variant is seen, warm up and refetch once to discover additional resolutions.
      if (variants.length === 1 && variants[0]) {
        await warmupVideoPlayer(player);
        refreshContextFromPlayer(context, player);
        state.fetchedAt = 0;
        variants = await getVariantsForContext(context, state, player, true);
      }

      if (!variants.length) {
        debugMiss("no_variants_after_retry", player, context);
        throw new Error("No variants found. Play the video briefly and try again.");
      }

      if (variants.length > 1) {
        renderVariantMenu(
          menu,
          variants,
          async (selectedVariant) => {
            closeMenu(button, menu);
            await triggerDownload(button, context, selectedVariant, player);
          }
        );
        openMenu(button, menu);
      } else {
        const selectedVariant = variants.length === 1 ? variants[0] : null;
        await triggerDownload(button, context, selectedVariant, player);
      }
    } catch (error) {
      const message =
        typeof error === "string"
          ? error
          : error &&
              typeof error === "object" &&
              "message" in error &&
              typeof error.message === "string"
            ? error.message
            : String(error || "Cannot read available resolutions.");
      setButtonStatus(button, "error", message);
    } finally {
      button.dataset.busy = "0";
      button.classList.remove("xvd-busy");
    }
  });

  player.appendChild(button);
  player.appendChild(menu);
}

async function getVariantsForContext(context, state, player, forceRefresh = false) {
  refreshContextFromPlayer(context, player);
  context.mediaHints = collectMediaHintsForPlayer(player, context.mediaId);
  context.playlistHints = collectPlaylistHints(context.mediaId);
  if (context.ambiguous) {
    return [];
  }
  const key = `${context.tweetId}|${context.mediaId}`;
  const now = Date.now();
  if (
    !forceRefresh &&
    state.cacheKey === key &&
    now - state.fetchedAt < VARIANT_CACHE_TTL_MS &&
    Array.isArray(state.variants)
  ) {
    return state.variants;
  }

  const response = await chrome.runtime.sendMessage({
    action: "xvd_get_variants",
    tweetId: context.tweetId,
    mediaId: context.mediaId,
    forceRefresh,
    mediaHints: context.mediaHints,
    playlistHints: context.playlistHints
  });

  if (!response || !response.ok) {
    throw new Error(response && response.error ? response.error : "No variants found.");
  }

  const variants = Array.isArray(response.variants) ? response.variants : [];
  state.cacheKey = key;
  state.variants = variants;
  state.fetchedAt = now;
  return variants;
}

async function triggerDownload(button, context, selectedVariant, player) {
  button.dataset.busy = "1";
  button.classList.add("xvd-busy");

  try {
    const selectedMediaId = context.mediaId;
    refreshContextFromPlayer(context, player);
    if (context.ambiguous || (selectedMediaId && selectedMediaId !== context.mediaId)) {
      throw new Error("Video changed. Select the resolution again.");
    }
    context.mediaHints = collectMediaHintsForPlayer(player, context.mediaId);
    context.playlistHints = collectPlaylistHints(context.mediaId);
    const response = await chrome.runtime.sendMessage({
      action: "xvd_download_video",
      tweetId: context.tweetId,
      mediaId: context.mediaId,
      selectedVariant,
      mediaHints: context.mediaHints,
      playlistHints: context.playlistHints
    });

    if (response && response.ok) {
      const successMessage =
        response && typeof response.note === "string" && response.note.trim()
          ? response.note.trim()
          : "Download started.";
      setButtonStatus(button, "success", successMessage);
    } else {
      setButtonStatus(
        button,
        "error",
        response && response.error ? response.error : "Download failed."
      );
    }
  } catch (error) {
    const message =
      error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : String(error || "Extension communication error.");
    console.error(DEBUG_PREFIX, "download request failed", {
      tweetId: context.tweetId,
      mediaId: context.mediaId,
      selectedVariant,
      error: message
    });
    setButtonStatus(button, "error", message || "Extension communication error.");
  } finally {
    button.dataset.busy = "0";
    button.classList.remove("xvd-busy");
  }
}

function refreshContextFromPlayer(context, player) {
  const current = resolveContextForPlayer(player);
  context.ambiguous = current.ambiguous;
  if (current.tweetId) {
    context.tweetId = current.tweetId;
  }
  if (current.mediaId) {
    context.mediaId = current.mediaId;
  }
}

function resolveContextForPlayer(player) {
  const article = player.closest("article");
  const dialog = player.closest("[role='dialog']");
  const tweetId = extractTweetId(player, article, dialog);
  let mediaId = extractMediaId(player);
  let ambiguous = false;
  if (!mediaId) {
    const scope = article || dialog;
    const players = scope ? Array.from(scope.querySelectorAll(`.${HOST_CLASS}`)) : [];
    const ids = videoOrderByTweet.get(tweetId);
    if (players.length > 1) {
      if (ids?.length === players.length) {
        mediaId = ids[players.indexOf(player)] || "";
      }
    } else {
      mediaId = extractMediaId(scope);
      const route = window.location.pathname.match(/\/status\/(\d+)\/video\/(\d+)/);
      if (!mediaId && dialog && route?.[1] === tweetId) {
        mediaId = ids?.[Number(route[2]) - 1] || "";
      }
    }
    ambiguous = !mediaId && (players.length > 1 || ids?.length > 1);
  }
  return {
    tweetId,
    ambiguous,
    mediaId,
    mediaHints: collectMediaHintsForPlayer(player, mediaId),
    playlistHints: collectPlaylistHints(mediaId)
  };
}

function renderVariantMenu(menu, variants, onSelect) {
  menu.textContent = "";
  for (const variant of variants) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = MENU_ITEM_CLASS;
    item.setAttribute("role", "menuitem");

    const label =
      variant && typeof variant.label === "string" && variant.label.trim()
        ? variant.label.trim()
        : "Default";
    item.textContent = label;

    item.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await onSelect(variant);
    });

    menu.appendChild(item);
  }
}

function openMenu(button, menu) {
  menu.classList.add("xvd-open");
  button.classList.add("xvd-menu-open");
}

function closeMenu(button, menu) {
  menu.classList.remove("xvd-open");
  button.classList.remove("xvd-menu-open");
}

function closeAllMenus(exceptMenu = null) {
  for (const menu of document.querySelectorAll(`.${MENU_CLASS}.xvd-open`)) {
    if (exceptMenu && menu === exceptMenu) {
      continue;
    }
    menu.classList.remove("xvd-open");
  }
  for (const button of document.querySelectorAll(`.${BUTTON_CLASS}.xvd-menu-open`)) {
    button.classList.remove("xvd-menu-open");
  }
}

async function warmupVideoPlayer(player) {
  const video = player.querySelector("video");
  if (!(video instanceof HTMLVideoElement)) {
    return;
  }

  const wasPaused = video.paused;
  const originalMuted = video.muted;

  // In most cases this gesture-play is enough for X to fetch m3u8 variants.
  try {
    video.muted = true;
    await video.play();
  } catch (_error) {
    // If play does not start immediately, simulate a player click and retry.
    try {
      player.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true
        })
      );
      await sleep(180);
      await video.play();
    } catch (_retryError) {
      // Ignore: autoplay/policy blocks are expected.
    }
  } finally {
    await sleep(2200);
    if (wasPaused) {
      video.pause();
    }
    video.muted = originalMuted;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function collectPlaylistHints(mediaId) {
  if (!mediaId) {
    return [];
  }

  const hints = [];
  const ordered = Array.from(playlistHintSeenAt.entries()).sort(
    (a, b) => b[1] - a[1]
  );

  for (const [url] of ordered) {
    if (!M3U8_HINT_RE.test(url)) {
      continue;
    }
    if (mediaId && !url.includes(mediaId)) {
      continue;
    }
    hints.push(url);
    if (hints.length >= 25) {
      break;
    }
  }

  return hints;
}

function collectMediaHintsForPlayer(player, mediaId) {
  const hints = [];

  const video = player.querySelector("video");
  if (video instanceof HTMLVideoElement) {
    pushMediaHint(hints, video.currentSrc);
    pushMediaHint(hints, video.src);
    pushMediaHint(hints, video.getAttribute("src"));
    for (const source of video.querySelectorAll("source[src]")) {
      pushMediaHint(hints, source.getAttribute("src"));
    }
  }

  if (mediaId) {
    for (const url of collectRecentMediaHints(mediaId)) {
      pushMediaHint(hints, url);
    }
  }

  return hints.slice(0, 40);
}

function collectRecentMediaHints(mediaId) {
  if (!mediaId) {
    return [];
  }

  const hints = [];
  const ordered = Array.from(playlistHintSeenAt.entries()).sort(
    (a, b) => b[1] - a[1]
  );

  for (const [url] of ordered) {
    if (!M3U8_HINT_RE.test(url) && !MP4_HINT_RE.test(url)) {
      continue;
    }
    if (mediaId && !url.includes(mediaId)) {
      continue;
    }
    hints.push(url);
    if (hints.length >= 30) {
      break;
    }
  }

  return hints;
}

function pushMediaHint(list, rawUrl) {
  if (typeof rawUrl !== "string") {
    return;
  }

  const url = rawUrl.trim();
  if (!url.startsWith("https://video.twimg.com/")) {
    return;
  }
  if (!M3U8_HINT_RE.test(url) && !MP4_HINT_RE.test(url)) {
    return;
  }
  if (list.includes(url)) {
    return;
  }

  list.push(url);
}

function onNetworkHintMessage(event) {
  if (event.source !== window) {
    return;
  }
  const data = event.data;
  if (data?.__xvd === "video_order" && /^\d+$/.test(data.tweetId) && Array.isArray(data.urls)) {
    const ids = data.urls.map(mediaIdFromUrl);
    if (ids.every(Boolean) && new Set(ids).size === ids.length) {
      videoOrderByTweet.set(data.tweetId, ids);
      if (videoOrderByTweet.size > MAX_PLAYLIST_HINTS) {
        videoOrderByTweet.delete(videoOrderByTweet.keys().next().value);
      }
    }
    return;
  }
  if (!data || data.__xvd !== "network_hint" || typeof data.url !== "string") {
    return;
  }
  const url = data.url;
  if (!url.includes("video.twimg.com")) {
    return;
  }
  if (!M3U8_HINT_RE.test(url) && !MP4_HINT_RE.test(url)) {
    return;
  }

  playlistHintSeenAt.set(url, Date.now());
  trimPlaylistHintMap();
}

function trimPlaylistHintMap() {
  if (playlistHintSeenAt.size <= MAX_PLAYLIST_HINTS) {
    return;
  }
  const ordered = Array.from(playlistHintSeenAt.entries()).sort(
    (a, b) => a[1] - b[1]
  );
  for (let i = 0; i < ordered.length - MAX_PLAYLIST_HINTS; i += 1) {
    playlistHintSeenAt.delete(ordered[i][0]);
  }
}

function createDownloadIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const stem = document.createElementNS("http://www.w3.org/2000/svg", "path");
  stem.setAttribute("d", "M12 4v10");
  stem.setAttribute("stroke", "currentColor");
  stem.setAttribute("stroke-width", "2");
  stem.setAttribute("stroke-linecap", "round");
  stem.setAttribute("fill", "none");

  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
  arrow.setAttribute("d", "m7.5 11.5 4.5 4.5 4.5-4.5");
  arrow.setAttribute("stroke", "currentColor");
  arrow.setAttribute("stroke-width", "2");
  arrow.setAttribute("stroke-linecap", "round");
  arrow.setAttribute("stroke-linejoin", "round");
  arrow.setAttribute("fill", "none");

  const base = document.createElementNS("http://www.w3.org/2000/svg", "path");
  base.setAttribute("d", "M5 20h14");
  base.setAttribute("stroke", "currentColor");
  base.setAttribute("stroke-width", "2");
  base.setAttribute("stroke-linecap", "round");
  base.setAttribute("fill", "none");

  svg.appendChild(stem);
  svg.appendChild(arrow);
  svg.appendChild(base);
  return svg;
}

function setButtonStatus(button, status, title) {
  button.classList.remove("xvd-success", "xvd-error");
  if (status === "success") {
    button.classList.add("xvd-success");
  } else if (status === "error") {
    button.classList.add("xvd-error");
  }

  button.title = title;
  button.setAttribute("aria-label", title);
  const resetDelay = status === "error" ? 5000 : STATUS_RESET_MS;

  window.setTimeout(() => {
    button.classList.remove("xvd-success", "xvd-error");
    button.title = "Download video";
    button.setAttribute("aria-label", "Download video");
  }, resetDelay);
}

function debugMiss(reason, player, context, extra = {}) {
  try {
    const article = player.closest("article");
    const dialog = player.closest("[role='dialog']");
    const payload = {
      reason,
      tweetId: context && context.tweetId ? context.tweetId : "",
      mediaId: context && context.mediaId ? context.mediaId : "",
      mediaHints:
        context && Array.isArray(context.mediaHints) ? context.mediaHints.slice(0, 5) : [],
      playlistHints:
        context && Array.isArray(context.playlistHints)
          ? context.playlistHints.slice(0, 5)
          : [],
      location: window.location.pathname,
      hasArticle: Boolean(article),
      hasDialog: Boolean(dialog),
      articleTweetId: readTweetIdFromLinks(article),
      dialogTweetId: readTweetIdFromLinks(dialog),
      playerTweetId: readTweetIdFromLinks(player),
      playerMediaId: extractMediaId(player),
      articleMediaId: extractMediaId(article),
      dialogMediaId: extractMediaId(dialog),
      ...extra
    };
    console.warn(DEBUG_PREFIX, payload);
  } catch (_error) {
    // Ignore logging failures.
  }
}

function extractTweetId(player, article, dialog) {
  const fromPlayer = readTweetIdFromLinks(player);
  if (fromPlayer) {
    return fromPlayer;
  }

  const fromArticle = readTweetIdFromLinks(article);
  if (fromArticle) {
    return fromArticle;
  }

  const fromDialog = readTweetIdFromLinks(dialog);
  if (fromDialog) {
    return fromDialog;
  }

  const pathMatch = window.location.pathname.match(TWEET_ID_RE);
  return pathMatch ? pathMatch[1] : "";
}

function readTweetIdFromLinks(scope) {
  if (!scope || typeof scope.querySelectorAll !== "function") {
    return "";
  }

  const fromTimestamp = readTweetIdFromTimestamp(scope);
  if (fromTimestamp) {
    return fromTimestamp;
  }

  const counts = new Map();
  let firstSeenId = "";

  for (const link of scope.querySelectorAll("a[href*='/status/']")) {
    const match = link.getAttribute("href")?.match(TWEET_ID_RE);
    if (!match) {
      continue;
    }

    const tweetId = match[1];
    if (!firstSeenId) {
      firstSeenId = tweetId;
    }
    counts.set(tweetId, (counts.get(tweetId) || 0) + 1);
  }

  if (!counts.size) {
    return "";
  }

  if (counts.size === 1) {
    return firstSeenId;
  }

  let bestId = firstSeenId;
  let bestCount = counts.get(firstSeenId) || 0;

  for (const [tweetId, count] of counts.entries()) {
    if (count > bestCount) {
      bestId = tweetId;
      bestCount = count;
    }
  }

  return bestId;
}

function readTweetIdFromTimestamp(scope) {
  const timestampLink = scope.querySelector("a[href*='/status/'] time")?.closest("a[href*='/status/']");
  const match = timestampLink?.getAttribute("href")?.match(TWEET_ID_RE);
  return match ? match[1] : "";
}

function extractMediaId(scope) {
  if (!scope || typeof scope.querySelectorAll !== "function") {
    return "";
  }

  const mediaIds = new Set();
  if (
    scope instanceof HTMLVideoElement ||
    scope instanceof HTMLImageElement ||
    scope instanceof HTMLSourceElement
  ) {
    pushMediaIdFromUrl(mediaIds, scope.currentSrc || "");
    pushMediaIdFromUrl(mediaIds, scope.src || "");
    pushMediaIdFromUrl(mediaIds, scope.getAttribute("src"));
    pushMediaIdFromUrl(mediaIds, scope.getAttribute("poster"));
  }
  if (mediaIds.size > 1) {
    return "";
  }

  for (const node of scope.querySelectorAll("video, img, source")) {
    if (node instanceof HTMLVideoElement) {
      if (node.currentSrc) {
        pushMediaIdFromUrl(mediaIds, node.currentSrc);
      }
      if (node.src) {
        pushMediaIdFromUrl(mediaIds, node.src);
      }
    }
    const src = node.getAttribute("src");
    const poster = node.getAttribute("poster");
    if (src) {
      pushMediaIdFromUrl(mediaIds, src);
    }
    if (poster) {
      pushMediaIdFromUrl(mediaIds, poster);
    }

    if (mediaIds.size > 1) {
      return "";
    }
  }

  const first = mediaIds.values().next();
  return first.done ? "" : first.value;
}

function mediaIdFromUrl(rawUrl) {
  const value = String(rawUrl || "");
  return value.match(NUMERIC_MEDIA_ID_RE)?.[1] || value.match(TWEET_VIDEO_MEDIA_ID_RE)?.[1] || "";
}

function pushMediaIdFromUrl(mediaIds, rawUrl) {
  const id = mediaIdFromUrl(rawUrl);
  if (id) {
    mediaIds.add(id);
  }
}
