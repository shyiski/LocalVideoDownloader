const HOST_NAME = "com.local.video_downloader";
const MAX_ITEMS_PER_TAB = 60;
const HEADER_TTL_MS = 5 * 60 * 1000;

const CAPTURED_HEADER_NAMES = new Set([
  "referer",
  "origin",
  "user-agent",
  "cookie",
  "authorization",
  "accept-language",
]);

const SEGMENT_EXT_RE = /\.(ts|m4s|m2ts|cmfv|cmfa|vtt|srt|ass|ssa|jpg|jpeg|png|webp|gif|svg|ico|css|js|woff2?|ttf|map)(\?|$)/i;
const HLS_URL_RE = /\.m3u8(\?|$)|\/m3u8(\/|\?|$)|\/hls_(variant|playlist)\//i;
const DASH_URL_RE = /\.mpd(\?|$)/i;
const DIRECT_VIDEO_EXT_RE = /\.(mp4|webm|mkv|mov|m4v)(\?|$)/i;
const DIRECT_AUDIO_EXT_RE = /\.(m4a|mp3|aac|ogg|opus|flac)(\?|$)/i;

// In-memory cache synced with chrome.storage.session so MV3 wakeups preserve state.
const requestHeadersMap = new Map();
let stateLoaded = false;
let tabsMedia = {};
let jobs = {};
let nativePort = null;
let pendingPings = [];

async function ensureState() {
  if (stateLoaded) return;
  const data = await chrome.storage.session.get(["tabsMedia", "jobs"]);
  tabsMedia = data.tabsMedia || {};
  jobs = data.jobs || {};
  stateLoaded = true;
}

async function saveTabsMedia() {
  await chrome.storage.session.set({ tabsMedia });
}

async function saveJobs() {
  await chrome.storage.session.set({ jobs });
}

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {
    // Popup might be closed.
  });
}

function pruneOldHeaders(now) {
  for (const [reqId, entry] of requestHeadersMap.entries()) {
    if (now - entry.ts > HEADER_TTL_MS) {
      requestHeadersMap.delete(reqId);
    }
  }
}

function extractHeaders(rawHeaders) {
  const out = {};
  if (!Array.isArray(rawHeaders)) return out;
  for (const h of rawHeaders) {
    if (!h?.name || !h?.value) continue;
    const lower = h.name.toLowerCase();
    if (CAPTURED_HEADER_NAMES.has(lower)) {
      out[h.name] = h.value;
    }
  }
  return out;
}

function registerWebRequestListeners() {
  const sendOpts = ["requestHeaders", "extraHeaders"];
  try {
    chrome.webRequest.onSendHeaders.addListener(
      onSendHeadersHandler,
      { urls: ["<all_urls>"], types: ["xmlhttprequest", "media", "other"] },
      sendOpts
    );
  } catch {
    chrome.webRequest.onSendHeaders.addListener(
      onSendHeadersHandler,
      { urls: ["<all_urls>"], types: ["xmlhttprequest", "media", "other"] },
      ["requestHeaders"]
    );
  }

  chrome.webRequest.onResponseStarted.addListener(
    onResponseStartedHandler,
    { urls: ["<all_urls>"], types: ["xmlhttprequest", "media", "other"] },
    ["responseHeaders"]
  );
}

function onSendHeadersHandler(details) {
  if (details.tabId < 0) return;
  const now = Date.now();
  if (requestHeadersMap.size > 500) {
    pruneOldHeaders(now);
  }
  requestHeadersMap.set(details.requestId, {
    ts: now,
    headers: extractHeaders(details.requestHeaders),
  });
}

function getHeaderValue(headersList, targetName) {
  if (!Array.isArray(headersList)) return "";
  const lower = targetName.toLowerCase();
  for (const h of headersList) {
    if (h?.name?.toLowerCase() === lower) {
      return h.value || "";
    }
  }
  return "";
}

function classifyMedia(url, contentType, contentLength) {
  const ct = (contentType || "").split(";")[0].trim().toLowerCase();

  if (SEGMENT_EXT_RE.test(url)) {
    return null;
  }

  if (ct.includes("mpegurl") || HLS_URL_RE.test(url)) {
    return { kind: "hls", ext: "mp4", label: "HLS" };
  }
  if (ct.includes("dash+xml") || DASH_URL_RE.test(url)) {
    return { kind: "dash", ext: "mp4", label: "DASH" };
  }
  if (ct.startsWith("video/") || DIRECT_VIDEO_EXT_RE.test(url)) {
    if (contentLength > 0 && contentLength < 32 * 1024) return null;
    const ext = guessExtension(url, ct, "mp4");
    return { kind: "direct", ext, label: ext.toUpperCase() };
  }
  if (ct.startsWith("audio/") || DIRECT_AUDIO_EXT_RE.test(url)) {
    if (contentLength > 0 && contentLength < 16 * 1024) return null;
    const ext = guessExtension(url, ct, "m4a");
    return { kind: "direct", ext, label: `AUDIO (${ext.toUpperCase()})` };
  }
  return null;
}

function guessExtension(url, contentType, fallback) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const m = pathname.match(/\.([a-z0-9]{2,5})$/);
    if (m && ["mp4", "webm", "mkv", "mov", "m4v", "m4a", "mp3", "aac", "ogg", "opus", "flac"].includes(m[1])) {
      return m[1];
    }
  } catch {}
  if (contentType.includes("webm")) return "webm";
  if (contentType.includes("quicktime")) return "mov";
  if (contentType.includes("x-matroska")) return "mkv";
  if (contentType.includes("mpeg")) return "mp3";
  if (contentType.includes("mp4")) return fallback;
  return fallback;
}

function parseHlsAttributes(raw) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

function pickBestAudioUrl(audioGroups, groupId) {
  const candidates = (groupId && audioGroups[groupId]) || Object.values(audioGroups)[0] || [];
  if (!candidates.length) return "";
  const sorted = [...candidates].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (a.isAuto !== b.isAuto) return a.isAuto ? -1 : 1;
    return 0;
  });
  return sorted[0].url;
}

function parseHlsMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const hasDrm = /#EXT-X-KEY:[^\n]*METHOD=(SAMPLE-AES|SAMPLE-AES-CTR|SAMPLE-AES-CENC)/i.test(text) ||
    /skd:\/\/|urn:uuid:edef8ba9/i.test(text);

  const audioGroups = {};
  const childUrls = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const attrs = parseHlsAttributes(line.slice("#EXT-X-MEDIA:".length));
    if (attrs.TYPE !== "AUDIO" || !attrs.URI) continue;
    try {
      const resolved = new URL(attrs.URI, baseUrl).href;
      childUrls.add(resolved);
      const gid = attrs["GROUP-ID"] || "default";
      if (!audioGroups[gid]) audioGroups[gid] = [];
      audioGroups[gid].push({
        url: resolved,
        name: attrs.NAME || "",
        language: attrs.LANGUAGE || "",
        isDefault: attrs.DEFAULT === "YES",
        isAuto: attrs.AUTOSELECT === "YES",
      });
    } catch {}
  }

  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseHlsAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    let nextUrl = "";
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate || candidate.startsWith("#")) continue;
      nextUrl = candidate;
      break;
    }
    if (!nextUrl) continue;
    try {
      const resolved = new URL(nextUrl, baseUrl).href;
      childUrls.add(resolved);
      const resolution = attrs.RESOLUTION || "";
      const bandwidth = attrs.BANDWIDTH ? Number(attrs.BANDWIDTH) : 0;
      const height = resolution ? Number(resolution.split("x")[1]) : 0;
      const audioUrl = pickBestAudioUrl(audioGroups, attrs.AUDIO);
      variants.push({
        url: resolved,
        audioUrl,
        resolution,
        bandwidth,
        height,
        label: resolution
          ? `${height}p (${resolution}${bandwidth ? `, ${Math.round(bandwidth / 1000)} kbps` : ""})`
          : bandwidth
          ? `${Math.round(bandwidth / 1000)} kbps`
          : "Stream",
      });
    } catch {}
  }

  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  return { hasDrm, variants, childUrls: Array.from(childUrls) };
}

async function inspectPlaylistIfPossible(item) {
  if (item.kind !== "hls") return item;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(item.url, {
      credentials: "include",
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return item;
    const text = await resp.text();
    if (!text.includes("#EXTM3U")) return item;
    const parsed = parseHlsMaster(text, item.url);
    item.hasDrm = parsed.hasDrm;
    if (parsed.variants.length > 0) {
      item.variants = parsed.variants;
      item.childUrls = parsed.childUrls;
    }
  } catch {
    // CORS or token requiring custom headers; local host ffmpeg handles it directly.
  }
  return item;
}

async function addMediaToTab(tabId, item) {
  await ensureState();
  if (!tabsMedia[tabId]) {
    let title = "";
    try {
      const tab = await chrome.tabs.get(tabId);
      title = tab?.title || "";
    } catch {}
    tabsMedia[tabId] = { title, items: [] };
  }

  const bucket = tabsMedia[tabId];

  // If this URL is already a child stream of a detected master HLS playlist,
  // merge headers into the master entry and skip creating a duplicate card.
  const parentMaster = bucket.items.find(
    (x) => Array.isArray(x.childUrls) && x.childUrls.includes(item.url)
  );
  if (parentMaster) {
    parentMaster.headers = { ...parentMaster.headers, ...item.headers };
    await saveTabsMedia();
    return;
  }

  const existing = bucket.items.find((x) => x.url === item.url);
  if (existing) {
    existing.headers = { ...existing.headers, ...item.headers };
    if (item.size && !existing.size) existing.size = item.size;
    await saveTabsMedia();
    return;
  }

  await inspectPlaylistIfPossible(item);

  // If a master playlist arrives after some of its child streams were already listed,
  // remove those child cards and absorb their headers.
  if (Array.isArray(item.childUrls) && item.childUrls.length > 0) {
    const childSet = new Set(item.childUrls);
    bucket.items = bucket.items.filter((x) => {
      if (childSet.has(x.url)) {
        item.headers = { ...x.headers, ...item.headers };
        return false;
      }
      return true;
    });
  }

  bucket.items.unshift(item);
  if (bucket.items.length > MAX_ITEMS_PER_TAB) {
    bucket.items.length = MAX_ITEMS_PER_TAB;
  }

  await saveTabsMedia();
  await updateBadge(tabId);
  broadcast({ type: "media_updated", tabId });
}

async function onResponseStartedHandler(details) {
  if (details.tabId < 0) return;
  if (details.statusCode < 200 || details.statusCode >= 300) return;
  const initiator = details.initiator || details.originUrl || "";
  if (initiator.startsWith("chrome-extension://") || initiator.startsWith("moz-extension://")) {
    return;
  }

  const ct = getHeaderValue(details.responseHeaders, "content-type");
  const clRaw = getHeaderValue(details.responseHeaders, "content-length");
  const size = clRaw ? parseInt(clRaw, 10) || 0 : 0;

  const classified = classifyMedia(details.url, ct, size);
  const reqHeadersEntry = requestHeadersMap.get(details.requestId);
  if (!classified) return;

  const headers = reqHeadersEntry ? reqHeadersEntry.headers : {};
  if (!headers.Referer && initiator.startsWith("http")) {
    headers.Referer = initiator;
  }

  const item = {
    id: crypto.randomUUID(),
    url: details.url,
    kind: classified.kind,
    ext: classified.ext,
    label: classified.label,
    contentType: ct.split(";")[0].trim(),
    size,
    headers,
    variants: [],
    childUrls: [],
    hasDrm: false,
    foundAt: Date.now(),
  };

  await addMediaToTab(details.tabId, item);
}

async function updateBadge(tabId) {
  await ensureState();
  const count = tabsMedia[tabId]?.items?.length || 0;
  try {
    await chrome.action.setBadgeText({
      tabId,
      text: count > 0 ? String(count) : "",
    });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563eb" });
    }
  } catch {}
}

function hasActiveJobs() {
  return Object.values(jobs).some(
    (j) => j.status === "queued" || j.status === "downloading" || j.status === "muxing"
  );
}

function ensureNativePort() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(HOST_NAME);
  nativePort = port;

  port.onMessage.addListener(async (msg) => {
    await ensureState();

    if (msg.event === "pong") {
      const resolvers = pendingPings.splice(0);
      for (const resolve of resolvers) resolve({ ok: true, ...msg });
      maybeDisconnectNativePort();
      return;
    }

    if (msg.event === "revealed") {
      return;
    }

    if (msg.job_id && jobs[msg.job_id]) {
      const job = jobs[msg.job_id];
      if (msg.event === "progress") {
        job.status = msg.phase || "downloading";
        job.percent = typeof msg.percent === "number" ? msg.percent : job.percent;
        job.downloadedBytes = msg.downloaded_bytes ?? job.downloadedBytes;
        job.totalBytes = msg.total_bytes ?? job.totalBytes;
        job.speed = msg.speed || job.speed;
      } else if (msg.event === "done") {
        job.status = "done";
        job.percent = 100;
        job.outputPath = msg.output_path || "";
        job.downloadedBytes = msg.total_bytes ?? job.downloadedBytes;
      } else if (msg.event === "error") {
        job.status = msg.cancelled ? "cancelled" : "error";
        job.error = msg.error || "Download failed";
      }
      await saveJobs();
      broadcast({ type: "jobs_updated", jobs });
      maybeDisconnectNativePort();
    }
  });

  port.onDisconnect.addListener(async () => {
    const err = chrome.runtime.lastError?.message || "Native host disconnected";
    nativePort = null;

    if (pendingPings.length > 0) {
      const resolvers = pendingPings.splice(0);
      for (const resolve of resolvers) resolve({ ok: false, error: err });
    }

    await ensureState();
    let changed = false;
    for (const job of Object.values(jobs)) {
      if (job.status === "queued" || job.status === "downloading" || job.status === "muxing") {
        job.status = "error";
        job.error = err;
        changed = true;
      }
    }
    if (changed) {
      await saveJobs();
      broadcast({ type: "jobs_updated", jobs });
    }
  });

  return port;
}

function maybeDisconnectNativePort() {
  if (!nativePort) return;
  if (!hasActiveJobs() && pendingPings.length === 0) {
    try {
      nativePort.disconnect();
    } catch {}
    nativePort = null;
  }
}

async function pingHost() {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, error: "Timed out waiting for local host" });
      }
    }, 3000);

    pendingPings.push((res) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(res);
      }
    });

    try {
      const port = ensureNativePort();
      port.postMessage({ action: "ping" });
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: e?.message || String(e) });
      }
    }
  });
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureState();
  if (tabsMedia[tabId]) {
    delete tabsMedia[tabId];
    await saveTabsMedia();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  await ensureState();
  if (changeInfo.status === "loading" && changeInfo.url) {
    tabsMedia[tabId] = { title: "", items: [] };
    await saveTabsMedia();
    await updateBadge(tabId);
  } else if (changeInfo.title && tabsMedia[tabId]) {
    tabsMedia[tabId].title = changeInfo.title;
    await saveTabsMedia();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await ensureState();

    if (msg.type === "page_media" && sender.tab?.id >= 0) {
      const tabId = sender.tab.id;
      if (!tabsMedia[tabId]) {
        tabsMedia[tabId] = { title: msg.title || sender.tab.title || "", items: [] };
      } else if (msg.title) {
        tabsMedia[tabId].title = msg.title;
      }
      for (const m of msg.items || []) {
        await addMediaToTab(tabId, {
          id: crypto.randomUUID(),
          url: m.url,
          kind: m.kind || "direct",
          ext: m.ext || "mp4",
          label: m.label || "VIDEO",
          contentType: m.contentType || "",
          size: 0,
          headers: { Referer: sender.tab.url || "" },
          variants: [],
          childUrls: [],
          hasDrm: false,
          foundAt: Date.now(),
        });
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "get_state") {
      const tabId = msg.tabId;
      sendResponse({
        media: tabsMedia[tabId] || { title: "", items: [] },
        jobs,
      });
      return;
    }

    if (msg.type === "ping_host") {
      const res = await pingHost();
      sendResponse(res);
      return;
    }

    if (msg.type === "clear_tab") {
      const tabId = msg.tabId;
      if (tabsMedia[tabId]) {
        tabsMedia[tabId].items = [];
        await saveTabsMedia();
        await updateBadge(tabId);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "clear_finished_jobs") {
      for (const [id, job] of Object.entries(jobs)) {
        if (job.status === "done" || job.status === "error" || job.status === "cancelled") {
          delete jobs[id];
        }
      }
      await saveJobs();
      sendResponse({ ok: true, jobs });
      return;
    }

    if (msg.type === "start_download") {
      const jobId = crypto.randomUUID();
      const job = {
        id: jobId,
        filename: msg.filename || "video",
        ext: msg.ext || "mp4",
        url: msg.url,
        audioUrl: msg.audioUrl || "",
        kind: msg.kind || "direct",
        status: "queued",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        speed: "",
        outputPath: "",
        error: "",
        createdAt: Date.now(),
      };
      jobs[jobId] = job;
      await saveJobs();

      try {
        const port = ensureNativePort();
        port.postMessage({
          action: "download",
          job_id: jobId,
          url: msg.url,
          audio_url: msg.audioUrl || "",
          kind: msg.kind || "direct",
          ext: msg.ext || "mp4",
          filename: msg.filename || "video",
          headers: msg.headers || {},
        });
        sendResponse({ ok: true, job });
      } catch (e) {
        job.status = "error";
        job.error = e?.message || String(e);
        await saveJobs();
        sendResponse({ ok: false, error: job.error });
      }
      return;
    }

    if (msg.type === "cancel_download") {
      try {
        const port = ensureNativePort();
        port.postMessage({ action: "cancel", job_id: msg.jobId });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
      return;
    }

    if (msg.type === "reveal_file") {
      try {
        const port = ensureNativePort();
        port.postMessage({ action: "reveal", path: msg.path });
        setTimeout(() => maybeDisconnectNativePort(), 400);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
      return;
    }
  })();
  return true;
});

registerWebRequestListeners();
