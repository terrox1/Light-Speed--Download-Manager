// public/app.js
let currentCategory = "all";
let tasksCache = [];
const tableBody = document.getElementById("tasks-table-body");
const globalSpeedEl = document.getElementById("global-speed");
const globalThreadsEl = document.getElementById("global-threads");
const addModal = document.getElementById("add-modal");
const torrentFileInput = document.getElementById("modal-torrent-file");

// Settings Elements
const settingPathInput = document.getElementById("setting-download-path");
const btnBrowsePath = document.getElementById("btn-browse-path");
const settingThreadsInput = document.getElementById("setting-threads");
const settingCacheSelect = document.getElementById("setting-cache");
const settingNotifyCheckbox = document.getElementById("setting-notify");
const btnSaveSettings = document.getElementById("btn-save-settings");
const btnOpenDownloads = document.getElementById("btn-open-downloads");
let downloadDir = "";
let notifyOnComplete = true;
try {
  notifyOnComplete = localStorage.getItem("lsdm.notifyComplete") !== "0";
} catch {}
if (settingNotifyCheckbox) settingNotifyCheckbox.checked = notifyOnComplete;
settingNotifyCheckbox?.addEventListener("change", () => {
  notifyOnComplete = settingNotifyCheckbox.checked;
  try {
    localStorage.setItem("lsdm.notifyComplete", notifyOnComplete ? "1" : "0");
  } catch {}
});
btnOpenDownloads?.addEventListener("click", async () => {
  const target = settingPathInput?.value || downloadDir;
  if (!target) {
    toast("Download folder not loaded yet.", "info");
    return;
  }
  const opened = await window.electronAPI?.openPath?.(target);
  if (opened === false) toast(`Could not open folder: ${target}`, "error");
});

// --- UI preferences: theme, compact density, search & sort, speed cap ---
const THEMES = window.LSDM_THEMES || [
  { id: "neon", name: "Neon Abyss", color: "#22e8ff" },
  { id: "midnight", name: "Midnight Indigo", color: "#6d7cff" },
  { id: "emerald", name: "Emerald Terminal", color: "#35f2a1" },
  { id: "sunset", name: "Sunset Drive", color: "#ff9d5c" },
  { id: "cyberpunk", name: "Cyberpunk 2077", color: "#ff2bd6" },
  { id: "daylight", name: "Daylight Paper", color: "#0b74d1" },
];

function applyTheme(id) {
  if (!THEMES.some((t) => t.id === id)) id = "neon";
  document.documentElement.dataset.theme = id;
  document.documentElement.style.colorScheme = id === "daylight" ? "light" : "dark";
  try {
    localStorage.setItem("lsdm.theme", id);
  } catch {}
  document.querySelectorAll("#theme-swatches .theme-swatch").forEach((el) => {
    const active = el.dataset.theme === id;
    el.classList.toggle("active", active);
    el.setAttribute("aria-checked", active ? "true" : "false");
  });
  drawSpeedChart();
}

function initThemeSwatches() {
  const wrap = document.getElementById("theme-swatches");
  if (!wrap) return;
  wrap.innerHTML = "";
  THEMES.forEach((t) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "theme-swatch";
    btn.dataset.theme = t.id;
    btn.title = t.name;
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-label", t.name);
    btn.style.setProperty("--swatch", t.color);
    btn.innerHTML = `<span class="swatch-dot"></span><span class="swatch-label">${esc(t.name)}</span>`;
    btn.addEventListener("click", () => applyTheme(t.id));
    wrap.appendChild(btn);
  });
  applyTheme(document.documentElement.dataset.theme || "neon");
}

// Lightweight toast notifications — replaces blocking alert() for statuses.
function toast(message, type = "info", timeout = 3200) {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.textContent = String(message);
  stack.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 220);
  }, timeout);
}

let searchQuery = "";
let sortMode = "default";
let compactMode = false;

const searchInput = document.getElementById("download-search");
const sortSelect = document.getElementById("download-sort");
const speedLimitSelect = document.getElementById("speed-limit");
const compactToggle = document.getElementById("compact-toggle");

searchInput?.addEventListener("input", () => {
  searchQuery = searchInput.value.trim().toLowerCase();
  render();
});
sortSelect?.addEventListener("change", () => {
  sortMode = sortSelect.value || "default";
  render();
});
compactToggle?.addEventListener("change", () => {
  compactMode = compactToggle.checked;
  document.body.classList.toggle("compact-rows", compactMode);
  try {
    localStorage.setItem("lsdm.compact", compactMode ? "1" : "0");
  } catch {}
  render();
});
// Live speed sparkline (60 samples, updated on each server tick).
const speedHistory = new Array(60).fill(0);
const speedChart = document.getElementById("speed-chart");
function pushSpeedSample(bytesPerSec) {
  speedHistory.push(Math.max(0, Number(bytesPerSec) || 0));
  speedHistory.shift();
}
function drawSpeedChart() {
  if (!speedChart) return;
  const ctx = speedChart.getContext("2d");
  if (!ctx) return;
  const w = speedChart.width;
  const h = speedChart.height;
  ctx.clearRect(0, 0, w, h);
  const styles = getComputedStyle(document.documentElement);
  const accent = styles.getPropertyValue("--cyan").trim() || "#22e8ff";
  const peak = Math.max(...speedHistory, 1);
  // baseline
  ctx.globalAlpha = 0.18;
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h - 1);
  ctx.lineTo(w, h - 1);
  ctx.stroke();
  ctx.globalAlpha = 1;

  const step = w / (speedHistory.length - 1);
  const points = speedHistory.map((val, i) => {
    const ratio = val / peak;
    return [i * step, h - 2 - ratio * (h - 5)];
  });

  // soft area fill
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, accent + "66");
  grad.addColorStop(1, accent + "00");
  ctx.beginPath();
  ctx.moveTo(0, h - 1);
  points.forEach(([x, y]) => ctx.lineTo(x, y));
  ctx.lineTo(w, h - 1);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // line
  ctx.beginPath();
  points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = "round";
  ctx.stroke();
}
drawSpeedChart();
(function restoreUiPrefs() {
  try {
    compactMode = localStorage.getItem("lsdm.compact") === "1";
  } catch {}
  if (compactToggle) compactToggle.checked = compactMode;
  document.body.classList.toggle("compact-rows", compactMode);
  initThemeSwatches();
})();

async function applySpeedLimit(bytes) {
  try {
    const resp = await fetch("/api/speed-limit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: Number(bytes) || 0 }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.ok === false) {
      toast(body.error || `Could not set speed limit (HTTP ${resp.status})`, "error");
      return;
    }
    toast(Number(bytes) > 0 ? `Speed capped at ${formatBytes(Number(bytes))}/s` : "Speed limit removed — unlimited", "success");
  } catch (err) {
    toast(`Network error: ${err.message}`, "error");
  }
}
speedLimitSelect?.addEventListener("change", () =>
  applySpeedLimit(speedLimitSelect.value),
);

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = Math.abs(bytes);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  // Two decimals for sub-10 values (precise), one decimal otherwise (clean).
  const dp = v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toFixed(dp)} ${units[i]}`;
}

function esc(s) {
  return String(s || "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

// 1. WebSocket Live Stream
// Reconnect strategy: exponential backoff with jitter, capped so that a
// stuck server doesn't produce a barrage of timing-aligned retries (the
// classic dog-pile). After enough failures we also fire a fatal report to
// the main process so the user gets a notification + clear UI banner.
function playCompleteChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [[880, 0], [1318.5, 0.12]].forEach(([freq, offset]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.12, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.25);
    });
    setTimeout(() => ctx.close().catch(() => {}), 700);
  } catch {}
}

function notifyTaskCompleted(t) {
  const name = t.originalFileName || t.fileName || "Download";
  toast(`✓ Finished: ${name}`, "success", 4500);
  if (!notifyOnComplete) return;
  window.electronAPI?.showNotification?.("Download complete", name);
  playCompleteChime();
}

let completionStates = null; // task id -> last seen state (null until first snapshot)
function trackTaskTransitions(nextTasks) {
  if (completionStates) {
    for (const t of nextTasks) {
      const prev = completionStates.get(t.id);
      if (t.state === "complete" && prev && prev !== "complete") {
        notifyTaskCompleted(t);
      }
    }
  }
  completionStates = new Map(nextTasks.map((t) => [t.id, t.state]));
}

let wsBackoffMs = 0;
let wsFailureStreak = 0;
let fatalReported = false;
function connectWebSocket() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

  let opened = false;
  ws.onopen = () => {
    opened = true;
    wsBackoffMs = 0;
    wsFailureStreak = 0;
    fatalReported = false;
    delete document.body.dataset.serverDown;
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "TASKS_UPDATE") {
        const nextTasks = msg.tasks || [];
        trackTaskTransitions(nextTasks);
        tasksCache = nextTasks;
        render();
      }
    } catch (error) {
      console.error("Failed to parse WebSocket message:", error);
    }
  };

  ws.onclose = () => {
    if (opened) wsFailureStreak = 0;
    else wsFailureStreak++;
    // Exponential backoff: 1s, 2s, 4s, … up to 15s, plus +/- 500ms jitter so
    // a herd of clients doesn't all retry on the same tick.
    const base = Math.min(15000, 1000 * 2 ** Math.min(wsFailureStreak, 4));
    const delay = base + Math.floor(Math.random() * 1000) - 500;
    renderServerHealth(delay);
    if (wsFailureStreak >= 5) {
      document.body.dataset.serverDown = "true";
      if (!fatalReported) {
        fatalReported = true;
        // Loud once: tell main, keep retrying quietly in the background.
        window.electronAPI?.reportFatal?.(
          `Local server not responding after ${wsFailureStreak} attempts. Check the aria2 daemon and main process logs.`,
        );
      }
    }
    setTimeout(connectWebSocket, Math.max(500, delay));
  };

  ws.onerror = () => {
    // onclose fires immediately after; nothing else to do here
  };
}
connectWebSocket();

function renderServerHealth(_retryIn) {
  // Hook used by future fatal banner. Kept as a no-op for now since the
  // .serverDown attribute on <body> already drives styling.
}

// 2. Tab Navigation
document.querySelectorAll(".sidebar .nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document
      .querySelectorAll(".sidebar .nav-item")
      .forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const tab = btn.dataset.tab;
    currentCategory = tab;

    document
      .querySelectorAll(".tab-view")
      .forEach((v) => v.classList.remove("active"));
    if (tab === "extension")
      document.getElementById("view-extension").classList.add("active");
    else if (tab === "settings") {
      document.getElementById("view-settings").classList.add("active");
      loadSettings();
    } else {
      document.getElementById("view-downloads").classList.add("active");
      render();
    }
  });
});

// 3. Settings Logic (Folder Browse & Save)
async function loadSettings() {
  try {
    const res = await fetch("/api/settings");
    if (res.ok) {
      const config = await res.json();
      downloadDir = config.downloadDir || downloadDir;
      if (settingPathInput) settingPathInput.value = config.downloadDir;
      if (settingThreadsInput) settingThreadsInput.value = config.defaultSplit;
      if (settingCacheSelect) settingCacheSelect.value = config.diskCache;
      if (speedLimitSelect && config.speedLimit != null) {
        const val = String(config.speedLimit);
        const known = [...speedLimitSelect.options].some((o) => o.value === val);
        if (known) speedLimitSelect.value = val;
        else if (Number(config.speedLimit) > 0) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = `Limit: ${formatBytes(Number(config.speedLimit))}/s`;
          speedLimitSelect.appendChild(opt);
          speedLimitSelect.value = val;
        }
      }
    }
  } catch {}
}

btnBrowsePath?.addEventListener("click", async () => {
  const selectedPath = await window.electronAPI?.selectDirectory?.();
  if (selectedPath && settingPathInput) {
    settingPathInput.value = selectedPath;
  }
});

btnSaveSettings?.addEventListener("click", async () => {
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        downloadDir: settingPathInput.value,
        defaultSplit: Number(settingThreadsInput.value) || 16,
        diskCache: settingCacheSelect.value,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) {
      toast("Settings saved", "success");
    } else {
      // Surface the server's validation message (bad path, out-of-range threads…)
      toast(body.error || `Failed to save settings (HTTP ${res.status})`, "error");
    }
  } catch (err) {
    toast(`Could not save settings: ${err.message}`, "error");
  }
});
loadSettings();

// 4. Native Titlebar Controls
document
  .getElementById("win-min")
  ?.addEventListener("click", () => window.electronAPI?.minimizeWindow?.());

// Maximize glyph toggle: ▢ when windowed, ❐ when full-screen. Driven by
// the IPC event so OS-driven maximizes (Win+Up arrow, drag-to-top) sync up
// too — the renderer-only click was bound to the wrong glyph before.
const maxBtn = document.getElementById("win-max");
function setMaxGlyph(isMaximized) {
  if (!maxBtn) return;
  maxBtn.textContent = isMaximized ? "\u274F" : "\u25A2";
  maxBtn.title = isMaximized ? "Restore" : "Maximize";
  maxBtn.dataset.state = isMaximized ? "maximized" : "normal";
}
setMaxGlyph(false);
maxBtn?.addEventListener("click", () => window.electronAPI?.maximizeWindow?.());
window.electronAPI?.onMaximizedStateChanged?.((isMax) => setMaxGlyph(isMax));

document
  .getElementById("win-close")
  ?.addEventListener("click", () => window.electronAPI?.closeWindow?.());

// 4b. Toolbar batch actions (Resume All / Pause All / Clear Finished).
// Each button POSTs to its batch endpoint and updates the global toolbar
// stats on completion. Disabled while a request is in flight to prevent
// double-fires when users spam-click.
async function callBatch(endpoint, label, opts = {}) {
  const { btnId, action } = opts;
  const btn = btnId ? document.getElementById(btnId) : null;
  if (!btn) return;
  const restore = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span>⏳</span> ${label}…`;
  try {
    const r = await fetch(endpoint, { method: "POST" });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.ok === false) {
      toast(body.error || `${label} failed (HTTP ${r.status})`, "error");
    } else if (action === "clear-completed") {
      // Forces an immediate re-render so the table clears before the WS tick
      tasksCache = (tasksCache || []).filter(
        (t) =>
          t.state !== "complete" &&
          t.state !== "error" &&
          t.state !== "failed" &&
          t.state !== "cancelled" &&
          t.state !== "removed",
      );
      render();
    }
  } catch (err) {
    toast(`Network error: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.innerHTML = restore;
  }
}

document.getElementById("btn-resume-all")?.addEventListener("click", () =>
  callBatch("/api/all/resume", "Resume All", {
    btnId: "btn-resume-all",
    action: "resume",
  }),
);
document.getElementById("btn-pause-all")?.addEventListener("click", () =>
  callBatch("/api/all/pause", "Pause All", {
    btnId: "btn-pause-all",
    action: "pause",
  }),
);
document.getElementById("btn-clear-completed")?.addEventListener("click", () => {
  // Clear Finished drops rows from the list only — files on disk are kept.
  const finished = tasksCache.filter(
    (t) =>
      t.state === "complete" ||
      t.state === "error" ||
      t.state === "failed" ||
      t.state === "cancelled" ||
      t.state === "removed",
  ).length;
  if (finished === 0) {
    toast("Nothing to clear — no finished or failed downloads.", "info");
    return;
  }
  if (!confirm(`Remove ${finished} finished/failed entries from the list? (Files on disk are kept)`)) {
    return;
  }
  callBatch("/api/completed/clear", "Clear Finished", {
    btnId: "btn-clear-completed",
    action: "clear-completed",
  });
});

// 5. Add Modal Handlers
document.getElementById("btn-add-url")?.addEventListener("click", () => {
  addModal.classList.add("show");
  document.getElementById("modal-url").focus();
});

// Bonus: an explicit "Add from clipboard" button paths to the saved
// download:trigger-prompt IPC. Currently we let main.js' clipboard sniffer
// drive the prompt, but exposing a button is useful when the user has a
// URL they want to send and the auto-sniff didn't catch it (e.g. unusual
// extension).
const btnClip = document.getElementById("btn-clipboard-add");
btnClip?.addEventListener("click", async () => {
  try {
    const txt = (await navigator.clipboard.readText()).trim();
    if (!txt || (!/^https?:\/\//i.test(txt) && !txt.startsWith("magnet:?"))) {
      toast("Clipboard doesn't contain a URL or magnet link.", "info");
      return;
    }
    window.electronAPI?.triggerPrompt?.(txt);
  } catch (err) {
    toast(`Could not read clipboard: ${err.message}`, "error");
  }
});

let modalBusy = false;
const closeModal = () => {
  addModal.classList.remove("show");
  modalBusy = false;
  const startBtn = document.getElementById("modal-start");
  if (startBtn) startBtn.disabled = false;
  document.getElementById("modal-url").value = "";
  document.getElementById("modal-filename").value = "";
  if (torrentFileInput) torrentFileInput.value = "";
  const errEl = document.getElementById("modal-error");
  if (errEl) {
    errEl.textContent = "";
    errEl.classList.remove("show");
  }
};

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && addModal.classList.contains("show")) closeModal();
});
addModal?.addEventListener("click", (e) => {
  if (e.target === addModal) closeModal();
});

// Map server-side `reason` codes (returned by /api/download on failure) to
// friendly inline messages. Falls back to the raw server message when the
// reason is unknown. Keyed by the codes emitted in server.js.
const REASON_MESSAGES = {
  "invalid-url": "That doesn't look like a valid URL.",
  "not-google-drive": "That link isn't a Google Drive link.",
  "no-file-id": "Couldn't find a file ID in that Google Drive link.",
  "auth-required":
    'That Google Drive file needs sign-in. Ask the owner to share it as "Anyone with the link".',
  "quota-exceeded": "Google Drive download quota is full. Try again later.",
  private:
    'That Google Drive file is private. The owner must share it as "Anyone with the link".',
  network:
    "Network error talking to Google Drive. Check your connection and retry.",
  unknown: "Could not resolve that Google Drive link.",
};

function showModalError(message) {
  const errEl = document.getElementById("modal-error");
  if (errEl) {
    errEl.textContent = message;
    errEl.classList.add("show");
  } else {
    // Fallback for older markup that doesn't have the error element
    alert(message);
  }
}

document.getElementById("modal-close")?.addEventListener("click", closeModal);
document.getElementById("modal-cancel")?.addEventListener("click", closeModal);

document.getElementById("modal-start")?.addEventListener("click", async () => {
  if (modalBusy) return;
  const urlText = document.getElementById("modal-url").value.trim();
  const fileName = document.getElementById("modal-filename").value.trim();
  const split = Number(document.getElementById("modal-split").value) || 16;
  const startBtn = document.getElementById("modal-start");

  const setBusy = (busy) => {
    modalBusy = busy;
    if (startBtn) startBtn.disabled = busy;
  };

  if (torrentFileInput?.files.length > 0) {
    const file = torrentFileInput.files[0];
    setBusy(true);
    const reader = new FileReader();
    reader.onload = async () => {
      const base64 = String(reader.result || "").split(",")[1];
      try {
        const resp = await fetch("/api/torrent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ torrentBase64: base64, fileName: file.name }),
        });
        if (!resp.ok) {
          const body = await resp.json().catch(() => ({}));
          showModalError(body.error || "Failed to add torrent.");
          setBusy(false);
          return;
        }
        closeModal();
        window.electronAPI?.showNotification?.("Torrent started", file.name);
      } catch (err) {
        showModalError(`Network error: ${err.message}`);
        setBusy(false);
      }
    };
    reader.onerror = () => {
      showModalError("Could not read the .torrent file.");
      setBusy(false);
    };
    reader.readAsDataURL(file);
    return;
  }

  const urls = urlText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (urls.length > 0) {
    setBusy(true);
    let added = 0;
    let existing = 0;
    const failures = [];
    try {
      for (const url of urls) {
        const resp = await fetch("/api/download", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url,
            fileName: urls.length === 1 ? fileName : "",
            split,
            maxConnectionPerServer: split,
          }),
        });
        const body = await resp.json().catch(() => ({}));
        if (resp.status === 409 && body.existingId) {
          existing++;
        } else if (!resp.ok || body.ok === false) {
          // Use reason-keyed message when present, otherwise fall back to the
          // raw server error string.
          const reason = body.reason || "unknown";
          const message =
            (reason !== "unknown" && REASON_MESSAGES[reason]) ||
            body.error ||
            `Server returned HTTP ${resp.status}`;
          failures.push(`${url.slice(0, 60)}: ${message}`);
        } else {
          added++;
        }
      }

      if (added === 0 && existing === 0) {
        showModalError(failures[0] || "Could not add downloads.");
        setBusy(false);
        return;
      }
      closeModal();
      if (urls.length === 1) {
        window.electronAPI?.showNotification?.(
          "Download started",
          fileName || urls[0],
        );
        toast(existing ? "Already downloading that URL" : "Download started", "success");
      } else {
        const parts = [`${added} started`];
        if (existing) parts.push(`${existing} already active`);
        if (failures.length) parts.push(`${failures.length} failed`);
        toast(`Batch add: ${parts.join(" · ")}`, failures.length ? "info" : "success", 4200);
        if (failures.length) console.warn("[LSDM] batch add failures:", failures);
      }
    } catch (err) {
      showModalError(`Network error: ${err.message}`);
      setBusy(false);
    }
    return;
  }

  showModalError("Please enter a URL or choose a .torrent file.");
});

let pendingMarqueeRaf = null;

// 6. Dynamic Table Render Pipeline
// Speed/glitch fix: instead of rebuilding the entire DOM (and re-attaching all
// listeners) on every WebSocket tick (~400ms), we reuse existing row elements
// and only patch changed fields. Rows are keyed by task id.
const rowElements = new Map(); // taskId -> { row, refs }

function buildRow(t) {
  const row = document.createElement("div");
  row.className = "task-row-item";
  row.dataset.taskId = t.id;
  // data-overflow toggles the marquee animation. It's set in app.js by
  // measuring the rendered widths against the wrapper width; here it's
  // "unknown" so the first measurement pass can flip it cleanly.
  row.dataset.overflowMeasured = "false";
  row.innerHTML = `
    <!-- Top Row -->
    <div class="card-top-line">
      <div class="marquee-wrapper" title="">
        <span class="marquee-content"></span>
      </div>
      <span class="task-badge-pill" title=""></span>
    </div>

    <!-- Bottom Row -->
    <div class="card-bottom-line">
      <div class="metric-pct"></div>
      <div class="metric-size"></div>
      <div class="progress-container">
        <div class="progress-strip"><div class="progress-fill"></div></div>
        <div class="segment-mini-row"></div>
      </div>
      <div class="metric-speed"></div>
      <div class="metric-conns"></div>
      <div class="action-buttons"></div>
    </div>
  `;
  return {
    row,
    marquee: row.querySelector(".marquee-content"),
    wrapper: row.querySelector(".marquee-wrapper"),
    badge: row.querySelector(".task-badge-pill"),
    pct: row.querySelector(".metric-pct"),
    size: row.querySelector(".metric-size"),
    fill: row.querySelector(".progress-fill"),
    segments: row.querySelector(".segment-mini-row"),
    speed: row.querySelector(".metric-speed"),
    conns: row.querySelector(".metric-conns"),
    actions: row.querySelector(".action-buttons"),
  };
}

function formatEta(seconds) {
  if (!seconds || seconds <= 0 || !isFinite(seconds)) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// Delegated click handling — attached ONCE, survives re-renders
tableBody.addEventListener("click", async (e) => {
  const btn = e.target.closest(
    "button[data-action], button.btn-cancel-task, button.btn-copy-url, button.btn-open-folder",
  );
  if (!btn) return;
  const id = btn.dataset.id;
  const isRemoveOnly = btn.dataset.removeOnly === "true";
  if (btn.classList.contains("btn-copy-url")) {
    const task = tasksCache.find((t) => t.id === id);
    const link = task?.url || task?.magnetUri || "";
    if (!link) {
      toast("No source link stored for this task.", "info");
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      toast("Download link copied to clipboard", "success");
    } catch (err) {
      toast(`Clipboard unavailable: ${err.message}`, "error");
    }
    return;
  }
  if (btn.classList.contains("btn-open-folder")) {
    if (!downloadDir) await loadSettings();
    if (!downloadDir) {
      toast("Download folder not loaded yet.", "info");
      return;
    }
    const opened = await window.electronAPI?.openPath?.(downloadDir);
    if (opened === false) toast(`Could not open folder: ${downloadDir}`, "error");
    else if (opened === undefined) toast(`Folder: ${downloadDir}`, "info");
    return;
  }
  if (btn.classList.contains("btn-cancel-task")) {
    const promptText = isRemoveOnly
      ? "Remove this finished entry from the list? (The file on disk is kept)"
      : "Cancel download and remove partial files from disk?";
    if (!confirm(promptText)) return;
  }
  const action = btn.classList.contains("btn-cancel-task")
    ? "cancel"
    : btn.dataset.action;
  try {
    const resp = await fetch(`/api/task/${id}/${action}`, { method: "POST" });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.ok === false) {
      toast(body.error || `Action failed (HTTP ${resp.status})`, "error");
    }
  } catch (err) {
    toast(`Network error: ${err.message}`, "error");
  }
});

function render() {
  const tasks = tasksCache;
  let totalSpeed = 0;
  let totalConnections = 0;
  let counts = { all: tasks.length, downloading: 0, completed: 0, torrents: 0 };
  // "Live" = a task that's actively consuming bandwidth right now. Paused,
  // errored, or completed tasks contribute 0 to the connections total so
  // the toolbar stat reflects real system activity, not stale state.
  const LIVE_STATES = new Set(["active", "downloading", "managed-by-aria2"]);
  const TERMINAL_STATES = new Set(["complete", "error", "failed", "cancelled", "removed"]);

  tasks.forEach((t) => {
    // Only sum speed from live tasks so a paused-then-resumed torrent with
    // a stale speed=0 entry doesn't drag the global meter down.
    if (LIVE_STATES.has(t.state)) totalSpeed += t.speed || 0;
    if (LIVE_STATES.has(t.state)) totalConnections += t.connections || 0;
    if (t.state === "complete") counts.completed++;
    else if (!TERMINAL_STATES.has(t.state)) counts.downloading++;
    if (
      t.isTorrent ||
      t.url?.startsWith("magnet:") ||
      t.url?.endsWith(".torrent")
    )
      counts.torrents++;
  });

  document.getElementById("badge-all").textContent = counts.all;
  document.getElementById("badge-downloading").textContent = counts.downloading;
  document.getElementById("badge-completed").textContent = counts.completed;
  document.getElementById("badge-torrents").textContent = counts.torrents;
  globalSpeedEl.textContent = `${formatBytes(totalSpeed)}/s`;
  globalThreadsEl.textContent = totalConnections;

  let filtered = tasks;
  if (currentCategory === "downloading")
    filtered = tasks.filter((t) => !TERMINAL_STATES.has(t.state));
  else if (currentCategory === "completed")
    filtered = tasks.filter((t) => t.state === "complete");
  else if (currentCategory === "torrents")
    filtered = tasks.filter((t) => t.isTorrent || t.url?.startsWith("magnet:"));
  else if (currentCategory === "videos")
    filtered = tasks.filter((t) =>
      /\.(mp4|mkv|ts|m3u8|webm)$/i.test(t.fileName) || t.isHls,
    );
  else if (currentCategory === "compressed")
    filtered = tasks.filter((t) => /\.(zip|rar|7z|tar|iso)$/i.test(t.fileName));
  else if (currentCategory === "programs")
    filtered = tasks.filter((t) => /\.(exe|msi|apk|dmg)$/i.test(t.fileName));

  if (searchQuery) {
    filtered = filtered.filter((t) =>
      `${t.originalFileName || t.fileName || ""} ${t.url || ""} ${t.state || ""}`
        .toLowerCase()
        .includes(searchQuery),
    );
  }

  if (sortMode !== "default") {
    filtered = [...filtered].sort((a, b) => {
      switch (sortMode) {
        case "name":
          return String(a.originalFileName || a.fileName || "").localeCompare(
            String(b.originalFileName || b.fileName || ""),
          );
        case "progress":
          return (b.progress || 0) - (a.progress || 0);
        case "speed":
          return (b.speed || 0) - (a.speed || 0);
        case "size":
          return (b.total || 0) - (a.total || 0);
        case "status":
          return String(a.state || "").localeCompare(String(b.state || ""));
        default:
          return 0;
      }
    });
  }

  // Record this tick on the global speed sparkline.
  pushSpeedSample(totalSpeed);
  drawSpeedChart();

  // Remove rows for tasks no longer visible + any stale empty-message node
  const visibleIds = new Set(filtered.map((t) => t.id));
  for (const [id, refs] of rowElements) {
    if (!visibleIds.has(id)) {
      refs.row.remove();
      rowElements.delete(id);
    }
  }
  const emptyPlaceholder = tableBody.querySelector(".empty-state-placeholder");

  if (filtered.length === 0) {
    if (!emptyPlaceholder) {
      tableBody.insertAdjacentHTML(
        "beforeend",
        `<div class="empty-state-placeholder" style="text-align:center; padding:30px; color:#526080;">${
          searchQuery ? "No downloads match your search." : "No downloads in this category."
        }</div>`,
      );
    } else if (searchQuery && !emptyPlaceholder.textContent.includes("search")) {
      emptyPlaceholder.textContent = "No downloads match your search.";
    } else if (!searchQuery && emptyPlaceholder.textContent.includes("search")) {
      emptyPlaceholder.textContent = "No downloads in this category.";
    }
    return;
  }
  if (emptyPlaceholder) emptyPlaceholder.remove();

  filtered.forEach((t) => {
    const progress = Math.min(100, Math.max(0, t.progress || 0));
    const splitCount = Math.max(1, Number(t.split) || 16);
    const isPaused = t.state === "paused";
    const isFinished = t.state === "complete";
    const displayName = t.originalFileName || t.fileName || "downloaded.file";
    const isError = t.state === "error" || t.state === "failed";
    const engineType =
      t.isHls || t.backend === "HLS Engine"
        ? "HLS Stream"
        : t.isGDrive || t.backend === "GDrive Engine"
          ? "Google Drive"
          : t.isTorrent
            ? "BitTorrent · aria2"
            : t.backend === "aria2"
              ? "HTTP · aria2"
              : "Direct";

    let refs = rowElements.get(t.id);
    if (!refs) {
      refs = buildRow(t);
      rowElements.set(t.id, refs);
      tableBody.appendChild(refs.row);
    }

    // Patch fields in place — no innerHTML rebuild, no listener churn
    const nameText = `${t.isTorrent ? "🧲 " : t.isHls ? "🎬 " : ""}${displayName}`;
    // fileNameRevision lets the server nudge the renderer when torrent
    // metadata has resolved and the placeholder name should be replaced
    // (and similarly when a server-supplied filename overrides our basename).
    const rev = String(t.fileNameRevision ?? 0);
    if (refs.marquee.textContent !== nameText || refs.row.dataset.nameRev !== rev) {
      refs.marquee.textContent = nameText;
      refs.wrapper.title = displayName;
      refs.row.dataset.nameRev = rev;
      // Invalidate the cached overflow measurement so the next render pass
      // re-measures the new name against the wrapper.
      refs.row.dataset.overflowMeasured = "false";
    }

    const badgeText = isError
      ? `⚠️ ${t.error || "Failed"}`
      : `${t.state || "active"} · ${engineType}`;
    // ETA shown right before the state badge (e.g. "1h 11m left")
    const etaText = !isError && !isFinished ? formatEta(t.eta) : null;
    // Seeder count for torrents — SD:0 explains zero speed instantly
    const seedText = t.isTorrent ? `SD:${t.seeders ?? 0}` : null;
    const badgeBits = [etaText ? `${etaText} left` : null, seedText, badgeText]
      .filter(Boolean)
      .join(" · ");
    const fullBadgeText = badgeBits;
    if (refs.badge.textContent !== fullBadgeText) {
      refs.badge.textContent = fullBadgeText;
      refs.badge.title = t.error || "";
      refs.badge.className = isError
        ? "task-badge-pill error"
        : "task-badge-pill";
    }
    const rowClass = "task-row-item" + (isError ? " error-card" : "");
    if (refs.row.className !== rowClass) refs.row.className = rowClass;

    const pctText = `${progress}%`;
    if (refs.pct.textContent !== pctText) refs.pct.textContent = pctText;
    const sizeText = `${formatBytes(t.downloaded || 0)} / ${t.total ? formatBytes(t.total) : "Unknown"}`;
    if (refs.size.textContent !== sizeText) refs.size.textContent = sizeText;
    const widthText = `${progress}%`;
    if (refs.fill.style.width !== widthText) refs.fill.style.width = widthText;
    const fillClass = `progress-fill${isError ? " error-fill" : ""}`;
    if (refs.fill.className !== fillClass) refs.fill.className = fillClass;

    // Rebuild segment bars only when split count changes (cap visual segments;
    // prompt-added torrents report split=150 which would create 150 nodes/row).
    const visualSegments = Math.min(splitCount, 32);
    if (Number(refs.segments.dataset.count) !== visualSegments) {
      refs.segments.dataset.count = String(visualSegments);
      refs.segments.innerHTML = "";
      for (let i = 0; i < visualSegments; i++) {
        const seg = document.createElement("div");
        seg.className = "segment-mini";
        refs.segments.appendChild(seg);
      }
    }
    const filledCount = Math.round((progress / 100) * visualSegments);
    Array.from(refs.segments.children).forEach((seg, i) => {
      const on = i < filledCount;
      if (seg.classList.contains("filled") !== on) seg.classList.toggle("filled", on);
    });

    const speedText = isError
      ? "--"
      : t.speed
        ? formatBytes(t.speed) + "/s"
        : "-- B/s";
    if (refs.speed.textContent !== speedText)
      refs.speed.textContent = speedText;

    const connsText = `${isError ? "0" : t.connections || (isPaused ? 0 : t.isTorrent ? 0 : splitCount)} ${t.isTorrent ? "peers" : "conns"}${!t.isTorrent && t.rangeSupported === false && !isError ? "\u26a0\ufe0f" : ""}`;
    if (refs.conns.textContent !== connsText) {
      refs.conns.textContent = connsText;
      // Explain WHY splitting isn't multiplying speed on this host
      refs.conns.title =
        t.rangeSupported === false
          ? "This server does not support Range requests. It caps ALL connections to a single stream, so 16 connections share one pipe instead of adding up."
          : "";
    }

    // Rebuild action buttons only when state/identity changes
    const actionsKey = `${t.id}|${isFinished}|${isError}|${isPaused}`;
    if (refs.actions.dataset.key !== actionsKey) {
      refs.actions.dataset.key = actionsKey;
      refs.actions.innerHTML = "";
      if (!isFinished && !isError) {
        refs.actions.innerHTML = `
          <button class="btn-action-icon btn-toggle-task" data-id="${esc(t.id)}" data-action="${isPaused ? "resume" : "pause"}" title="${isPaused ? "Resume" : "Pause"}">
            ${isPaused ? "▶" : "⏸"}
          </button>`;
      } else if (isError) {
        refs.actions.innerHTML = `
          <button class="btn-action-icon btn-toggle-task" data-id="${esc(t.id)}" data-action="resume" title="Retry">🔄</button>`;
      } else if (isFinished) {
        refs.actions.innerHTML = `
          <button class="btn-action-icon btn-open-folder" data-id="${esc(t.id)}" title="Open downloads folder">📂</button>`;
      }
      refs.actions.insertAdjacentHTML(
        "beforeend",
        `<button class="btn-action-icon btn-copy-url" data-id="${esc(t.id)}" title="Copy source link">🔗</button>`,
      );
      const removeOnly = isFinished || isError;
      refs.actions.insertAdjacentHTML(
        "beforeend",
        `<button class="btn-action-icon danger btn-cancel-task" data-id="${esc(t.id)}" data-remove-only="${removeOnly}" title="${removeOnly ? "Remove from list" : "Cancel & Delete Partial File"}">${removeOnly ? "✖" : "🗑"}</button>`,
      );
    }
  });

  // Measure marquee overflow once per text/badge change. Coalesce rAFs so
  // multiple WS frames arriving before paint don't queue duplicate passes.
  if (!pendingMarqueeRaf) {
    pendingMarqueeRaf = requestAnimationFrame(() => {
      pendingMarqueeRaf = null;
      for (const t of tasksCache) {
        const refs = rowElements.get(t.id);
        if (!refs || refs.row.dataset.overflowMeasured === "true") continue;
        const wrapperW = refs.wrapper.clientWidth;
        const contentW = refs.marquee.scrollWidth;
        const overflow = contentW > wrapperW + 4;
        refs.wrapper.dataset.overflow = overflow ? "true" : "false";
        if (overflow) {
          // Stop a touch before the wrapper's right edge so the fade mask
          // doesn't reveal the trailing characters.
          refs.marquee.style.setProperty(
            "--marquee-shift",
            `${-(contentW - wrapperW) + 8}px`,
          );
        } else {
          refs.marquee.style.setProperty("--marquee-shift", "0px");
        }
        refs.row.dataset.overflowMeasured = "true";
      }
    });
  }
}
