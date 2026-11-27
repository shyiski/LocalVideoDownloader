(() => {
  const seen = new Set();

  function scanDom() {
    const items = [];
    const videos = document.querySelectorAll("video, source");
    for (const el of videos) {
      const src = el.currentSrc || el.getAttribute("src");
      if (!src || src.startsWith("blob:") || src.startsWith("data:")) continue;
      try {
        const abs = new URL(src, window.location.href).href;
        if (seen.has(abs)) continue;
        seen.add(abs);
        const lower = abs.toLowerCase();
        const kind = lower.includes(".m3u8") ? "hls" : lower.includes(".mpd") ? "dash" : "direct";
        items.push({
          url: abs,
          kind,
          ext: kind === "direct" ? (lower.includes(".webm") ? "webm" : "mp4") : "mp4",
          label: kind === "hls" ? "HLS (DOM)" : kind === "dash" ? "DASH (DOM)" : "VIDEO (DOM)",
        });
      } catch {}
    }

    if (items.length > 0) {
      chrome.runtime.sendMessage({
        type: "page_media",
        title: document.title || "",
        items,
      }).catch(() => {});
    }
  }

  scanDom();
  const observer = new MutationObserver(() => {
    scanDom();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  }
})();
