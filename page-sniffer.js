"use strict";

(() => {
  if (window.__xvdNetworkSnifferInstalled) {
    return;
  }
  window.__xvdNetworkSnifferInstalled = true;

  const notify = (url) => {
    if (typeof url !== "string") {
      return;
    }
    if (!url.includes("video.twimg.com") || !url.includes(".m3u8")) {
      return;
    }
    window.postMessage({ __xvd: "network_hint", url }, "*");
  };

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function fetchWrapped(...args) {
      try {
        const req = args[0];
        const url = typeof req === "string" ? req : req && req.url;
        notify(url);
      } catch (_error) {
        // ignore
      }
      return originalFetch.apply(this, args);
    };
  }

  const originalOpen = XMLHttpRequest.prototype.open;
  if (typeof originalOpen === "function") {
    XMLHttpRequest.prototype.open = function openWrapped(method, url, ...rest) {
      try {
        notify(url);
      } catch (_error) {
        // ignore
      }
      return originalOpen.call(this, method, url, ...rest);
    };
  }
})();
