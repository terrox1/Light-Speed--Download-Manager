// server.js
const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");
const { openUniqueFile } = require("./lib/files");
const {
  assertPublicHttpUrl,
  fetchPublicUrl,
  isAllowedOrigin,
  readBodyLimited,
  redactAriaOptions,
  validateHttpUrl,
} = require("./lib/security");
// Available when running inside the Electron main process (packaged app only).
// Guarded require so `node server.js` in dev still works without Electron.
let electronApp = null;
try { electronApp = require("electron").app; } catch {}

// Standalone-mode guard: outside Electron we need to (a) spawn aria2 ourselves
// so the user can run `node server.js` (or `npm run server`) and have it just
// work, and (b) generate a random RPC secret instead of relying on the
// Electron main to set ARIA2_SECRET. We only do this if aria2 isn't already
// reachable on 6800 — if it's alive we just talk to it.
const STANDALONE = !electronApp;
if (STANDALONE) {
  (async () => {
    try {
      const response = await fetch("http://127.0.0.1:6800/jsonrpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: "lsdm-boot", method: "aria2.getVersion",
        }),
        signal: AbortSignal.timeout(800),
      });
      const payload = await response.json().catch(() => null);
      // A listening HTTP service is not necessarily healthy aria2. Require a
      // successful JSON-RPC result so auth errors cannot suppress startup.
      if (!response.ok || !payload?.result?.version) {
        throw new Error("aria2 RPC health check failed");
      }
      console.log("[lsdm] aria2 already running on port 6800 \u2014 not respawning.");
    } catch {
      spawnAriaForStandalone();
    }
  })();
}

function spawnAriaForStandalone() {
  const candidates = [
    path.resolve(__dirname, "tools"),
  ];
  let ariaPath = null;
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch {}
      for (const e of entries) {
        const full = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(full);
        // Windows ships aria2c.exe; Linux/macOS runs a bare `aria2c`.
        else if (/^aria2c(\.exe)?$/i.test(e.name)) { ariaPath = full; break; }
      }
      if (ariaPath) break;
    }
    if (ariaPath) break;
  }
  // Linux/macOS fallback: use an `aria2c` already on PATH (distro package).
  if (!ariaPath && process.platform !== "win32") {
    try {
      const resolved = execFileSync("sh", ["-c", "command -v aria2c"], {
        encoding: "utf8",
      }).trim();
      if (resolved) ariaPath = resolved;
    } catch {}
  }
  if (!ariaPath) {
    console.warn(
      "[lsdm] aria2c not found in tools/ or PATH — downloads via aria2 will fail. " +
        "Windows: run tools/install-aria2.ps1. " +
        "Debian/Ubuntu: `sudo apt install aria2`. macOS: `brew install aria2`.",
    );
    return;
  }
  const secret = crypto.randomBytes(16).toString("hex");
  process.env.ARIA2_SECRET = secret;
  // Session/metadata live in the writable app root (NOT next to a system
  // binary in /usr/bin, which would be read-only).
  const sessionPath = path.join(appRoot, "aria2.session");
  const spawnOpts = { cwd: __dirname, stdio: "ignore" };
  if (process.platform === "win32") spawnOpts.windowsHide = true;
  const proc = spawn(ariaPath, [
    "--enable-rpc=true",
    "--rpc-listen-all=false",
    "--rpc-allow-origin-all=true",
    "--rpc-listen-port=6800",
    "--rpc-secret=" + secret,
    "--max-concurrent-downloads=16",
    "--save-session=" + sessionPath,
    "--save-session-interval=30",
    "--bt-max-peers=200",
    "--seed-time=0",
  ], spawnOpts);
  proc.on("exit", (code) => console.warn(`[lsdm] aria2 exited (code ${code}); restart it manually.`));
  console.log("[lsdm] spawned standalone aria2 at", ariaPath);
}

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const port = Number(process.env.PORT) || 3000;
server.on("upgrade", (request, socket, head) => {
  let pathname = "";
  try {
    pathname = new URL(request.url, `http://${request.headers.host || "127.0.0.1"}`).pathname;
  } catch {}
  if (pathname !== "/ws" || !isAllowedOrigin(request.headers.origin, port)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (webSocket) => {
    wss.emit("connection", webSocket, request);
  });
});
// Packaging-aware paths: inside an electron-builder asar archive __dirname is
// read-only (app.asar/...). Downloads, config.json and logs MUST live in the
// per-user appData dir instead. In dev (or plain `node server.js`) keep using
// the project folder as before.
// Priority order for fallback when Electron is silent/unavailable:
//   1. userData via electronApp.getPath('userData')      (packaged w/ Electron)
//   2. %LOCALAPPDATA%\LSDM                                (Windows per-user)
//   3. %APPDATA%\LSDM                                     (roaming profile)
//   4. os.tmpdir()/LSDM                                   (last-resort, always writable)
function resolveWritableAppRoot() {
  if (process.env.LSDM_DATA_DIR) {
    const root = path.resolve(process.env.LSDM_DATA_DIR);
    fs.mkdirSync(root, { recursive: true });
    return root;
  }
  if (process.defaultApp || !__dirname.includes("app.asar")) return __dirname;
  try {
    return electronApp.getPath("userData");
  } catch {}
  const candidates = [
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
  ].filter(Boolean);
  for (const base of candidates) {
    const dir = path.join(base, "LSDM");
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, ".lsdm-write-probe");
      fs.writeFileSync(probe, "ok");
      fs.unlinkSync(probe);
      return dir;
    } catch {}
  }
  // Always succeeds: os.tmpdir() is per-user and writable
  const tmp = path.join(os.tmpdir(), "LSDM");
  try { fs.mkdirSync(tmp, { recursive: true }); } catch {}
  return tmp;
}
const appRoot = resolveWritableAppRoot();
if (!appRoot) {
  // This branch is unreachable (os.tmpdir is always writable), but the
  // early-exit keeps the linter happy and protects against future refactors
  // that remove a fallback tier without updating tests.
  console.error("[LSDM] FATAL: could not resolve a writable app root");
  process.exit(1);
}
const configPath = path.resolve(appRoot, "config.json");

// Load or initialize settings
let appConfig = {
  downloadDir: path.resolve(appRoot, "downloads"),
  defaultSplit: 16,
  diskCache: "128M",
  // Global aria2 download cap in bytes/sec. 0 = unlimited.
  speedLimit: 0,
  // Per-host throttle. Home users with one or two real servers typically
  // hit residential NAT limits at ~256 concurrent sockets; this lets them
  // set a ceiling per hostname so a single slow host can't starve everything
  // else. Maps hostname -> integer (1..64). Empty by default.
  perHostMaxConnections: {},
};
if (fs.existsSync(configPath)) {
  try {
    Object.assign(appConfig, JSON.parse(fs.readFileSync(configPath, "utf8")));
  } catch {}
}
if (!fs.existsSync(appConfig.downloadDir))
  fs.mkdirSync(appConfig.downloadDir, { recursive: true });

// Map preserves insertion order, has faster iteration for the polling loop,
// and avoids the V8 polymorphic-hashmap penalty when we add/remove many keys.
// The WebSocket payload still emits a plain object array — Map.values()
// produces an iterator we spread into an array on broadcast.
const tasks = new Map();

function requestBody(req) {
  return req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body
    : {};
}

const TERMINAL_STATES = new Set(["complete", "error", "failed", "cancelled", "removed"]);

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// Resolve a filename strictly inside the download directory. Basename strips
// any path separators that could have leaked in from torrent metadata.
function resolveInsideDownloadDir(dir, name) {
  const base = path.resolve(dir || appConfig.downloadDir);
  const safe = path.basename(String(name || ""));
  if (!safe) return null;
  const target = path.resolve(base, safe);
  if (target === base || !target.startsWith(base + path.sep)) return null;
  return target;
}

function publicTask(task) {
  const { _cancelPromise, _abortController, _retry, _torrentBase64, filePath, ...visible } = task;
  if (visible.options) visible.options = redactAriaOptions(visible.options);
  if (visible.url) {
    try {
      const url = new URL(visible.url);
      url.username = "";
      url.password = "";
      for (const key of [...url.searchParams.keys()]) {
        if (/token|auth|signature|(^|_)key$|password|secret|credential|^at$|^uuid$/i.test(key)) {
          url.searchParams.set(key, "[redacted]");
        }
      }
      visible.url = url.href;
    } catch {}
  }
  return visible;
}

setInterval(() => {
  const terminal = [];
  for (const [id, task] of tasks) {
    if (["complete", "error", "failed", "cancelled", "removed"].includes(task.state)) {
      terminal.push(id);
    }
  }
  const excess = terminal.length - 500;
  for (let i = 0; i < excess; i++) tasks.delete(terminal[i]);
}, 60_000).unref();

app.use(express.json({ limit: "50mb" }));
app.use((req, res, next) => {
  const origin = req.get("Origin");
  const fetchSite = req.get("Sec-Fetch-Site");
  if (!isAllowedOrigin(origin, port) || (fetchSite === "cross-site" && !origin)) {
    return res.status(403).json({ error: "Cross-origin request denied" });
  }
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use("/static", express.static(path.join(__dirname, "public")));

app.get("/", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "index.html")),
);
app.get("/ariang", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "ariang.html")),
);
app.get("/api/status", (req, res) => res.json([...tasks.values()].map(publicTask)));

// ---- Aria2 Monitor API (used by /ariang page & extension popup) ----
app.get("/api/aria2/status", async (req, res) => {
  const resp = await aria2Request("aria2.getGlobalStat");
  if (!resp?.result) return res.json({ available: false });
  res.json({
    available: true,
    global: {
      downloadSpeed: Number(resp.result.downloadSpeed) || 0,
      uploadSpeed: Number(resp.result.uploadSpeed) || 0,
      numActive: Number(resp.result.numActive) || 0,
      numWaiting: Number(resp.result.numWaiting) || 0,
      numStopped: Number(resp.result.numStopped) || 0,
    },
  });
});

app.get("/api/aria2/task/:gid", async (req, res) => {
  const resp = await aria2Request("aria2.tellStatus", [req.params.gid]);
  if (!resp?.result)
    return res
      .status(404)
      .json({ error: resp?.error?.message || "GID not found" });
  const sanitized = { ...resp.result };
  if (sanitized.options) sanitized.options = redactAriaOptions(sanitized.options);
  if (Array.isArray(sanitized.files)) {
    sanitized.files = sanitized.files.map((f) => ({
      ...f,
      path: f.path ? path.basename(f.path) : f.path,
    }));
  }
  res.json(sanitized);
});

app.post("/api/aria2/:gid/pause", async (req, res) => {
  const resp = await aria2Request("aria2.forcePause", [req.params.gid]);
  if (!resp?.result)
    return res
      .status(502)
      .json({ ok: false, error: resp?.error?.message || "aria2 RPC failed" });
  for (const t of tasks.values()) {
    if (t.aria2?.gid === req.params.gid) {
      t.state = "paused";
      t.speed = 0;
    }
  }
  broadcastTasks();
  res.json({ ok: true });
});

app.post("/api/aria2/:gid/resume", async (req, res) => {
  const resp = await aria2Request("aria2.unpause", [req.params.gid]);
  if (!resp?.result)
    return res
      .status(502)
      .json({ ok: false, error: resp?.error?.message || "aria2 RPC failed" });
  for (const t of tasks.values()) {
    if (t.aria2?.gid === req.params.gid) t.state = "downloading";
  }
  broadcastTasks();
  res.json({ ok: true });
});

app.post("/api/aria2/:gid/cancel", async (req, res) => {
  const gid = req.params.gid;
  const rm = await aria2Request("aria2.forceRemove", [gid]);
  if (!rm?.result) {
    // The GID may already be stopped/completed (aria2 reports error 1/3).
    // Clearing its download result is still the right thing to do.
    const errCode = String(rm?.error?.code ?? "");
    const terminalTask = [...tasks.values()].some(
      (t) => t.aria2?.gid === gid && TERMINAL_STATES.has(t.state),
    );
    if (errCode !== "1" && errCode !== "3" && !terminalTask) {
      return res
        .status(502)
        .json({ ok: false, error: rm?.error?.message || "aria2 RPC failed" });
    }
  }
  await aria2Request("aria2.removeDownloadResult", [gid]).catch(() => {});

  for (const [id, t] of tasks.entries()) {
    if (t.aria2?.gid === gid) {
      if (TERMINAL_STATES.has(t.state)) {
        tasks.delete(id);
        continue;
      }
      t.state = "cancelled";
      const targetDir = t.options?.dir || appConfig.downloadDir;
      const target = resolveInsideDownloadDir(targetDir, t.fileName);
      if (target) {
        await fsp.unlink(target).catch(() => {});
        await fsp.unlink(`${target}.aria2`).catch(() => {});
      }
      tasks.delete(id);
    }
  }
  broadcastTasks();
  res.json({ ok: true });
});

app.post("/api/aria2/:gid/options", async (req, res) => {
  const { split, maxConnectionPerServer } = requestBody(req);
  const opts = {};
  if (split != null) {
    const value = Number(split);
    if (!Number.isFinite(value) || value < 1 || value > 64) {
      return res.status(400).json({ ok: false, error: "Split must be between 1 and 64." });
    }
    opts.split = String(Math.round(value));
  }
  if (maxConnectionPerServer != null) {
    const value = Number(maxConnectionPerServer);
    if (!Number.isFinite(value) || value < 1 || value > 16) {
      return res.status(400).json({ ok: false, error: "Connections per server must be between 1 and 16." });
    }
    opts["max-connection-per-server"] = String(Math.round(value));
  }
  if (Object.keys(opts).length === 0)
    return res.json({ ok: false, error: "No options provided" });

  // aria2.changeOption succeeds for split/max-connection-per-server on
  // ACTIVE downloads in aria2 >= 1.36. The pause/resume dance shown in older
  // revisions was a stale workaround for 1.34 where some options rejected
  // while running. Keeping the live path as the primary — only fall back to
  // pause/change/resume when aria2 explicitly rejected the live change.
  const resp = await aria2Request("aria2.changeOption", [req.params.gid, opts]);
  if (!resp?.result) {
    const errCode = String(resp?.error?.code ?? "");
    // Aria2 returns errorCode=1 ("invalid option") when the option can't be
    // applied to a live download — in that case flip pause -> change -> resume.
    // Other errors (network, GID gone, etc.) are surfaced immediately.
    if (errCode === "1") {
      await aria2Request("aria2.forcePause", [req.params.gid]);
      const resp2 = await aria2Request("aria2.changeOption", [
        req.params.gid,
        opts,
      ]);
      await aria2Request("aria2.unpause", [req.params.gid]);
      if (!resp2?.result)
        return res.json({
          ok: false,
          error: resp2?.error?.message || "Failed to update options",
        });
    } else {
      return res.json({
        ok: false,
        error: resp?.error?.message || "Failed to update options",
      });
    }
  }
  const gid = req.params.gid;
  const t = [...tasks.values()].find((x) => x.aria2?.gid === gid);
  if (t) {
    t.split = clampInt(split ?? t.split, 1, 64, t.split || 16);
    if (maxConnectionPerServer != null)
      t.maxConnectionPerServer = clampInt(maxConnectionPerServer, 1, 16, t.maxConnectionPerServer || 16);
  }
  broadcastTasks();
  res.json({ ok: true });
});

// Settings API
app.get("/api/settings", (req, res) => res.json(appConfig));
app.post("/api/settings", (req, res) => {
  const { downloadDir, defaultSplit, diskCache, speedLimit, perHostMaxConnections } = requestBody(req);
  const next = { ...appConfig };
  try {
    if (downloadDir) {
      const resolved = path.resolve(String(downloadDir).trim());
      if (!path.isAbsolute(resolved))
        return res.status(400).json({ ok: false, error: "Download folder must be an absolute path." });
      fs.mkdirSync(resolved, { recursive: true });
      next.downloadDir = resolved;
    }
    if (defaultSplit != null) {
      const n = Number(defaultSplit);
      if (!Number.isFinite(n) || n < 1 || n > 16)
        return res.status(400).json({ ok: false, error: "Connections must be between 1 and 16." });
      next.defaultSplit = Math.round(n);
    }
    if (diskCache != null) {
      const allowedCaches = new Set(["64M", "128M", "256M"]);
      if (!allowedCaches.has(String(diskCache)))
        return res.status(400).json({ ok: false, error: "Disk cache must be 64M, 128M, or 256M." });
      next.diskCache = String(diskCache);
    }
    if (speedLimit !== undefined) {
      const n = Number(speedLimit);
      if (!Number.isFinite(n) || n < 0)
        return res.status(400).json({ ok: false, error: "Speed limit must be 0 or a positive byte rate." });
      next.speedLimit = Math.round(n);
    }
    if (perHostMaxConnections !== undefined) {
      if (
        perHostMaxConnections === null ||
        typeof perHostMaxConnections !== "object" ||
        Array.isArray(perHostMaxConnections)
      ) {
        return res.status(400).json({
          ok: false,
          error: "perHostMaxConnections must be an object: { 'host': 1..16 }",
        });
      }
      const clean = {};
      for (const [host, val] of Object.entries(perHostMaxConnections)) {
        const norm = String(host).toLowerCase().trim();
        if (!norm) continue;
        const n = Number(val);
        if (!Number.isFinite(n) || n < 1 || n > 16) {
          return res.status(400).json({
            ok: false,
            error: `perHostMaxConnections['${host}'] must be between 1 and 16.`,
          });
        }
        clean[norm] = Math.round(n);
      }
      next.perHostMaxConnections = clean;
    }

    // Commit only after every field validated, then persist atomically.
    appConfig = next;
    const tmpPath = `${configPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(appConfig, null, 2));
    fs.renameSync(tmpPath, configPath);
    res.json({ ok: true, config: appConfig });
  } catch (err) {
    res.status(400).json({
      ok: false,
      error: `Could not save settings: ${err.message}`,
    });
  }
});

// Global speed cap — forwards to aria2's daemon-wide option and persists it.
app.post("/api/speed-limit", async (req, res) => {
  const { limit } = requestBody(req);
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 0) {
    return res.status(400).json({ ok: false, error: "Speed limit must be 0 (unlimited) or a positive byte rate." });
  }
  const bytes = Math.round(n);
  const resp = await aria2Request("aria2.changeGlobalOption", [
    { "max-overall-download-limit": bytes === 0 ? "0" : `${bytes}` },
  ]);
  if (!resp || resp.error) {
    return res.status(502).json({
      ok: false,
      error: resp?.error?.message || "Could not apply speed limit to aria2.",
    });
  }
  appConfig.speedLimit = bytes;
  try {
    const tmpPath = `${configPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(appConfig, null, 2));
    fs.renameSync(tmpPath, configPath);
  } catch {}
  res.json({ ok: true, speedLimit: bytes });
});

// Top High-Speed Public BitTorrent Trackers (expanded list for max peer discovery)
const DEFAULT_BT_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://explodie.org:6969/announce",
  "udp://tracker.openbittorrent.com:6969/announce",
  "udp://p4p.arenabg.com:1337/announce",
  "udp://tracker.moeking.me:6969/announce",
  "udp://opentracker.i2p.rocks:6969/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://tracker.coppersurfer.tk:6969/announce",
  "http://tracker.openbittorrent.com:80/announce",
  "udp://tracker.tiny-vps.com:6969/announce",
  "udp://tracker.dler.org:6969/announce",
  "udp://opentor.org:2710/announce",
  "udp://tracker.ccc.de:6969/announce",
  "udp://tracker.blackunicorn.xyz:6969/announce",
  "udp://tracker.leechers-paradise.org:6969/announce",
  "udp://tracker.internetwarriors.net:1337/announce",
  "udp://ipv4.tracker.harry.lu:80/announce",
  "http://tracker.files.fm:6969/announce",
  "https://tracker.tamersunion.org:443/announce",
  "udp://tracker.bittor.pw:1337/announce",
  "udp://tracker.theoks.net:6969/announce",
  "https://tracker.gbitt.info:443/announce",
  "http://tracker.gbitt.info:80/announce",
].join(",");

const aria2RpcUrl = process.env.ARIA2_RPC || "http://127.0.0.1:6800/jsonrpc";
// Security hardening: when spawned by Electron main.js, a random RPC secret is
// shared via ARIA2_SECRET so only our app can control the local aria2 daemon.
// Read on each call (not cached) because main.js may set the env var AFTER
// requiring this module — a cached const would capture an empty string and every
// RPC call would be rejected with an auth error.
function getAria2Secret() {
  return process.env.ARIA2_SECRET || "";
}

const defaultHeaders = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "*/*",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "identity",
};

function normalizeHeaders(headers = {}) {
  const merged = new Map();
  const put = (key, value) => {
    if (!key || value == null || value === "") return;
    const cleanKey = String(key).replace(/[\r\n:]/g, "");
    const cleanValue = String(value).replace(/[\r\n]/g, " ");
    merged.set(cleanKey.toLowerCase(), [cleanKey, cleanValue]);
  };
  for (const [k, v] of Object.entries(defaultHeaders)) put(k, v);
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    for (const [k, v] of Object.entries(headers)) put(k, v);
  }
  const canonical = {
    "user-agent": "User-Agent",
    accept: "Accept",
    "accept-language": "Accept-Language",
    "accept-encoding": "Accept-Encoding",
    referer: "Referer",
    cookie: "Cookie",
    origin: "Origin",
  };
  const result = {};
  for (const [lower, [orig, value]] of merged) {
    result[canonical[lower] || orig] = value;
  }
  return result;
}

function formatBytesSafe(bytes) {
  if (!bytes && bytes !== 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0,
    v = Math.abs(bytes);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const dp = v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toFixed(dp)} ${units[i]}`;
}

// Trim an arbitrary name to <= maxLen BYTES while never chopping a UTF-8
// codepoint and always keeping the extension intact. Windows file paths
// are counted in UTF-16 code units by most APIs, but fs.writeFile etc.
// balk on invalid UTF-8 sequences — so we slice at a code-point boundary
// on the byte buffer instead of the JS string.
function trimToByteLenKeepExt(str, maxLen) {
  // Reserve at least 200 bytes of effective length so anything reasonable
  // gets through. The caller slices the buffer further if needed.
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxLen) return str;
  const dot = str.lastIndexOf(".");
  if (dot <= 0 || dot >= str.length - 1) {
    // No usable extension; just chop at the largest valid UTF-8 prefix.
    let end = maxLen;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // mid-codepoint guard
    return buf.slice(0, end).toString("utf8");
  }
  const ext = str.slice(dot); // includes the dot
  const stem = str.slice(0, dot);
  const stemBuf = Buffer.from(stem, "utf8");
  const extBuf = Buffer.from(ext, "utf8");
  const budget = maxLen - extBuf.length;
  if (budget <= 0) return str; // shouldn't happen for sane maxLen
  let end = Math.min(stemBuf.length, budget);
  while (end > 0 && (stemBuf[end] & 0xc0) === 0x80) end--;
  return stemBuf.slice(0, end).toString("utf8") + ext;
}

// Windows reserves a handful of legacy 8.3 device names that can't be used
// as filenames even with an extension: CON, PRN, AUX, NUL, COM1..COM9,
// LPT1..LPT9. Detect & rewrite so we don't write into the void.
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function sanitizeFileName(name) {
  if (!name) return "downloaded.file";
  let s = String(name)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[\s\u3000]+/g, " ")
    // Leading/trailing dots and spaces are silently dropped by Windows on
    // disk, which used to mean "movie.mp4" -> "mp4" and broke col integrity.
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim();
  if (WINDOWS_RESERVED_RE.test(s)) s = "_" + s; // Windows-renamed: "_CON.txt"
  // Hard cap at 200 BYTES (NTFS allows 255, but we keep some headroom for
  // aria2 suffixes that may append at the end). Slice by UTF-8 boundary.
  s = trimToByteLenKeepExt(s, 200);
  return s || "downloaded.file";
}

// Validate user-supplied download URLs. Returns { ok: true } or { ok: false, error }.
// Rejects protocol-relative paths, file://, javascript:, data:, and other shapes
// the old `^https?:\/\//` regex would silently accept, and requires magnet links
// to carry a real info hash (xt=urn:btih:... or xt=urn:btmh:...).
function validateDownloadUrl(rawUrl) {
  if (!rawUrl) return { ok: false, error: "URL is required" };

  if (rawUrl.startsWith("magnet:?")) {
    if (!/xt=urn:(btih|btmh):[a-zA-Z0-9]{20,}/i.test(rawUrl)) {
      return {
        ok: false,
        error: "Magnet link is missing a valid info hash (xt parameter)",
      };
    }
    return { ok: true };
  }

  const checked = validateHttpUrl(rawUrl);
  return checked.ok ? { ok: true } : checked;
}

// HEAD probe cache. Some CDNs (Cloudflare-fronted, YouTube mirrors) answer
// Range only the first time and then start returning cached headers that
// say "no range support" indefinitely. Caching by hostname for 10 minutes
// eliminates the per-new-download 8s hangs while still being responsive
// to real config changes.
const HEAD_PROBE_TTL_MS = 10 * 60 * 1000;
const headProbeCache = new Map(); // hostname -> { acceptsBytes: bool, ts: number }
function getCachedRangeSupport(hostname) {
  const entry = headProbeCache.get(hostname);
  if (!entry) return null;
  if (Date.now() - entry.ts > HEAD_PROBE_TTL_MS) {
    headProbeCache.delete(hostname);
    return null;
  }
  return entry.acceptsBytes;
}
function setCachedRangeSupport(hostname, acceptsBytes) {
  headProbeCache.set(hostname, { acceptsBytes, ts: Date.now() });
  // Cap the cache at 200 entries to prevent runaway memory.
  if (headProbeCache.size > 200) {
    const oldest = [...headProbeCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
    for (let i = 0; i < oldest.length - 200; i++) headProbeCache.delete(oldest[i][0]);
  }
}

async function aria2Request(method, params = []) {
  // Electron starts the HTTP server and aria2 in parallel. Retry transient
  // connection failures so a user can click Download immediately after launch.
  const secret = getAria2Secret();
  const finalParams = secret ? [`token:${secret}`, ...params] : params;
  const body = {
    jsonrpc: "2.0",
    id: `req-${Date.now()}`,
    method,
    params: finalParams,
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const resp = await fetch(aria2RpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (resp.ok) return await resp.json();
      // HTTP responses (including auth errors) are real responses; do not hide
      // them behind retries. Only retry when aria2 is not listening yet.
      return null;
    } catch {
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// In server.js -> Replace app.post('/api/hls/download') with this robust engine:
async function startHlsDownload(body, res) {
  const { url, fileName, headers = {}, category = "Videos", split } = body || {};
  if (!url) return res.status(400).json({ error: "URL required" });
  try {
    await assertPublicHttpUrl(url);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  for (const t of tasks.values()) {
    if (t.isHls && t.url === url && ["downloading", "queued", "paused"].includes(t.state)) {
      return res.status(409).json({ error: "This HLS stream is already downloading.", existingId: t.id });
    }
  }

  const safeName = sanitizeFileName(fileName || `hls_video_${Date.now()}.mp4`);
  // Each HLS worker fetches whole independent segments, so — unlike range
  // splitting on a single HTTP file — it scales well past 16 concurrent
  // sockets and is usually the only way to get past per-connection CDN caps.
  const taskSplit =
    split == null || split === ""
      ? 32
      : clampInt(split, 32, 64, 32);
  let destPath = path.join(appConfig.downloadDir, safeName);
  const id = `hls-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const abortController = new AbortController();

  tasks.set(id, {
    id,
    url,
    fileName: safeName,
    originalFileName: safeName,
    state: "downloading",
    progress: 0,
    downloaded: 0,
    total: null,
    split: taskSplit,
    category,
    backend: "HLS Engine",
    isHls: true,
    speed: 0,
    connections: taskSplit,
    _abortController: abortController,
    _retry: {
      endpoint: "/api/hls/download",
      payload: {
        url,
        fileName: safeName,
        headers,
        category,
        split: taskSplit,
      },
    },
  });
  // _cancelPromise resolves when the worker below has actually exited.
  // The /cancel endpoint awaits this instead of guessing with a timer —
  // the previous 500ms delay raced slow disks and unlinked files the worker
  // was still writing to.
  let cancelResolve;
  tasks.get(id)._cancelPromise = new Promise((r) => { cancelResolve = r; });

  res.json({ id });
  broadcastTasks();

  (async () => {
    const t = tasks.get(id);
    let fileHandle = null;
    let speedMeter = null;

    try {
      // 1. Build Exact Browser Video Request Headers
      const requestHeaders = {
        "User-Agent": defaultHeaders["User-Agent"],
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        Connection: "keep-alive",
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "cross-site",
      };

      const rawReferer = headers.Referer || headers.referer || url;
      requestHeaders["Referer"] = rawReferer;
      try {
        requestHeaders["Origin"] = new URL(rawReferer).origin;
      } catch {}

      if (headers.Cookie || headers.cookie) {
        requestHeaders["Cookie"] = headers.Cookie || headers.cookie;
      }

      // CDNs frequently reject a cross-origin Origin/Referer copied from the
      // page (HTTP 403) while accepting same-site or no Referer. Try the
      // caller's headers first, then playlist-derived headers, then bare.
      function hlsHeadersWith(base, fallbackUrl) {
        const next = { ...base };
        if (fallbackUrl) {
          next.Referer = fallbackUrl;
          try { next.Origin = new URL(fallbackUrl).origin; } catch {}
        }
        return next;
      }
      function hlsBareHeaders(base) {
        const next = { ...base };
        delete next.Referer;
        delete next.Origin;
        return next;
      }
      const hlsOriginCache = new Map();
      const HLS_SEGMENT_TIMEOUT_MS = 25000;
      async function fetchHlsResource(targetUrl, fallbackUrl, timeoutMs = HLS_SEGMENT_TIMEOUT_MS) {
        const attempts = [requestHeaders];
        if (requestHeaders.Referer || requestHeaders.Origin) {
          attempts.push(hlsHeadersWith(requestHeaders, fallbackUrl));
          attempts.push(hlsBareHeaders(requestHeaders));
        }
        let last = null;
        for (const headers of attempts) {
          const res = await fetchPublicUrl(targetUrl, {
            headers,
            signal: t._abortController.signal,
          }, {
            originCache: hlsOriginCache,
            timeoutMs,
          });
          if (res.ok) return res;
          last = res;
          if (res.status !== 401 && res.status !== 403) return res;
          await res.body?.cancel?.().catch?.(() => {});
        }
        return last;
      }

      // 2. Recursive Playlist Traversal with Status Code Validation
      async function fetchPlaylist(targetUrl, depth = 0) {
        if (depth >= 6) throw new Error("HLS master playlist nesting is too deep");
        const response = await fetchHlsResource(targetUrl, targetUrl);
        if (!response.ok) {
          throw new Error(
            `Server returned HTTP ${response.status} (${response.statusText})`,
          );
        }

        let text = (await readBodyLimited(response, 5 * 1024 * 1024)).toString("utf8");
        text = text.replace(/^\uFEFF/, "").trim();

        if (!text.toUpperCase().includes("#EXTM3U")) {
          throw new Error("Remote URL did not return a valid M3U8 manifest.");
        }

        // If it's a Master Playlist containing multiple variants, resolve the best quality
        if (text.includes("#EXT-X-STREAM-INF:")) {
          const lines = text.split("\n");
          let bestStreamUri = null;
          let maxBandwidth = -1;

          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line.startsWith("#EXT-X-STREAM-INF:")) {
              const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
              const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
              let uri = lines[i + 1]?.trim();
              if (uri && !uri.startsWith("#") && bw >= maxBandwidth) {
                maxBandwidth = bw;
                bestStreamUri = /^https?:\/\//i.test(uri)
                  ? uri
                  : new URL(uri, targetUrl).href;
              }
            }
          }
          if (bestStreamUri) return fetchPlaylist(bestStreamUri, depth + 1);
        }

        return { finalUrl: response.url || targetUrl, text };
      }

      const leaf = await fetchPlaylist(url);
      const lines = leaf.text.split("\n");

      // 3. Parse Segments & Encryption Keys (AES-128)
      const segmentUrls = [];
      let currentKey = null;
      let currentIv = null;
      let mediaSequence = 0;
      let initMap = null;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
          mediaSequence = Number(line.split(":", 2)[1]) || 0;
          continue;
        }
        if (line.startsWith("#EXT-X-DISCONTINUITY")) continue;
        if (/^#EXT-X-(?:BYTERANGE|PART(?:-|:|$)|SKIP|RENDITION-REPORT)/i.test(line)) {
          throw new Error(`Unsupported HLS feature: ${line.split(":", 1)[0]}`);
        }
        if (line.startsWith("#EXT-X-KEY:")) {
          const methodMatch = line.match(/METHOD=([^,\s]+)/i);
          const uriMatch = line.match(/URI="([^"]+)"/i);
          const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
          const method = methodMatch?.[1]?.toUpperCase();
          if (method === "NONE") {
            currentKey = null;
            currentIv = null;
          } else if (method === "AES-128" && uriMatch) {
            const keyUrl = new URL(uriMatch[1], leaf.finalUrl).href;
            const keyRes = await fetchHlsResource(keyUrl, leaf.finalUrl);
            if (!keyRes.ok) throw new Error(`HLS key request failed: HTTP ${keyRes.status}`);
            currentKey = await readBodyLimited(keyRes, 16);
            if (currentKey.length !== 16) throw new Error("HLS AES-128 key must be exactly 16 bytes");
            currentIv = ivMatch
              ? Buffer.from(ivMatch[1].slice(-32).padStart(32, "0"), "hex")
              : null;
          } else {
            throw new Error(`Unsupported HLS encryption method: ${method || "unknown"}`);
          }
          continue;
        }
        if (line.startsWith("#EXT-X-MAP:")) {
          const uriMatch = line.match(/URI="([^"]+)"/i);
          if (!uriMatch) throw new Error("HLS initialization map has no URI");
          const mapUrl = new URL(uriMatch[1], leaf.finalUrl).href;
          if (initMap && initMap.url !== mapUrl) {
            throw new Error("HLS playlists with changing initialization maps are not supported");
          }
          initMap = { url: mapUrl, key: currentKey, iv: currentIv };
          continue;
        }
        if (line.startsWith("#")) continue;
        const segUrl = new URL(line, leaf.finalUrl).href;
        segmentUrls.push({
          url: segUrl,
          key: currentKey,
          iv: currentIv,
          seq: mediaSequence + segmentUrls.length,
        });
      }

      if (segmentUrls.length === 0) {
        throw new Error(
          "No playable video chunks found in the resolved stream.",
        );
      }
      let initSegmentBuffer = null;
      if (initMap) {
        const mapResponse = await fetchHlsResource(initMap.url, leaf.finalUrl);
        if (!mapResponse.ok) throw new Error(`HLS initialization map failed: HTTP ${mapResponse.status}`);
        initSegmentBuffer = await readBodyLimited(mapResponse, 32 * 1024 * 1024);
        if (initMap.key) {
          if (!initMap.iv) throw new Error("Encrypted HLS initialization maps require an explicit IV");
          const decipher = crypto.createDecipheriv("aes-128-cbc", initMap.key, initMap.iv);
          initSegmentBuffer = Buffer.concat([decipher.update(initSegmentBuffer), decipher.final()]);
        }
      }

      let outputName = safeName;
      if (initMap) {
        // fMP4 segments (with EXT-X-MAP) must keep an .mp4 container name.
        outputName = outputName.replace(/\.(ts|m3u8)$/i, ".mp4");
        if (!/\.mp4$/i.test(outputName)) outputName += ".mp4";
      } else {
        // Raw MPEG-TS segments must NOT be saved under .m3u8 or .mp4.
        outputName = outputName.replace(/\.m3u8$/i, ".ts").replace(/\.mp4$/i, ".ts");
        if (!/\.ts$/i.test(outputName)) outputName += ".ts";
      }
      t.fileName = outputName;
      t.originalFileName = outputName;
      const totalSegments = segmentUrls.length;
      let completedSegments = 0;
      let downloadedBytes = 0;
      let lastBytes = 0;

      // speedMeter reports a 1-second delta. t.speed is the canonical UI
      // field (legacy wiring); t.intervalBytes is the raw delta exposed for
      // callers (like /ariang) that want to compute their own EMA without
      // dragging in the rest of the websocket payload.
      speedMeter = setInterval(() => {
        const intervalBytes = downloadedBytes - lastBytes;
        lastBytes = downloadedBytes;
        t.intervalBytes = intervalBytes;
        t.speed = intervalBytes;
        broadcastTasks();
      }, 1000);

      const reserved = await openUniqueFile(appConfig.downloadDir, outputName);
      destPath = reserved.path;
      fileHandle = reserved.handle;
      t.fileName = reserved.fileName;
      t.originalFileName = reserved.fileName;
      t.filePath = destPath;
      const segmentBuffers = new Array(totalSegments);
      // Bounded worker count and scheduling window cap out-of-order memory.
      const requestedConcurrency = clampInt(t.split, 2, 64, 32);
      const concurrency = Math.min(
        totalSegments,
        Math.max(2, requestedConcurrency),
      );
      t.connections = concurrency;
      // Separate the scheduling window from the socket count. If one early
      // segment is slow, a window equal to `concurrency` starves every other
      // worker (they can't start new segments until the slow one lands),
      // tanking throughput and stalling the file writer. A wider window keeps
      // the connection pool saturated while out-of-order buffers stay bounded.
      const lookahead = Math.max(concurrency * 4, 96);
      let currentIdx = 0;
      let writePointer = 0;

      // Background writer: decouples disk I/O from network workers so slow
      // disk flushes never stall segment downloads
      let writeError = null;
      const failedSegments = new Set(); // segments that exhausted all retries
      const writerLoop = (async () => {
        try {
          if (initSegmentBuffer) {
            await fileHandle.write(initSegmentBuffer);
            initSegmentBuffer = null;
          }
          while (writePointer < totalSegments) {
            if (!segmentBuffers[writePointer]) {
              // Skip-over fix: a segment that failed all 3 retries will NEVER
              // fill its slot, so the old code spun here forever and the task
              // hung at ~97% "downloading" for eternity. Skip it so the file
              // gets finalized (and possibly marked as partial/error below).
              if (failedSegments.has(writePointer)) {
                writePointer++;
                continue;
              }
              if (t.state === "cancelled") break;
              await new Promise((r) => setTimeout(r, 5));
              continue;
            }
            await fileHandle.write(segmentBuffers[writePointer]);
            segmentBuffers[writePointer] = null;
            writePointer++;
          }
        } catch (err) {
          writeError = err;
        }
      })();

      async function worker() {
        while (currentIdx < totalSegments && !writeError) {
          if (t.state === "cancelled") break;
          // Pause support: workers idle-wait while task is paused
          if (t.state === "paused") {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          if (currentIdx >= Math.min(totalSegments, writePointer + lookahead)) {
            await new Promise((r) => setTimeout(r, 5));
            continue;
          }
          const idx = currentIdx++;
          const segInfo = segmentUrls[idx];

          // Retry failed segments up to 3 times instead of silently skipping.
          // Honors 429 / 503 Retry-After if the server sets it (CDNs do this),
          // falling back to linear backoff otherwise.
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const segRes = await fetchHlsResource(segInfo.url, leaf.finalUrl);
              if (!segRes.ok) {
                // Retry-After: <seconds> (RFC) or HTTP-date. Sessions that
                // 429 us for too long naturally back off instead of slamming
                // the CDN into a full block.
                if ((segRes.status === 429 || segRes.status === 503) && attempt < 2) {
                  const hdr = segRes.headers.get('retry-after');
                  let waitMs = 500 * (attempt + 1);
                  if (hdr) {
                    const asInt = parseInt(hdr, 10);
                    if (!Number.isNaN(asInt) && asInt >= 0 && asInt <= 60) waitMs = asInt * 1000;
                    else {
                      const asDate = Date.parse(hdr);
                      if (!Number.isNaN(asDate)) waitMs = Math.max(500, asDate - Date.now());
                    }
                  }
                  await new Promise((r) => setTimeout(r, waitMs));
                  continue;
                }
                throw new Error(`HTTP ${segRes.status}`);
              }

              let chunkBuf = await readBodyLimited(segRes, 32 * 1024 * 1024);

              // Decrypt if stream is AES-128 encrypted
              if (segInfo.key) {
                let iv = segInfo.iv;
                if (!iv) {
                  iv = Buffer.alloc(16);
                  iv.writeBigUInt64BE(BigInt(segInfo.seq), 8);
                }
                const decipher = crypto.createDecipheriv(
                  "aes-128-cbc",
                  segInfo.key,
                  iv,
                );
                chunkBuf = Buffer.concat([
                  decipher.update(chunkBuf),
                  decipher.final(),
                ]);
              }

              segmentBuffers[idx] = chunkBuf;
              downloadedBytes += chunkBuf.length;
              completedSegments++;

              t.downloaded = downloadedBytes;
              t.progress = Math.round(
                (completedSegments / totalSegments) * 100,
              );
              break;
            } catch (err) {
              if (t.state === "cancelled") break;
              if (attempt === 2) {
                console.error(
                  `Segment ${idx} fetch failed after retries:`,
                  err.message,
                );
                // Mark as permanently failed so the writer can skip past it
                // instead of waiting forever (task-hang fix)
                failedSegments.add(idx);
              } else
                await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
            }
          }
        }
      }

      const workers = Array.from({ length: concurrency }, () => worker());
      await Promise.all(workers);
      await writerLoop;
      if (writeError) throw writeError;
      await fileHandle.close();
      fileHandle = null;
      clearInterval(speedMeter);

      if (t.state === "cancelled") {
        // Cancelled mid-stream: remove the partial file like the cancel
        // endpoint expects, and don't lie with a "complete" state.
        await fsp.unlink(destPath).catch(() => {});
      } else if (failedSegments.size > 0) {
        // Permanently-failed segments mean the written file has holes —
        // surface it instead of marking a corrupt file as 100% complete.
        t.state = "error";
        t.error = `${failedSegments.size} of ${totalSegments} video segments failed to download. The saved file is incomplete — try re-adding the stream.`;
        t.speed = 0;
      } else {
        t.state = "complete";
        t.progress = 100;
        t.speed = 0;
      }
      broadcastTasks();
    } catch (error) {
      if (speedMeter) clearInterval(speedMeter);
      if (fileHandle) await fileHandle.close().catch(() => {});
      if (t.state === "cancelled") {
        await fsp.unlink(destPath).catch(() => {});
        return;
      }
      t.state = "error";
      t.error = error.message;
      t.speed = 0;
      broadcastTasks();
    } finally {
      // Signal the /cancel endpoint that the worker is truly done so it can
      // safely remove the task and its partial files.
      try { cancelResolve?.(); } catch {}
    }
  })();
}

app.post("/api/hls/download", (req, res) => {
  startHlsDownload(requestBody(req), res).catch((error) => {
    if (!res.headersSent) {
      res.status(500).json({ error: error?.message || "Could not start HLS download" });
    }
  });
});

// Resolve Google Drive share links to direct-download URLs.
// Without this, aria2 downloads Drive's ~37KB virus-scan HTML warning page
// instead of the actual file. Session cookies captured here MUST be forwarded
// to aria2, otherwise Google redirects to accounts.google.com/CookieMismatch.
//
// Returns either { ok: true, url, fileName, cookie } or
// { ok: false, reason, message } so the caller can surface a useful error
// to the user instead of a generic "could not resolve" failure.
// Google Drive's virus-scan interstitial (>100MB files) is a <form> with
// hidden fields (id, export, confirm, uuid). The old single uuid= regex broke
// whenever Google changed markup, causing the ~37KB HTML page itself to be
// saved as the "file". Parse ALL hidden inputs and rebuild the download URL.
function buildGDriveConfirmUrl(currentUrl, fileId, html) {
  try {
    const formMatch = html.match(
      /<form[^>]+action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i,
    );
    if (!formMatch) return null;
    const [, action, inner] = formMatch;
    // Fall back to the current URL when the action is relative/empty
    const base = /https?:\/\//i.test(action)
      ? action
      : new URL(action || "", currentUrl).href;
    const params = new URLSearchParams();
    const inputRe = /<input[^>]*type=["']hidden["'][^>]*>/gi;
    let m;
    while ((m = inputRe.exec(inner)) !== null) {
      const name = (m[0].match(/name=["']([^"']+)["']/i) || [])[1];
      const value = (m[0].match(/value=["']([^"']*)["']/i) || [])[1] || "";
      if (name) params.set(name, value);
    }
    // Belt & braces: make sure the essentials are present even if the form
    // omitted them (Google has done this in some A/B variants)
    if (!params.has("id")) params.set("id", fileId);
    if (!params.has("export")) params.set("export", "download");
    if (!params.has("confirm")) params.set("confirm", "t");
    const u = new URL(base);
    u.search = params.toString();
    return u.href;
  } catch {
    return null;
  }
}

async function resolveGoogleDriveUrl(rawUrl, incomingCookie = null) {
  const fail = (reason, message) => ({ ok: false, reason, message });

  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return fail("invalid-url", "Not a valid URL.");
  }
  if (!/\.google\.com$/.test(u.hostname)) {
    return fail("not-google-drive", "URL is not a Google Drive link.");
  }

  // Short-circuit: the extension captures FULLY-RESOLVED download links
  // (confirm=t & uuid= & at=<auth token>). These are one-time URLs that
  // ALREADY work — re-running the confirm flow would consume/reject them.
  // Use them verbatim and forward the browser's session cookies.
  if (
    u.hostname === "drive.usercontent.google.com" &&
    u.searchParams.has("confirm") &&
    u.searchParams.has("uuid")
  ) {
    let fileName = null;
    try {
      // Best-effort name from the source page's title param if present
      const title = u.searchParams.get("title");
      if (title) fileName = decodeURIComponent(title);
    } catch {}
    console.log(
      `[GDrive] using pre-resolved usercontent link (cookie forwarded: ${!!incomingCookie})`,
    );
    return { ok: true, url: rawUrl, fileName, cookie: incomingCookie || null };
  }

  let fileId = null;
  // Covers: /file/d/<id>, /uc?id=<id>, /open?id=<id>, /document/d/<id> etc.
  const pathMatch =
    u.pathname.match(/\/file\/d\/([\w-]{20,})/) ||
    u.pathname.match(/\/document\/d\/([\w-]{20,})/) ||
    u.pathname.match(/\/presentation\/d\/([\w-]{20,})/) ||
    u.pathname.match(/\/spreadsheets\/d\/([\w-]{20,})/);
  if (pathMatch) {
    fileId = pathMatch[1];
  } else if (u.searchParams.get("id")) {
    fileId = u.searchParams.get("id");
  }
  if (!fileId)
    return fail(
      "no-file-id",
      "Could not extract a Google Drive file ID from the URL.",
    );

  // Collect cookies across every hop so aria2 presents the same session
  const cookieJar = new Set();

  function harvestCookies(res) {
    const setCookies = res.headers.getSetCookie?.() || [];
    for (const sc of setCookies) {
      const pair = sc.split(";")[0].trim();
      if (pair) cookieJar.add(pair);
    }
  }

  try {
    // Step 1: hit the usercontent download endpoint directly
    let dlUrl = `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`;
    let res = await fetch(dlUrl, {
      headers: defaultHeaders,
      redirect: "manual",
    });
    harvestCookies(res);

    // Follow redirect chain manually, collecting cookies at each hop
    let hops = 0;
    while (
      res.status >= 300 &&
      res.status < 400 &&
      res.headers.get("location") &&
      hops < 5
    ) {
      dlUrl = new URL(res.headers.get("location"), dlUrl).href;
      // If Google bounces to accounts.* it means auth is required -> fail early
      if (/accounts\.google\.com/.test(dlUrl)) {
        return fail(
          "auth-required",
          'This file requires Google sign-in. Use a "Anyone with the link" share link.',
        );
      }
      res = await fetch(dlUrl, {
        headers: {
          ...defaultHeaders,
          Cookie: Array.from(cookieJar).join("; "),
        },
        redirect: "manual",
      });
      harvestCookies(res);
      hops++;
    }

    // If we got HTML instead of the file, extract the uuid confirm token
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) {
      const text = await res.text();
      const confirmUrl = buildGDriveConfirmUrl(dlUrl, fileId, text);
      if (confirmUrl) {
        dlUrl = confirmUrl;
        res = await fetch(dlUrl, {
          headers: {
            ...defaultHeaders,
            Cookie: Array.from(cookieJar).join("; "),
          },
          redirect: "manual",
        });
        harvestCookies(res);
        // follow remaining redirects
        let h2 = 0;
        while (
          res.status >= 300 &&
          res.status < 400 &&
          res.headers.get("location") &&
          h2 < 5
        ) {
          dlUrl = new URL(res.headers.get("location"), dlUrl).href;
          if (/accounts\.google\.com/.test(dlUrl)) {
            return fail(
              "auth-required",
              'This file requires Google sign-in. Use a "Anyone with the link" share link.',
            );
          }
          res = await fetch(dlUrl, {
            headers: {
              ...defaultHeaders,
              Cookie: Array.from(cookieJar).join("; "),
            },
            redirect: "manual",
          });
          harvestCookies(res);
          h2++;
        }
      } else {
        // No uuid and no download -> likely private or quota-exceeded
        if (/quota/i.test(text)) {
          return fail(
            "quota-exceeded",
            "Google Drive download quota exceeded. Try again later.",
          );
        }
        return fail(
          "private",
          'This file appears to be private. The owner must share it as "Anyone with the link".',
        );
      }
    }

    // Try to get the real filename from Content-Disposition
    let fileName = null;
    const disp = res.headers.get("content-disposition");
    if (disp) {
      const m = disp.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
      if (m) fileName = decodeURIComponent(m[1].trim());
    }

    // Diagnostic: if the "file" response is HTML, resolution FAILED — say so
    const finalCt = (res.headers.get("content-type") || "").toLowerCase();
    console.log(
      `[GDrive] resolved id=${fileId} status=${res.status} content-type=${finalCt || "(none)"}`,
    );
    if (finalCt.includes("text/html")) {
      return fail(
        "unknown",
        "Google Drive returned an HTML page instead of the file. The link may be private, quota-limited, or the confirm token could not be extracted.",
      );
    }

    return {
      ok: true,
      url: dlUrl,
      fileName,
      cookie: Array.from(cookieJar).join("; "),
    };
  } catch (err) {
    return fail(
      "network",
      `Network error while contacting Google Drive: ${err.message}`,
    );
  }
}

// Native Google Drive download engine — bypasses aria2 entirely.
// Uses the cookie jar captured during resolution so Google never sees a
// CookieMismatch. Parallel range requests for speed, streamed to disk.
async function downloadGDriveFile(taskId, downloadUrl, cookie, fileName) {
  const t = tasks.get(taskId);
  if (!t) return;
  let destPath = path.join(appConfig.downloadDir, fileName);
  let fileHandle = null;
  let speedMeter = null;
  let downloadedBytes = 0; // hoisted: the completion sanity check below reads this outside the parallel/simple branches

  try {
    const reqHeaders = { ...defaultHeaders };
    if (cookie) reqHeaders.Cookie = cookie;

    // Extract the REAL Drive file id from the download URL (query "id=").
    // Critical: if the id is missing we must NOT fall back to taskId
    // ("gdrive-1742…" garbage) — the old code did that and produced bogus
    // confirm URLs that bounced to accounts.google.com. Fail loudly instead.
    let gdriveFileId = null;
    try {
      gdriveFileId = new URL(downloadUrl).searchParams.get("id") || null;
    } catch {}
    if (!gdriveFileId) {
      throw new Error(
        "Google Drive returned a download URL with no file id. The link is expired or invalid — please copy a fresh share link.",
      );
    }

    // Guard against the virus-scan interstitial: if Google still answers with
    // an HTML page, parse its confirm form and rebuild the real download URL
    // instead of writing ~37KB of HTML to disk as the "file".
    async function resolveRealUrl(url) {
      for (let pass = 0; pass < 3; pass++) {
        const head = await fetch(url, {
          headers: { ...reqHeaders, Range: "bytes=0-0" },
          redirect: "follow",
          signal: t._abortController.signal,
        });
        const ctype = (head.headers.get("content-type") || "").toLowerCase();
        if (!ctype.includes("text/html")) {
          await head.body?.cancel?.();
          return url;
        }
        const html = await head.text();
        // taskId intentionally dropped from this fallback chain — by the
        // time we reach here the explicit !gdriveFileId throw above
        // guarantees the id is present and valid.
        const next = buildGDriveConfirmUrl(url, gdriveFileId, html);
        if (!next || next === url)
          throw new Error(
            "Google Drive returned an HTML page instead of the file (confirm token missing — link may be private or quota-limited).",
          );
        url = next;
      }
      throw new Error(
        "Google Drive kept returning HTML confirmation pages after 3 attempts.",
      );
    }

    downloadUrl = await resolveRealUrl(downloadUrl);

    // Probe: get total size + confirm range support
    const probe = await fetch(downloadUrl, {
      headers: { ...reqHeaders, Range: "bytes=0-0" },
      redirect: "follow",
      signal: t._abortController.signal,
    });
    if (!probe.ok)
      throw new Error(
        `Google returned HTTP ${probe.status} (file may be private)`,
      );
    const cr = probe.headers.get("content-range");
    const rangeMatch = cr?.match(/^bytes 0-0\/(\d+)$/i);
    const total = rangeMatch ? Number(rangeMatch[1]) : null;
    const acceptsRanges = probe.status === 206 && Number.isFinite(total) && total > 0;
    await probe.body?.cancel?.();

    t.total = total;
    // GDrive engine: use the task's split setting instead of hardcoded 6
    // Respect the user's configured max connections (default 16)
    const maxGDriveWorkers = Number(t.split) || 16;
    if (acceptsRanges && total > 8 * 1024 * 1024) t.connections = maxGDriveWorkers;

    const reserved = await openUniqueFile(appConfig.downloadDir, fileName);
    destPath = reserved.path;
    fileHandle = reserved.handle;
    t.fileName = reserved.fileName;
    t.originalFileName = reserved.fileName;
    t.filePath = destPath;
    if (acceptsRanges && total > 8 * 1024 * 1024) {
      // ---- Parallel chunked download (8MB chunks, 6 workers) ----
      const CHUNK = 8 * 1024 * 1024;
      const chunkCount = Math.ceil(total / CHUNK);
      let nextChunk = 0;
      let activeWorkers = 0; // live connection count for the UI
      let lastBytes = 0;
      // Smoothed speed (EMA) — raw per-second deltas bounce to 0 whenever
      // workers pause between chunk requests, making the UI look broken.
      let emaSpeed = 0;
      let failed = false;

      speedMeter = setInterval(() => {
        const delta = downloadedBytes - lastBytes;
        lastBytes = downloadedBytes;
        emaSpeed = emaSpeed * 0.6 + delta * 0.4; // ~2.5s rolling window
        t.speed = Math.round(emaSpeed);
        t.connections = activeWorkers; // real parallel stream count
        t.downloaded = downloadedBytes;
        t.progress = Math.round((downloadedBytes / total) * 100);
        t.eta =
          emaSpeed > 0
            ? Math.round((total - downloadedBytes) / emaSpeed)
            : null;
        broadcastTasks();
      }, 1000);

      // Pre-allocate file so parallel writes don't race
      await fileHandle.truncate(total);

      async function worker() {
        while (nextChunk < chunkCount && !failed && t.state !== "cancelled") {
          if (t.state === "paused") {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          const idx = nextChunk++;
          const start = idx * CHUNK;
          const end = Math.min(start + CHUNK - 1, total - 1);

          for (let attempt = 0; attempt < 3 && !failed; attempt++) {
            let written = 0; // bytes streamed this attempt (for rollback)
            try {
              const res = await fetch(downloadUrl, {
                headers: { ...reqHeaders, Range: `bytes=${start}-${end}` },
                redirect: "follow",
                signal: t._abortController.signal,
              });
              const expectedRange = `bytes ${start}-${end}/${total}`;
              if (res.status !== 206 || res.headers.get("content-range") !== expectedRange) {
                await res.body?.cancel?.();
                throw new Error("Google Drive did not honor the requested byte range");
              }
              const rct = (res.headers.get("content-type") || "").toLowerCase();
              if (rct.includes("text/html")) {
                await res.body?.cancel?.();
                throw new Error("HTML interstitial on chunk request (session expired)");
              }
              activeWorkers++;
              const reader = res.body.getReader();
              let pos = start;
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  await fileHandle.write(
                    Buffer.from(value),
                    0,
                    value.length,
                    pos,
                  );
                  pos += value.length;
                  written += value.length;
                  downloadedBytes += value.length;
                }
              } finally {
                activeWorkers--;
                await reader.cancel().catch(() => {});
              }
              if (written !== end - start + 1) throw new Error("Google Drive returned a truncated range");
              break;
            } catch (err) {
              // Roll back partial progress when a chunk fails mid-stream and
              // gets retried from its start — otherwise downloadedBytes
              // double-counts and progress/ETA go haywire.
              downloadedBytes -= written;
              if (t.state === "cancelled") break;
              if (attempt === 2) {
                failed = true;
                console.error(`GDrive chunk ${idx} failed:`, err.message);
              } else
                await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
            }
          }
        }
      }

      await Promise.all(Array.from({ length: maxGDriveWorkers }, () => worker()));
      if (failed) throw new Error("One or more chunks failed after retries");
    } else {
      // ---- Simple streamed download (small files / no range support) ----
      const res = await fetch(downloadUrl, {
        headers: reqHeaders,
        redirect: "follow",
        signal: t._abortController.signal,
      });
      if (!res.ok) throw new Error(`Google returned HTTP ${res.status}`);
      t.total = Number(res.headers.get("content-length")) || null;

      let lastBytes = 0;
      speedMeter = setInterval(() => {
        t.speed = downloadedBytes - lastBytes;
        lastBytes = downloadedBytes;
        t.downloaded = downloadedBytes;
        if (t.total) t.progress = Math.round((downloadedBytes / t.total) * 100);
        t.eta =
          t.speed > 0 && t.total
            ? Math.round((t.total - downloadedBytes) / t.speed)
            : null;
        broadcastTasks();
      }, 1000);

      const reader = res.body.getReader();
      while (true) {
        if (t.state === "cancelled") {
          await reader.cancel();
          break;
        }
        if (t.state === "paused") {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        const { done, value } = await reader.read();
        if (done) break;
        await fileHandle.write(Buffer.from(value));
        downloadedBytes += value.length;
      }
    }

    clearInterval(speedMeter);
    await fileHandle.close();
    fileHandle = null;

    if (t.state === "cancelled") {
      await fsp.unlink(destPath).catch(() => {});
      tasks.delete(taskId);
    } else if (
      t.total &&
      downloadedBytes < Math.min(1024 * 1024, t.total * 0.01)
    ) {
      // Sanity check: a "complete" 37KB result for a 4GB file means we saved
      // Google's HTML confirmation page. Fail loudly instead of lying.
      await fsp.unlink(destPath).catch(() => {});
      t.state = "error";
      t.error = `Downloaded ${downloadedBytes} bytes but the file is ${formatBytesSafe(t.total)}. Google served an HTML page instead of the file — try re-copying the share link.`;
    } else {
      t.state = "complete";
      t.progress = 100;
      t.speed = 0;
      t.eta = null;
    }
    broadcastTasks();
  } catch (error) {
    if (speedMeter) clearInterval(speedMeter);
    if (fileHandle) await fileHandle.close().catch(() => {});
    if (t.state === "cancelled") {
      await fsp.unlink(destPath).catch(() => {});
      tasks.delete(taskId);
      return;
    }
    t.state = "error";
    t.error = error.message;
    t.speed = 0;
    broadcastTasks();
  }
}

// 1. Download Endpoint (Direct URLs, GDrive & Magnet Links)
app.post("/api/download", async (req, res) => {
  const body = requestBody(req);
  const {
    url,
    fileName,
    headers = {},
    category = "General",
  } = body;
  const split = clampInt(body.split, 1, 16, clampInt(appConfig.defaultSplit, 1, 16, 16));
  const maxConnectionPerServer = clampInt(
    body.maxConnectionPerServer,
    1,
    16,
    split,
  );
  if (!url) return res.status(400).json({ error: "URL is required" });

  const rawUrl = String(url).trim();

  // Server-side dedup: if the same URL is already downloading or queued,
  // reject the duplicate instead of creating a second task for the same file.
  for (const t of tasks.values()) {
    if (t.url === rawUrl && t.state !== "complete" && t.state !== "error" &&
        t.state !== "failed" && t.state !== "cancelled") {
      return res.status(409).json({
        error: "This URL is already being downloaded.",
        existingId: t.id,
      });
    }
  }

  // Strict validation: rejects non-http(s) schemes, missing hosts, and
  // magnet links that don't carry a real info hash. The old regex accepted
  // any string starting with "http://" including "http://" with no host.
  const urlCheck = validateDownloadUrl(rawUrl);
  if (!urlCheck.ok) {
    return res.status(400).json({ error: urlCheck.error });
  }
  if (!rawUrl.startsWith("magnet:?")) {
    try {
      await assertPublicHttpUrl(rawUrl);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }

  // HLS playlists must go through the segment-merging engine. Posting an
  // .m3u8 URL to aria2 just downloads the ~37KB text manifest and saves it
  // with a video extension — which looked like "100MB video downloaded as
  // 36KB". Route by path extension (and .m3u8 in query values used by some
  // tokenized CDNs).
  if (!rawUrl.startsWith("magnet:?")) {
    let isHlsUrl = false;
    try {
      const parsed = new URL(rawUrl);
      isHlsUrl =
        /\.m3u8$/i.test(parsed.pathname) ||
        /(?:^|[?&])(?:url|file|path)=[^&]*\.m3u8(?:[?&]|$)/i.test(parsed.search);
    } catch {}
    if (isHlsUrl) {
      return startHlsDownload(
        {
          url: rawUrl,
          fileName: fileName || "hls_video_" + Date.now() + ".mp4",
          headers,
          category: category === "General" ? "Videos" : category,
          split: body.split,
        },
        res,
      );
    }
  }

  const isMagnet = rawUrl.startsWith("magnet:?");
  let resolvedUrl = rawUrl;
  let resolvedName = fileName;

  // Google Drive special handling — matches drive. AND docs.google.com links.
  // Drive files are downloaded by our OWN Node engine (not aria2) because
  // Google's CookieMismatch redirect breaks every aria2 header handoff.
  // Google Drive special handling — matches drive./docs.google.com AND the
  // direct drive.usercontent.google.com/download links copied from browsers.
  // CRITICAL: usercontent do NOT match "drive.google.com", so they used
  // to fall through to aria2, which saved Google's ~37KB HTML confirmation
  // page as the "file".
  let isGDriveLink = false;
  if (!isMagnet) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      isGDriveLink = ["drive.google.com", "docs.google.com", "drive.usercontent.google.com"].includes(host);
    } catch {}
  }
  if (isGDriveLink) {
    // Forward any browser cookies the caller (extension) captured — required
    // for signed-in / restricted files and one-time usercontent links.
    const incomingCookie = headers?.cookie || headers?.Cookie || null;
    const gdrive = await resolveGoogleDriveUrl(rawUrl, incomingCookie);
    if (!gdrive?.ok) {
      // Structured error so the UI can distinguish private / auth-required / etc.
      return res.status(422).json({
        error: gdrive?.message || "Could not resolve this Google Drive link.",
        reason: gdrive?.reason || "unknown",
      });
    }
    const gdriveCookie = gdrive.cookie; // <-- Added: extract cookie from resolved URL
    const safeName = sanitizeFileName(
      fileName || gdrive.fileName || `gdrive_${Date.now()}.bin`,
    );
    const id = `gdrive-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const abortController = new AbortController();
    let gdriveCancelResolve;
    tasks.set(id, {
      id,
      url: rawUrl,
      fileName: safeName,
      originalFileName: safeName,
      state: "downloading",
      progress: 0,
      downloaded: 0,
      total: null,
      split: clampInt(split, 1, 16, 16),
      category,
      backend: "GDrive Engine",
      isGDrive: true,
      speed: 0,
      connections: 1,
      _abortController: abortController,
      _cancelPromise: new Promise((r) => { gdriveCancelResolve = r; }),
      _retry: {
        endpoint: "/api/download",
        payload: {
          url: rawUrl,
          fileName,
          split,
          maxConnectionPerServer,
          headers,
          category,
        },
      },
    });
    res.json({ id });
    broadcastTasks();
    downloadGDriveFile(id, gdrive.url, gdriveCookie, safeName)
      .finally(() => { try { gdriveCancelResolve?.(); } catch {} });
    return;
  }

  if (isMagnet) {
    try {
      const parsedMag = new URL(rawUrl);
      const dn = parsedMag.searchParams.get("dn");
      if (dn) resolvedName = decodeURIComponent(dn);
    } catch {}
  }

  const safeName = sanitizeFileName(
    resolvedName ||
      (isMagnet
        ? "BitTorrent Magnet"
        : path.basename(new URL(rawUrl).pathname) || "downloaded.file"),
  );
  const id = `task-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

  const norm = normalizeHeaders(headers); // must exist before the Range probe below (was used before declaration -> silent TDZ ReferenceError)

  // Multi-connection capability probe: aria2 can only parallelize a download
  // when the server answers Range requests (Accept-Ranges). If it doesn't,
  // all 16 "connections" collapse into ONE stream and splitting cannot
  // multiply the speed — worth surfacing in the UI instead of guessing.
  let rangeSupported = null;
  let probeHost = null;
  try {
    probeHost = new URL(rawUrl).hostname;
    const cached = probeHost ? getCachedRangeSupport(probeHost) : null;
    if (cached !== null) {
      rangeSupported = cached;
    } else {
      const probe = await fetchPublicUrl(rawUrl, {
        method: "HEAD",
        headers: {
          "User-Agent": norm["User-Agent"],
          Accept: "*/*",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
        signal: AbortSignal.timeout(5000),
      });
      const accepts = String(
        probe.headers.get("accept-ranges") || "",
      ).toLowerCase();
      rangeSupported = probe.ok && accepts.includes("bytes");
      probe.body?.cancel?.().catch?.(() => {});
      if (probeHost) setCachedRangeSupport(probeHost, !!rangeSupported);
    }
  } catch {
    rangeSupported = null;
  } // unknown — let aria2 try anyway

  tasks.set(id, {
    id,
    url: resolvedUrl,
    fileName: safeName,
    originalFileName: safeName,
    state: "starting",
    progress: 0,
    downloaded: 0,
    total: null,
    split: Number(split),
    maxConnectionPerServer: Number(maxConnectionPerServer),
    category,
    isTorrent: isMagnet,
    backend: "aria2",
    rangeSupported,
    speed: 0,
    connections: 0,
  });

  // Anti-hotlink fix: many CDNs (vidssave, streamtape, googlevideo mirrors...)
  // answer plain aria2 requests with HTTP 403 unless the request carries a
  // plausible browser fingerprint. When the caller didn't supply one, derive
  // Referer/Origin from the download URL itself so the host sees its own site.
  let taskHostname = null;
  try {
    const u = new URL(resolvedUrl);
    if (!norm["Referer"]) norm["Referer"] = `${u.protocol}//${u.host}/`;
    if (!norm["Origin"]) norm["Origin"] = `${u.protocol}//${u.host}`;
    taskHostname = u.hostname.toLowerCase();
  } catch {}

  const headerArr = [];
  // Note: GDrive requests return earlier with their own cookie handling
  // (downloadGDriveFile), so no gdriveCookie is needed on this aria2 path.
  for (const [k, v] of Object.entries(norm)) {
    if (v == null || v === "" || k.toLowerCase() === "user-agent") continue;
    headerArr.push(`${k}: ${v}`);
  }

  // In server.js inside app.post('/api/download')
  // Update the opts payload sent to aria2:

  const opts = {
    dir: appConfig.downloadDir,
    // Collision policy fix: allow-overwrite=true + auto-file-renaming=false
    // (the old end state) meant a filename collision SILENTLY CLOBBERED an
    // existing file. New downloads now rename on collision instead; the
    // resume/retry path below still forces overwrite+no-renaming so a retry
    // reuses its own partial file.
    "allow-overwrite": "false",
    "auto-file-renaming": "true",
    continue: "true",
    "connect-timeout": "15",
    timeout: "30",
    "optimize-concurrent-downloads": "true", // Dynamically raises split as speed grows
    "conditional-get": "true", // Resume-friendly, avoids re-downloading unchanged data
    "http-accept-gzip": "true", // Compressed transfer where server supports it
    "bt-tracker": DEFAULT_BT_TRACKERS,
    "enable-dht": "true",
    "enable-peer-exchange": "true",
    "bt-enable-lpd": "true",
    "bt-max-peers": "150",
    // Torrent speed fix: hint the swarm speed so aria2 connects to more peers
    "bt-request-peer-speed-limit": "0",
    "follow-torrent": "true",
    "bt-min-crypto-level": "plain",
    "bt-require-crypto": "false",
    "seed-time": "0",
    "user-agent": norm["User-Agent"],
  };

  if (headerArr.length > 0) opts.header = headerArr;

  if (!isMagnet) {
    opts.out = safeName;
    const effSplit = Math.min(16, Number(split) || 16);
    opts.split = String(effSplit);
    // Apply the per-host connection cap (if configured) on top of the requested
    // value, taking the smaller of the two. The intent is to let a user clamp
    // a known slow host without losing speed for other hosts.
    const requested = Math.min(16, Number(maxConnectionPerServer) || 16);
    const hostCap = taskHostname
      ? appConfig.perHostMaxConnections?.[taskHostname]
      : undefined;
    const effMaxConn = hostCap
      ? Math.min(requested, hostCap)
      : requested;
    opts["max-connection-per-server"] = String(effMaxConn);
    opts["min-split-size"] = "1M"; // Smaller chunks = better parallel utilization
    opts["piece-length"] = "1M"; // Match min-split-size for finer parallelism
    opts["socket-recv-buffer-size"] = "4M";
    // NOTE: no stream-piece-selector override — aria2's default 'geom' gives best throughput
    opts["lowest-speed-limit"] = "0"; // Never auto-abort slow connections
    opts["max-tries"] = "8";
    opts["retry-wait"] = "1";
    // disk-cache and max-overall-download-limit are GLOBAL aria2 options and
    // cannot be passed per-download; passing them makes aria2 reject addUri.
    // They are configured once on the daemon in main.js instead.
    // NOTE: duplicate "max-connection-per-server" assignment and the
    // contradictory "auto-file-renaming": "false" that used to live here were
    // removed — both are set once above / in the task-resume path.
  }

  // Torrent fix: BT downloads resume against an existing folder and FAIL with
  // errorCode=13 ("file exists, but a control file (*.aria2) does not exist")
  // when allow-overwrite is off. BT payload is content-addressed, so letting
  // aria2 overwrite/truncate here is safe — and matches the /api/torrent path.
  if (isMagnet) {
    opts["allow-overwrite"] = "true";
    opts["auto-file-renaming"] = "false";
    // Allow the prompt to tune bt-max-peers (50..200) per task. The Add modal
    // sends the HTTP split value (1..16), so lift it into the healthy peer
    // range instead of starving the swarm with 16 peers.
    const rawPeers = Number(maxConnectionPerServer) || Number(split) || 150;
    const peers = Number.isFinite(rawPeers)
      ? Math.max(50, Math.min(500, Math.round(rawPeers)))
      : 150;
    opts["bt-max-peers"] = String(peers);
  }

  const ariaResult = await aria2Request("aria2.addUri", [[resolvedUrl], opts]);
  if (ariaResult?.result) {
    const entry = tasks.get(id);
    if (!entry || entry.state === "cancelled") {
      await aria2Request("aria2.forceRemove", [ariaResult.result]);
      await aria2Request("aria2.removeDownloadResult", [ariaResult.result]);
      return res.status(409).json({ error: "Download was cancelled before startup completed." });
    }
    entry.aria2 = { gid: ariaResult.result };
    entry.options = opts;
    entry.state = "managed-by-aria2";
  } else {
    tasks.delete(id);
    return res.status(502).json({
      error: ariaResult?.error?.message || "Failed to start in aria2",
    });
  }

  broadcastTasks();
  res.json({ id });
});

// 2. Local Torrent File Handler
app.post("/api/torrent", async (req, res) => {
  const { torrentBase64, fileName, category = "Torrents" } = requestBody(req);
  if (!torrentBase64)
    return res.status(400).json({ error: "Torrent data required" });

  const id = `task-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const safeName = sanitizeFileName(fileName || "Torrent Package");

  tasks.set(id, {
    id,
    url: "file.torrent",
    fileName: safeName,
    originalFileName: safeName,
    state: "starting",
    progress: 0,
    downloaded: 0,
    total: null,
    category,
    isTorrent: true,
    backend: "aria2",
    speed: 0,
    connections: 0,
    _torrentBase64: torrentBase64,
  });

  // In server.js inside app.post('/api/download') and app.post('/api/torrent')
  const opts = {
    dir: appConfig.downloadDir,
    "bt-tracker": DEFAULT_BT_TRACKERS,
    "enable-dht": "true",
    "enable-peer-exchange": "true",
    "bt-enable-lpd": "true",
    "bt-max-peers": "200",
    // Do not force sequential piece selection: it prevents aria2 from using
    // multiple peers concurrently and causes the stalled/very-low-speed state.
    "force-sequential": "false",
    // Do not impose a fabricated peer-speed threshold; slower peers are still
    // useful and are often the only peers available in a sparse swarm.
    "bt-tracker-connect-timeout": "10",
    "bt-tracker-interval": "60",
    "bt-enable-hook-after-hash-check": "true",
    // max-overall-download-limit is a daemon-wide option (set in main.js);
    // max-download-limit is legitimately per-download.
    "max-download-limit": "0",
    // Leave the peer speed hint unset. A fabricated 10M value can make aria2
    // overestimate the swarm and behave poorly on slow or private torrents.
    "bt-min-crypto-level": "plain",
    "bt-require-crypto": "false",
    "seed-time": "0",
    // Torrent-specific fixes:
    "bt-detach-seed-only": "true", // Don't count seeding torrents against download slots
    "follow-torrent": "true", // Follow magnet metadata -> real payload
    "allow-overwrite": "true",
    "auto-file-renaming": "false",
    "file-allocation": "none", // Start downloading immediately, no pre-alloc stall
    "max-connection-per-server": "16",
  };

  const ariaResult = await aria2Request("aria2.addTorrent", [
    torrentBase64,
    [],
    opts,
  ]);
  if (ariaResult?.result) {
    const entry = tasks.get(id);
    if (!entry || entry.state === "cancelled") {
      await aria2Request("aria2.forceRemove", [ariaResult.result]);
      await aria2Request("aria2.removeDownloadResult", [ariaResult.result]);
      return res.status(409).json({ error: "Torrent was cancelled before startup completed." });
    }
    entry.aria2 = { gid: ariaResult.result };
    entry.options = opts;
    entry.state = "managed-by-aria2";
  } else {
    tasks.delete(id);
    return res.status(502).json({
      error: ariaResult?.error?.message || "Invalid .torrent file",
    });
  }

  broadcastTasks();
  res.json({ id });
});

// 3. Task Action Controls (Pause / Resume / Cancel + Hard File Cleanup)
app.post("/api/task/:id/pause", async (req, res) => {
  const t = tasks.get(req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: "Task not found" });
  if (TERMINAL_STATES.has(t.state)) {
    return res.status(409).json({ ok: false, error: "Task is already finished" });
  }

  if (t.isHls || t.isGDrive) {
    // Native engines: workers check t.state each loop iteration
    t.state = "paused";
    t.speed = 0;
    t.eta = null;
  } else if (t.aria2?.gid) {
    const paused = await aria2Request("aria2.forcePause", [t.aria2.gid]);
    if (!paused?.result) {
      return res.status(502).json({
        ok: false,
        error: paused?.error?.message || "aria2 could not pause this task",
      });
    }
    t.state = "paused";
    t.speed = 0;
    t.eta = null;
  } else {
    return res.status(409).json({ ok: false, error: "Task has not started yet" });
  }
  broadcastTasks();
  res.json({ ok: true });
});

// Retry a failed native-engine task (HLS / GDrive) by re-submitting its
// original request through the public endpoint. The worker that errored has
// already exited, so flipping state alone would hang forever.
async function retryNativeTask(t) {
  if (!t._retry?.endpoint || !t._retry?.payload) {
    return { ok: false, error: "This task cannot be restarted. Please add the link again." };
  }
  const response = await fetch(`http://127.0.0.1:${port}${t._retry.endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(t._retry.payload),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.id) {
    return { ok: false, error: result.error || `Retry failed (HTTP ${response.status})` };
  }
  tasks.delete(t.id);
  broadcastTasks();
  return { ok: true, id: result.id };
}

app.post("/api/task/:id/resume", async (req, res) => {
  const t = tasks.get(req.params.id);
  if (!t) return res.json({ ok: false });

  if (t.isHls || t.isGDrive) {
    if (t.state === "paused") {
      t.state = "downloading";
    } else if (t.state === "error" || t.state === "failed") {
      const retried = await retryNativeTask(t);
      if (!retried.ok) return res.status(502).json(retried);
      return res.json({ ok: true, id: retried.id });
    }
  } else if (t.state === "error" || t.state === "failed") {
    // Re-queue aborted download with a fresh GID.
    // Retry fix: reuse the ORIGINAL options (Referer/Origin/cookies/UA) — the
    // previous version rebuilt bare opts here, so hotlink-protected hosts
    // rejected every retry with 403 even when the first attempt had worked.
    const safeName = t.fileName || "downloaded.file";
    const opts = {
      ...(t.options || {}),
      dir: appConfig.downloadDir,
      out: safeName,
      "allow-overwrite": "true",
      continue: "true",
      split: String(t.split || 16),
      "max-connection-per-server": String(t.maxConnectionPerServer || 16),
      "min-split-size": "1M",
      "socket-recv-buffer-size": "4M",
      "lowest-speed-limit": "0",
      "max-tries": "8",
      "retry-wait": "1",
    };
    if (t.isTorrent && !/^magnet:/i.test(t.url || "")) delete opts.out;
    // Never resume into a renamed copy if the partial file still exists
    opts["auto-file-renaming"] = "false";

    const ariaResult = t._torrentBase64
      ? await aria2Request("aria2.addTorrent", [t._torrentBase64, [], opts])
      : await aria2Request("aria2.addUri", [[t.url], opts]);
    if (ariaResult?.result) {
      t.aria2 = { gid: ariaResult.result };
      t.state = "managed-by-aria2";
      t.error = null;
    } else {
      return res.status(502).json({
        ok: false,
        error: ariaResult?.error?.message || "Could not restart download in aria2",
      });
    }
  } else if (t.aria2?.gid) {
    await aria2Request("aria2.unpause", [t.aria2.gid]);
    t.state = "downloading";
  }

  broadcastTasks();
  res.json({ ok: true });
});
// Bulk actions: pause / resume / clear-completed — used by the toolbar buttons
// that the main UI exposes but the server never wired up.
async function bulkSend(action) {
  const out = { ok: 0, skipped: 0, failed: 0 };
  for (const t of tasks.values()) {
    try {
      if (action === "pause") {
        if (TERMINAL_STATES.has(t.state)) {
          out.skipped++;
        } else if (t.isHls || t.isGDrive) {
          // Workers self-poll t.state, just flip the flag
          if (t.state === "downloading" || t.state === "active" || t.state === "managed-by-aria2") {
            t.state = "paused";
            t.speed = 0;
            t.eta = null;
            out.ok++;
          } else out.skipped++;
        } else if (t.aria2?.gid) {
          const paused = await aria2Request("aria2.forcePause", [t.aria2.gid]);
          if (paused?.result) {
            t.state = "paused";
            t.speed = 0;
            t.eta = null;
            out.ok++;
          } else out.failed++;
        } else out.skipped++;
      } else if (action === "resume") {
        if (t.isHls || t.isGDrive) {
          if (t.state === "paused") {
            t.state = "downloading";
            out.ok++;
          } else if (t.state === "error" || t.state === "failed") {
            const retried = await retryNativeTask(t);
            if (retried.ok) out.ok++;
            else out.failed++;
          } else out.skipped++;
        } else if (t.state === "error" || t.state === "failed") {
          // Re-queue with same options as the per-task resume path
          const safeName = t.fileName || "downloaded.file";
          const opts = {
            ...(t.options || {}),
            dir: appConfig.downloadDir,
            out: safeName,
            "allow-overwrite": "true",
            continue: "true",
            split: String(t.split || 16),
            "max-connection-per-server": String(t.maxConnectionPerServer || 16),
            "min-split-size": "1M",
            "socket-recv-buffer-size": "4M",
            "lowest-speed-limit": "0",
            "max-tries": "8",
            "retry-wait": "1",
            "auto-file-renaming": "false",
          };
          if (t.isTorrent && !/^magnet:/i.test(t.url || "")) delete opts.out;
          const ariaResult = t._torrentBase64
            ? await aria2Request("aria2.addTorrent", [t._torrentBase64, [], opts])
            : await aria2Request("aria2.addUri", [[t.url], opts]);
          if (ariaResult?.result) {
            t.aria2 = { gid: ariaResult.result };
            t.state = "managed-by-aria2";
            t.error = null;
            out.ok++;
          } else out.failed++;
        } else if (t.aria2?.gid) {
          await aria2Request("aria2.unpause", [t.aria2.gid]);
          t.state = "downloading";
          out.ok++;
        } else out.skipped++;
      }
    } catch {
      out.failed++;
    }
  }
  broadcastTasks();
  return out;
}

app.post("/api/all/pause", async (_req, res) => {
  res.json(await bulkSend("pause"));
});
app.post("/api/all/resume", async (_req, res) => {
  res.json(await bulkSend("resume"));
});
// "Clear finished" — drop completed/error/cancelled tasks from the list but
// never touch files on disk; the user explicitly opted in via the toolbar.
app.post("/api/completed/clear", async (_req, res) => {
  let removed = 0;
  for (const [id, t] of tasks.entries()) {
    if (
      t.state === "complete" ||
      t.state === "error" ||
      t.state === "failed" ||
      t.state === "cancelled" ||
      t.state === "removed"
    ) {
      tasks.delete(id);
      removed++;
    }
  }
  broadcastTasks();
  res.json({ ok: true, removed });
});

app.post("/api/task/:id/cancel", async (req, res) => {
  const id = req.params.id;
  const t = tasks.get(id);
  if (!t) return res.json({ ok: true });

  const gid = t.aria2?.gid;

  // Finished/failed tasks: this is "remove from list", never delete the file.
  if (TERMINAL_STATES.has(t.state)) {
    if (gid) {
      await aria2Request("aria2.removeDownloadResult", [gid]).catch(() => {});
    }
    tasks.delete(id);
    broadcastTasks();
    return res.json({ ok: true, removed: true });
  }

  const previousState = t.state;
  t.state = "cancelled";
  t.speed = 0;
  t._abortController?.abort();

  if (gid) {
    const removed = await aria2Request("aria2.forceRemove", [gid]);
    if (!removed?.result) {
      // GID may already be gone from aria2's active list — treat that as
      // removed instead of blocking the user from clearing the row.
      const errCode = String(removed?.error?.code ?? "");
      if (errCode !== "1" && errCode !== "3") {
        t.state = previousState;
        return res.status(502).json({
          ok: false,
          error: removed?.error?.message || "aria2 could not cancel this task",
        });
      }
    }
    await aria2Request("aria2.removeDownloadResult", [gid]).catch(() => {});
  }

  if ((t.isHls || t.isGDrive) && t._cancelPromise) await t._cancelPromise;

  if (t.filePath) {
    const safe = resolveInsideDownloadDir(appConfig.downloadDir, path.basename(t.filePath));
    if (safe) await fsp.unlink(safe).catch(() => {});
  } else if (gid) {
    const targetDir = t.options?.dir || appConfig.downloadDir;
    const target = resolveInsideDownloadDir(targetDir, t.fileName);
    if (target) {
      await fsp.unlink(target).catch(() => {});
      await fsp.unlink(`${target}.aria2`).catch(() => {});
    }
  }

  tasks.delete(id);
  broadcastTasks();
  res.json({ ok: true });
});

// 4. WebSocket Broadcast
let lastBroadcastPayload = "";
function broadcastTasks() {
  if (wss.clients.size === 0) return;
  const data = JSON.stringify({
    type: "TASKS_UPDATE",
    tasks: [...tasks.values()].map(publicTask),
  });
  if (data === lastBroadcastPayload) return;
  lastBroadcastPayload = data;
  wss.clients.forEach((c) => {
    if (c.readyState === 1 && c.bufferedAmount < 1024 * 1024) c.send(data);
  });
}

wss.on("connection", (ws) => {
  lastBroadcastPayload = "";
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("error", () => {});
  ws.send(
    JSON.stringify({ type: "TASKS_UPDATE", tasks: [...tasks.values()].map(publicTask) }),
  );
});

// Reap dead WebSocket clients so broadcasts don't accumulate zombies.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, 30_000).unref();

// Reconciliation: when LSDM restarts, in-memory `tasks` is empty even though
// aria2 auto-resumed everything from --save-session. Without this, the user
// sees "0 downloads" while aria2 is happily chewing through 4GB. We pull the
// active aria2 task list on boot, attach a `tasks` entry per recovered GID,
// and let the normal polling loop fill in live stats.
async function syncTasksFromAria2BootOnce(attempt = 0) {
  try {
    // aria2 returns active+waiting+done. We only care about non-terminal
    // ones; anything in the "removed" list gets reaped on the next GC pass.
    const resp = await aria2Request("aria2.getGlobalStat");
    if (!resp?.result) {
      if (attempt < 15) setTimeout(() => syncTasksFromAria2BootOnce(attempt + 1), 1000).unref();
      return;
    }
    const numActive = Number(resp.result.numActive) || 0;
    const numWaiting = Number(resp.result.numWaiting) || 0;
    const total = numActive + numWaiting;
    if (total === 0) return;
    // aria2.tellActive + aria2.tellWaiting (num=1000 means up to 1000 rows) so we
    // enumerate the live tasks. We deliberately cap both fetches to 1000 rows
    // because anything beyond that would already blow past our UI rendering
    // budget anyway.
    const [active, waiting] = await Promise.all([
      aria2Request("aria2.tellActive", [
        ["gid", "status", "totalLength", "completedLength", "downloadSpeed",
         "connections", "bittorrent", "files", "numSeeders", "dir", "followedBy"],
      ]),
      aria2Request("aria2.tellWaiting", [
        0,
        1000,
        ["gid", "status", "totalLength", "completedLength", "downloadSpeed",
         "connections", "bittorrent", "files", "numSeeders", "dir", "followedBy"],
      ]),
    ]);
    for (const source of [active?.result || [], waiting?.result || []]) {
      for (const s of source) {
        const gid = s.gid;
        if (!gid) continue;
        // Skip if we've somehow already attached a record (shouldn't happen
        // on a fresh boot, but defends against a double-call race).
        if ([...tasks.values()].some((t) => t.aria2?.gid === gid)) continue;
        const firstFile = Array.isArray(s.files) && s.files[0] && s.files[0].path
          ? path.basename(s.files[0].path)
          : "downloaded.file";
        const safeName = sanitizeFileName(firstFile);
        const recoveredName = sanitizeFileName(s.bittorrent?.info?.name || safeName);
        const id = `task-${gid}`;
        tasks.set(id, {
          id,
          gid, // legacy alias; harmless and used by lookup helpers
          url: s.bittorrent?.info?.name || firstFile,
          fileName: recoveredName,
          originalFileName: recoveredName,
          state: s.status || "active",
          progress: s.totalLength
            ? Math.round((Number(s.completedLength) / Number(s.totalLength)) * 100)
            : 0,
          downloaded: Number(s.completedLength) || 0,
          total: Number(s.totalLength) || null,
          split: Number(s.connections) || 16,
          category: s.bittorrent ? "Torrents" : "General",
          isTorrent: !!s.bittorrent,
          backend: "aria2",
          aria2: { gid },
          speed: Number(s.downloadSpeed) || 0,
          connections: Number(s.connections) || 0,
          seeders: Number(s.numSeeders) || 0,
          // Mark as recovered so the UI can label it if it wants to.
          recovered: true,
        });
      }
    }
  } catch (err) {
    console.warn("[lsdm] syncTasksFromAria2BootOnce failed:", err?.message || err);
  }
}

// Wait briefly for aria2 to be reachable before the sync; avoids a race where
// the server starts listening before main.js' spawn call has bound 6800.
setTimeout(syncTasksFromAria2BootOnce, 600).unref();

// 5. Active Task Monitor Loop
// Performance fix: poll all aria2 tasks in parallel batches of 20 at a time
// instead of sequentially (one await per task). Maintains the 400ms tick but
// reduces wall-clock time from N*~40ms to ~40ms total even with 100 tasks.
let pollRunning = false;
setInterval(async () => {
  if (pollRunning) return;
  pollRunning = true;
  try {
    // Only poll tasks that can still change. Terminal tasks were previously
    // polled forever, generating an RPC + full WS broadcast every 400ms even
    // when the app was completely idle.
    const activeTasks = [...tasks.values()].filter(
      (t) => t.aria2?.gid && !TERMINAL_STATES.has(t.state),
    );
    if (activeTasks.length === 0) return;

    const fields = [
    "status", "totalLength", "completedLength", "downloadSpeed",
    "connections", "bittorrent", "files", "numSeeders",
    "followedBy", "errorMessage", "errorCode",
  ];

    const statusByGid = new Map();
    for (let index = 0; index < activeTasks.length; index += 20) {
      const batch = activeTasks.slice(index, index + 20);
      const results = await Promise.all(batch.map(async (task) => ({
        gid: task.aria2.gid,
        response: await aria2Request("aria2.tellStatus", [task.aria2.gid, fields]),
      })));
      for (const item of results) statusByGid.set(item.gid, item.response?.result || null);
    }

    for (const t of activeTasks) {
      if (t.state === "cancelled") continue;
      const s = statusByGid.get(t.aria2.gid);
      if (!s) continue;

    if (s.followedBy && s.followedBy.length > 0) {
      t.aria2.gid = s.followedBy[0];
      continue;
    }

    t.state = s.status || t.state;
    t.total = Number(s.totalLength) || t.total;
    t.downloaded = Number(s.completedLength) || t.downloaded;
    t.progress = t.total ? Math.round((t.downloaded / t.total) * 100) : 0;
    t.speed =
      t.state === "complete" || t.state === "paused" || t.state === "error"
        ? 0
        : Number(s.downloadSpeed) || 0;
    t.connections =
      t.state === "complete" || t.state === "paused" || t.state === "error"
        ? 0
        : Number(s.connections) || Number(s.numSeeders) || 0;
    t.seeders = Number(s.numSeeders) || 0;
    if (t.speed > 0 && t.total && t.downloaded < t.total) {
      t.eta = Math.round((t.total - t.downloaded) / t.speed);
    } else {
      t.eta = null;
    }

    if (s.errorMessage) {
      if (s.errorCode === "22" && /status=403/.test(s.errorMessage)) {
        t.error =
          "Access denied (403). The link may have expired or requires a Referer/Cookie from the source site. Re-capture the link and retry.";
      } else if (s.errorCode === "22" && /status=404/.test(s.errorMessage)) {
        t.error = "File not found (404). The link has expired on the server.";
      } else if (
        s.errorCode === "13" &&
        /control file|allow-overwrite/i.test(s.errorMessage)
      ) {
        t.error =
          "An existing file/folder with this name has no resume data (.aria2). Delete it from the downloads folder or cancel this task and re-add it to start fresh.";
      } else {
        t.error = s.errorMessage;
      }
    } else if (t.error) {
      t.error = null;
    }

    if (s.bittorrent?.info?.name) {
      const safeTorrentName = sanitizeFileName(s.bittorrent.info.name);
      if (safeTorrentName !== t.fileName) {
        t.fileName = safeTorrentName;
        t.originalFileName = safeTorrentName;
        t.fileNameRevision = (t.fileNameRevision ?? 0) + 1;
      }
      t.isTorrent = true;
    } else if (Array.isArray(s.files) && s.files[0]?.path) {
      const resolved = sanitizeFileName(path.basename(s.files[0].path));
      if (resolved && resolved !== t.fileName) {
        t.fileName = resolved;
        t.fileNameRevision = (t.fileNameRevision ?? 0) + 1;
      }
    }
  }

    broadcastTasks();
  } catch (error) {
    console.warn("[lsdm] aria2 polling loop failed:", error?.message || error);
  } finally {
    pollRunning = false;
  }
}, 400);

server.on("error", (err) => {
  // Crash fix: an EADDRINUSE used to be an unhandled 'error' event that took
  // down the whole app (white window, no logs). Fail loudly but stay alive —
  // the UI is served from this process, so killing it is strictly worse.
  if (err.code === "EADDRINUSE") {
    console.error(
      `[LSDM] FATAL: port ${port} is already in use (another LSDM instance or an unrelated app?). Free the port or set PORT=<other> and restart. The UI at http://127.0.0.1:${port} will NOT load.`,
    );
  } else {
    console.error("[LSDM] Server error:", err);
  }
});

function applySavedSpeedLimit(attempt = 0) {
  const bytes = Number(appConfig.speedLimit) || 0;
  if (bytes <= 0) return;
  aria2Request("aria2.changeGlobalOption", [
    { "max-overall-download-limit": `${bytes}` },
  ])
    .then((resp) => {
      if (resp?.error && attempt < 12) {
        setTimeout(() => applySavedSpeedLimit(attempt + 1), 1000);
      }
    })
    .catch(() => {
      if (attempt < 12) setTimeout(() => applySavedSpeedLimit(attempt + 1), 1000);
    });
}

// Bind host is overridable (HOST=0.0.0.0 for the Docker image) — defaults to loopback for local use.
server.listen(port, process.env.HOST || "127.0.0.1", () => {
  console.log(`LSDM Server running at http://${process.env.HOST || "127.0.0.1"}:${port}`);
  applySavedSpeedLimit();
  if (!process.env.ARIA2_SECRET && !STANDALONE) {
    console.warn(
      "[LSDM] ARIA2_SECRET is not set yet. Download requests will wait for Electron to start aria2.",
    );
  }
});
