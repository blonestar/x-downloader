"use strict";

(() => {
  if (window.__xvdNetworkSnifferInstalled) {
    return;
  }
  window.__xvdNetworkSnifferInstalled = true;
  const seenUrls = new Set();
  const MAX_SEEN_URLS = 800;
  const expandedMasterUrls = new Set();
  const MAX_EXPANDED_MASTERS = 180;
  const MAX_EMBEDDED_JSON_TEXT_CHARS = 900000;
  const GRAPHQL_PATH_RE = /\/graphql\/[^/]+\/([^/?#]+)/i;
  const GRAPHQL_MEDIA_OP_RE =
    /(Tweet|Post|Status|Conversation|Detail|Media|Timeline)/i;
  const nativeFetch =
    typeof window.fetch === "function" ? window.fetch.bind(window) : null;

  const normalizeVideoTwimgUrl = (rawUrl) => {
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

    const hashIndex = withHttps.indexOf("#");
    return hashIndex === -1 ? withHttps : withHttps.slice(0, hashIndex);
  };

  const extractVideoTwimgUrlsFromText = (text) => {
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
  };

  const notify = (url) => {
    const normalizedUrl = normalizeVideoTwimgUrl(url);
    if (!normalizedUrl) {
      return;
    }
    if (!/\.m3u8(?:\?|$)|\.mp4(?:\?|$)/i.test(normalizedUrl)) {
      return;
    }
    if (seenUrls.has(normalizedUrl)) {
      return;
    }
    seenUrls.add(normalizedUrl);
    if (seenUrls.size > MAX_SEEN_URLS) {
      const first = seenUrls.values().next();
      if (!first.done) {
        seenUrls.delete(first.value);
      }
    }
    window.postMessage({ __xvd: "network_hint", url: normalizedUrl }, "*");
    maybeExpandMasterPlaylist(normalizedUrl);
  };

  const consumePerformanceEntries = (entries) => {
    if (!Array.isArray(entries)) {
      return;
    }
    for (const entry of entries) {
      if (!entry || typeof entry.name !== "string") {
        continue;
      }
      notify(entry.name);
    }
  };

  const extractVideoUrlsFromObject = (root) => {
    const out = [];
    const stack = [root];
    const seenNodes = new Set();
    const seenTextPayloads = new Set();

    while (stack.length) {
      const node = stack.pop();
      if (!node) {
        continue;
      }

      if (typeof node === "string") {
        for (const foundUrl of extractVideoTwimgUrlsFromText(node)) {
          out.push(foundUrl);
        }

        const text = node.trim();
        const looksLikeJsonPayload =
          (text.startsWith("{") || text.startsWith("[")) &&
          text.length <= MAX_EMBEDDED_JSON_TEXT_CHARS;
        if (looksLikeJsonPayload && !seenTextPayloads.has(text)) {
          seenTextPayloads.add(text);
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === "object") {
              stack.push(parsed);
            }
          } catch (_error) {
            // ignore
          }
        }
        continue;
      }

      if (typeof node !== "object") {
        continue;
      }
      if (seenNodes.has(node)) {
        continue;
      }
      seenNodes.add(node);

      if (Array.isArray(node)) {
        for (const item of node) {
          stack.push(item);
        }
        continue;
      }

      // Preserve attachment order before the stack traversal reverses it.
      const media = node.legacy?.extended_entities?.media;
      if (node.rest_id && Array.isArray(media)) {
        const videos = media.filter((item) => item?.video_info?.variants?.length);
        if (videos.length > 1 && videos.length === media.length) {
          const urls = videos.map((item) => item.video_info.variants[0]?.url);
          window.postMessage({ __xvd: "video_order", tweetId: node.rest_id, urls }, "*");
        }
      }

      for (const value of Object.values(node)) {
        stack.push(value);
      }
    }

    return out;
  };

  const shouldInspectGraphqlRequest = (requestUrl) => {
    if (typeof requestUrl !== "string") {
      return false;
    }
    const match = requestUrl.match(GRAPHQL_PATH_RE);
    if (!match || !match[1]) {
      return false;
    }
    return GRAPHQL_MEDIA_OP_RE.test(match[1]);
  };

  const notifyFromPossiblyGraphqlObject = (json) => {
    if (!json) {
      return;
    }
    const urls = extractVideoUrlsFromObject(json);
    for (const foundUrl of urls) {
      notify(foundUrl);
    }
  };

  const tryNotifyFromGraphqlJson = (requestUrl, responsePromise) => {
    if (!shouldInspectGraphqlRequest(requestUrl)) {
      return;
    }

    Promise.resolve(responsePromise)
      .then((response) => {
        if (!response || typeof response.clone !== "function") {
          return null;
        }
        const contentType = String(response.headers && response.headers.get("content-type") || "");
        if (!contentType.toLowerCase().includes("application/json")) {
          return null;
        }
        return response.clone().json().catch(() => null);
      })
      .then((json) => {
        notifyFromPossiblyGraphqlObject(json);
      })
      .catch(() => {
        // ignore
      });
  };

  const tryNotifyFromGraphqlText = (requestUrl, responseText) => {
    if (!shouldInspectGraphqlRequest(requestUrl)) {
      return;
    }
    if (typeof responseText !== "string" || !responseText.trim()) {
      return;
    }

    Promise.resolve()
      .then(() => JSON.parse(responseText))
      .then((json) => {
        notifyFromPossiblyGraphqlObject(json);
      })
      .catch(() => {
        // ignore
      });
  };

  const maybeExpandMasterPlaylist = (playlistUrl) => {
    if (!nativeFetch || !/\.m3u8(?:\?|$)/i.test(playlistUrl)) {
      return;
    }
    if (expandedMasterUrls.has(playlistUrl)) {
      return;
    }
    expandedMasterUrls.add(playlistUrl);
    if (expandedMasterUrls.size > MAX_EXPANDED_MASTERS) {
      const first = expandedMasterUrls.values().next();
      if (!first.done) {
        expandedMasterUrls.delete(first.value);
      }
    }

    nativeFetch(playlistUrl, { method: "GET", cache: "no-store", credentials: "omit" })
      .then((response) => {
        if (!response || !response.ok) {
          return "";
        }
        return response.text().catch(() => "");
      })
      .then((text) => {
        if (!text || !text.includes("#EXT-X-STREAM-INF")) {
          return;
        }
        const lines = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);

        for (let i = 0; i < lines.length; i += 1) {
          if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) {
            continue;
          }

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

          try {
            notify(new URL(uriLine, playlistUrl).toString());
          } catch (_error) {
            notify(uriLine);
          }
        }
      })
      .catch(() => {
        // ignore
      });
  };

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function fetchWrapped(...args) {
      let requestUrl = "";
      try {
        const req = args[0];
        requestUrl = req instanceof URL ? req.href : typeof req === "string" ? req : req && req.url;
        notify(requestUrl);
      } catch (_error) {
        // ignore
      }
      const responsePromise = originalFetch.apply(this, args);
      tryNotifyFromGraphqlJson(requestUrl, responsePromise);
      return responsePromise;
    };
  }

  const originalOpen = XMLHttpRequest.prototype.open;
  if (typeof originalOpen === "function") {
    XMLHttpRequest.prototype.open = function openWrapped(method, url, ...rest) {
      try {
        notify(url);
        this.__xvdRequestUrl = url instanceof URL ? url.href : url;
        if (!this.__xvdGraphqlListenerAttached) {
          this.__xvdGraphqlListenerAttached = true;
          this.addEventListener("load", () => {
            try {
              const requestUrl = this.__xvdRequestUrl || "";
              if (!shouldInspectGraphqlRequest(requestUrl)) {
                return;
              }
              const responseType = this.responseType || "";
              if (responseType === "json") {
                notifyFromPossiblyGraphqlObject(this.response);
                return;
              }
              if (responseType && responseType !== "text") {
                return;
              }
              tryNotifyFromGraphqlText(requestUrl, this.responseText || "");
            } catch (_error) {
              // ignore
            }
          });
        }
      } catch (_error) {
        // ignore
      }
      return originalOpen.call(this, method, url, ...rest);
    };
  }

  try {
    consumePerformanceEntries(performance.getEntriesByType("resource"));
  } catch (_error) {
    // ignore
  }

  if (typeof PerformanceObserver === "function") {
    try {
      const observer = new PerformanceObserver((list) => {
        consumePerformanceEntries(list.getEntries());
      });
      observer.observe({ entryTypes: ["resource"] });
    } catch (_error) {
      // ignore
    }
  }
})();
