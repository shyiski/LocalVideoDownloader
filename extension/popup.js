let activeTabId = null;
let pageTitle = "";
let hostReady = false;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function sanitizeBaseName(name) {
  return (name || "video")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100) || "video";
}

function renderMedia(items) {
  const container = document.getElementById("media-list");
  const countEl = document.getElementById("media-count");
  countEl.textContent = String(items.length);

  if (!items.length) {
    container.className = "list empty";
    container.textContent = "No streams detected yet. Start playing a video on the page.";
    return;
  }

  container.className = "list";
  container.replaceChildren();

  for (const item of items) {
    const card = document.createElement("div");
    card.className = "card";

    const top = document.createElement("div");
    top.className = "card-top";

    const badges = document.createElement("div");
    badges.style.display = "flex";
    badges.style.gap = "5px";
    badges.style.alignItems = "center";

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = item.label || item.kind.toUpperCase();
    badges.appendChild(badge);

    if (item.hasDrm) {
      const drmBadge = document.createElement("span");
      drmBadge.className = "badge badge-drm";
      drmBadge.textContent = "DRM";
      badges.appendChild(drmBadge);
    }

    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = [item.contentType, formatBytes(item.size)].filter(Boolean).join(" • ");

    top.append(badges, meta);

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "name-input";
    nameInput.value = sanitizeBaseName(pageTitle || "video");
    nameInput.title = "File name (without extension)";

    let variantSelect = null;
    if (Array.isArray(item.variants) && item.variants.length > 0) {
      variantSelect = document.createElement("select");
      variantSelect.className = "variant-select";
      const autoOpt = document.createElement("option");
      autoOpt.value = item.url;
      autoOpt.dataset.audioUrl = "";
      autoOpt.textContent = `Auto / Master playlist (${item.variants.length} variants)`;
      variantSelect.appendChild(autoOpt);
      for (const v of item.variants) {
        const opt = document.createElement("option");
        opt.value = v.url;
        opt.dataset.audioUrl = v.audioUrl || "";
        opt.textContent = v.label;
        variantSelect.appendChild(opt);
      }
      variantSelect.selectedIndex = 1;
    }

    const urlLine = document.createElement("div");
    urlLine.className = "url-line";
    urlLine.textContent = item.url;
    urlLine.title = item.url;

    const actions = document.createElement("div");
    actions.className = "actions";

    const dlBtn = document.createElement("button");
    dlBtn.className = "btn-primary";
    dlBtn.textContent = item.hasDrm ? "DRM not supported" : "Download";
    dlBtn.disabled = !hostReady || item.hasDrm;
    dlBtn.addEventListener("click", async () => {
      const selectedOpt = variantSelect ? variantSelect.selectedOptions[0] : null;
      const chosenUrl = selectedOpt ? selectedOpt.value : item.url;
      const audioUrl = selectedOpt ? (selectedOpt.dataset.audioUrl || "") : "";
      const filename = sanitizeBaseName(nameInput.value);
      dlBtn.disabled = true;
      dlBtn.textContent = "Starting...";
      const res = await chrome.runtime.sendMessage({
        type: "start_download",
        url: chosenUrl,
        audioUrl,
        kind: item.kind,
        ext: item.ext || "mp4",
        filename,
        headers: item.headers || {},
      });
      dlBtn.textContent = res?.ok ? "Queued" : "Error";
      await refreshState();
    });

    const copyBtn = document.createElement("button");
    copyBtn.className = "btn-ghost";
    copyBtn.textContent = "URL";
    copyBtn.title = "Copy stream URL";
    copyBtn.addEventListener("click", async () => {
      const chosenUrl = variantSelect ? variantSelect.value : item.url;
      await navigator.clipboard.writeText(chosenUrl);
      copyBtn.textContent = "Copied";
      setTimeout(() => { copyBtn.textContent = "URL"; }, 1200);
    });

    actions.append(dlBtn, copyBtn);
    card.append(top, nameInput);
    if (variantSelect) card.appendChild(variantSelect);
    card.append(urlLine, actions);
    container.appendChild(card);
  }
}

function renderJobs(jobsObj) {
  const section = document.getElementById("jobs-section");
  const list = document.getElementById("jobs-list");
  const entries = Object.values(jobsObj || {}).sort((a, b) => b.createdAt - a.createdAt);

  if (!entries.length) {
    section.classList.add("hidden");
    return;
  }

  section.classList.remove("hidden");
  list.replaceChildren();

  for (const job of entries) {
    const card = document.createElement("div");
    card.className = "card";

    const top = document.createElement("div");
    top.className = "card-top";

    const title = document.createElement("div");
    title.style.fontWeight = "600";
    title.style.overflow = "hidden";
    title.style.textOverflow = "ellipsis";
    title.style.whiteSpace = "nowrap";
    title.textContent = `${job.filename}.${job.ext}`;

    const status = document.createElement("span");
    status.className = "meta";
    if (job.status === "done") {
      status.textContent = `Done • ${formatBytes(job.downloadedBytes)}`;
    } else if (job.status === "error") {
      status.textContent = "Error";
      status.style.color = "#f87171";
    } else if (job.status === "cancelled") {
      status.textContent = "Cancelled";
    } else {
      const pct = Math.max(0, Math.min(100, Math.round(job.percent || 0)));
      const sizeStr = formatBytes(job.downloadedBytes);
      status.textContent = [
        job.status === "muxing" ? "Muxing..." : `${pct}%`,
        sizeStr,
        job.speed || "",
      ].filter(Boolean).join(" • ");
    }

    top.append(title, status);

    const bar = document.createElement("div");
    bar.className = "progress-bar";
    const fill = document.createElement("div");
    fill.className = "progress-fill" + (job.status === "done" ? " done" : job.status === "error" ? " err" : "");
    fill.style.width = `${job.status === "done" ? 100 : Math.max(4, Math.round(job.percent || 0))}%`;
    bar.appendChild(fill);

    card.append(top, bar);

    if (job.error) {
      const errLine = document.createElement("div");
      errLine.className = "meta";
      errLine.style.color = "#fca5a5";
      errLine.textContent = job.error;
      card.appendChild(errLine);
    }

    const actions = document.createElement("div");
    actions.className = "actions";
    if (job.status === "queued" || job.status === "downloading" || job.status === "muxing") {
      const cancelBtn = document.createElement("button");
      cancelBtn.className = "btn-ghost";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "cancel_download", jobId: job.id });
      });
      actions.appendChild(cancelBtn);
    } else if (job.status === "done" && job.outputPath) {
      const revealBtn = document.createElement("button");
      revealBtn.className = "btn-ghost";
      revealBtn.textContent = "Show in Folder";
      revealBtn.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "reveal_file", path: job.outputPath });
      });
      actions.appendChild(revealBtn);
    }

    if (actions.childElementCount > 0) {
      card.appendChild(actions);
    }

    list.appendChild(card);
  }
}

async function refreshState() {
  if (activeTabId === null) return;
  const res = await chrome.runtime.sendMessage({ type: "get_state", tabId: activeTabId });
  if (!res) return;
  if (res.media?.title) pageTitle = res.media.title;
  renderMedia(res.media?.items || []);
  renderJobs(res.jobs || {});
}

async function checkHost() {
  const statusEl = document.getElementById("host-status");
  const warnEl = document.getElementById("host-warning");
  const res = await chrome.runtime.sendMessage({ type: "ping_host" });
  if (res?.ok) {
    hostReady = true;
    statusEl.className = "status-pill status-ok";
    statusEl.textContent = `Local host ready • ${res.ffmpeg_version || "ffmpeg"}`;
    warnEl.classList.add("hidden");
  } else {
    hostReady = false;
    statusEl.className = "status-pill status-err";
    statusEl.textContent = "Local host not found";
    warnEl.classList.remove("hidden");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  pageTitle = tab?.title || "";

  document.getElementById("btn-clear").addEventListener("click", async () => {
    if (activeTabId === null) return;
    await chrome.runtime.sendMessage({ type: "clear_tab", tabId: activeTabId });
    await refreshState();
  });

  document.getElementById("btn-clear-jobs").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "clear_finished_jobs" });
    await refreshState();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "media_updated" && msg.tabId === activeTabId) {
      refreshState();
    } else if (msg.type === "jobs_updated") {
      renderJobs(msg.jobs);
    }
  });

  await checkHost();
  await refreshState();
});
