// extension/background.js
const API_BASE = 'http://127.0.0.1:3000';

// MV3 fix: the service worker is killed after ~30s idle, which wiped the
// in-memory Map and made detected media vanish. Media is now persisted to
// chrome.storage.session (survives worker restarts, cleared when browser closes).
let mediaStreams = new Map(); // tabId -> Array of captured media objects

let mediaLoadedPromise = null;
async function loadMedia() {
  if (mediaLoadedPromise) return mediaLoadedPromise;
  mediaLoadedPromise = (async () => {
    try {
      const stored = await chrome.storage.session.get('mediaStreams');
      // Merge instead of replacing the Map: captures that landed while the
      // async storage read was in flight live in the current Map and used to
      // be thrown away when it was reassigned.
      if (Array.isArray(stored.mediaStreams)) {
        for (const [tabId, items] of stored.mediaStreams) {
          if (!mediaStreams.has(tabId)) mediaStreams.set(tabId, items);
        }
      }
    } catch {}
  })();
  return mediaLoadedPromise;
}

function saveMedia() {
  // Persist immediately: MV3 can kill the worker before a debounce timer fires.
  chrome.storage.session
    .set({ mediaStreams: Array.from(mediaStreams.entries()) })
    .catch(() => {});
}

loadMedia();

// MV3 service workers can be killed at any time and restarted from scratch.
// A stale "↓" badge from an indefinitely-pending download would otherwise
// stay on the toolbar icon forever. Clear it at the top of every cold start.
chrome.action.setBadgeText({ text: '' }).catch(() => {});

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return 'Unknown Size';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = Number(bytes);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

// Cookie cache: per-host (URL origin) for 60s. Cookies rarely change but
// chrome.cookies.getAll on every detected media request hammers Chrome's
// cookie DB. Cached miss means just one fetch; hit = 0.
const COOKIE_TTL_MS = 60 * 1000;
const cookieCache = new Map(); // host -> { value, ts }
async function getCookiesForUrl(url) {
  let host;
  try { host = new URL(url).origin; } catch { return ''; }
  const cached = cookieCache.get(host);
  if (cached && Date.now() - cached.ts < COOKIE_TTL_MS) return cached.value;

  const value = await new Promise((resolve) => {
    try {
      chrome.cookies.getAll({ url: host }, (cookies) => {
        // Distinguish "no cookies" from API failure via lastError — a silent
        // empty string "no cookies" hides bugs (e.g. missing host permission).
        if (chrome.runtime.lastError) {
          console.warn('[LSDM] cookies.getAll failed:', chrome.runtime.lastError.message);
          return resolve('');
        }
        if (!cookies || cookies.length === 0) return resolve('');
        resolve(cookies.map(c => `${c.name}=${c.value}`).join('; '));
      });
    } catch (e) {
      console.warn('[LSDM] cookies API threw:', e?.message || e);
      resolve('');
    }
  });
  cookieCache.set(host, { value, ts: Date.now() });
  // Cap the cache to avoid unbounded growth under heavy browsing. Map preserves
  // insertion order, so the oldest key is always first — O(1) eviction.
  while (cookieCache.size > 200) {
    cookieCache.delete(cookieCache.keys().next().value);
  }
  return value;
}

// Generic CDN/player filenames carry no real title information. Treat them
// as absent so the content script falls back to the page title instead of
// naming every download "index" / "master_854x480" / "_TPL_av1".
function isGenericMediaName(name) {
  const base = String(name || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.(m3u8|mp4|webm|mkv|mov|ts|avi|m4v|m4s)(?:\.\w+)*$/i, '')
    .trim();
  if (base.length < 3) return true;
  if (/^[_\-.\d]+$/.test(base) || /^_/.test(base)) return true;
  const stripped = base
    .replace(/_TPL_[\w.-]*/gi, '')
    .replace(/(?:index|master|playlist|manifest|stream|video|media|main|output|out|source|file|download|chunklist|prog_index|rendition|auto)/gi, '')
    .replace(/\b(?:av1|vp9|hevc|h\.?26[45]|x26[45]|mp4|m3u8|ts|hd|sd|fhd|uhd|hdr|sdr|aac|opus|dash|hls)\b/gi, '')
    .replace(/\d{2,4}x\d{2,4}|\d{2,4}p?/gi, '')
    .replace(/[^a-z0-9]/gi, '');
  return stripped.length < 3;
}

function extractCleanFilename(rawUrl, headers = {}) {
  try {
    const parsed = new URL(rawUrl);
    let name = parsed.pathname.split('/').filter(Boolean).pop() || '';
    name = decodeURIComponent(name).replace(/[<>:"/\\|?*]/g, '_');
    if (name.includes('?')) name = name.split('?')[0];
    if (name && name.length > 5 && /\.(mp4|webm|mkv|m3u8|ts|mov)$/i.test(name)) {
      if (isGenericMediaName(name)) return null;
      return name;
    }
  } catch {}
  return null;
}

// Probes raw direct video (MP4/MKV/WebM) headers for true file size and filename
async function probeMediaInfo(url, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: { Referer: referer || url },
      signal: controller.signal
    });
    if (!res.ok) {
      return { size: null, sizeFormatted: 'Live Stream / Dynamic', serverName: null };
    }

    const sizeHeader = res.headers.get('content-length');
    const parsedSize = sizeHeader != null && sizeHeader !== '' ? Number(sizeHeader) : NaN;
    const size = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : null;
    const disp = res.headers.get('content-disposition');
    let name = null;

    if (disp) {
      const match = disp.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
      if (match) {
        try { name = decodeURIComponent(match[1].trim()); }
        catch { name = match[1].trim(); }
      }
    }

    return {
      size,
      sizeFormatted: size != null ? formatBytes(size) : 'Unknown Size',
      serverName: name
    };
  } catch {
    return { size: null, sizeFormatted: 'Live Stream / Dynamic', serverName: null };
  } finally {
    clearTimeout(timer);
  }
}

// Parse Master M3U8 playlist with full resolution, bandwidth, and codec data
async function parseM3U8Resolutions(masterUrl, referer) {
  try {
    const res = await fetch(masterUrl, {
      headers: { Referer: referer || masterUrl },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [{ quality: 'Auto / Adaptive', resolution: 'Master', sizeFormatted: 'HLS Stream', url: masterUrl }];
    const text = await res.text();

    if (!text.includes('#EXTM3U')) {
      return [{ quality: 'Direct Stream', resolution: 'Unknown', sizeFormatted: 'HLS Stream', url: masterUrl }];
    }

    const lines = text.split('\n');
    const variants = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        let quality = '720p HD';
        let resolution = '';

        const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
        if (resMatch) {
          resolution = resMatch[1];
          const height = parseInt(resolution.split('x')[1], 10);
          if (height >= 1080) quality = `${height}p Full HD`;
          else if (height >= 720) quality = `${height}p HD`;
          else quality = `${height}p SD`;
        }

        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        let bitRate = '';
        if (bwMatch) {
          bitRate = `${Math.round(parseInt(bwMatch[1], 10) / 1000)} kbps`;
        }

        let streamUri = lines[i + 1]?.trim();
        if (streamUri && !streamUri.startsWith('#')) {
          if (!/^https?:\/\//i.test(streamUri)) {
            streamUri = new URL(streamUri, masterUrl).href;
          }
          variants.push({
            quality,
            resolution: resolution || bitRate || 'Stream',
            sizeFormatted: bitRate ? `Bitrate: ${bitRate}` : 'HLS Segmented',
            url: streamUri
          });
        }
      }
    }

    return variants.length > 0
      ? variants
      : [{ quality: 'Master Playlist', resolution: 'Auto', sizeFormatted: 'Adaptive HLS', url: masterUrl }];
  } catch {
    return [{ quality: 'Original Stream', resolution: 'Auto', sizeFormatted: 'Adaptive HLS', url: masterUrl }];
  }
}

// Intercept Media Requests
chrome.webRequest.onHeadersReceived.addListener(
  async (details) => {
    try {
    if (!details.url || details.tabId < 0) return;
    const url = details.url;

    // Ignore tracker/ad requests + Google Drive interstitials (server resolves them)
    if (/doubleclick|google-analytics|googlesyndication|facebook\.com/i.test(url)) return;
    // Drive's virus-scan HTML page must never be captured as a "video"
    if (/drive\.usercontent\.google\.com|accounts\.google\.com/i.test(url)) return;

    const isM3U8 = /\.m3u8($|\?)/i.test(url);
    const isDirectMedia = /\.(mp4|webm|mkv|mov|avi)($|\?)/i.test(url);

    let contentType = '';
    const ctHeader = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type');
    if (ctHeader) contentType = ctHeader.value.toLowerCase();

    const isHlsHeader = contentType.includes('application/vnd.apple.mpegurl') || contentType.includes('application/x-mpegurl');
    const isVideoHeader = contentType.startsWith('video/') && !contentType.includes('mp2t');

    if (isM3U8 || isDirectMedia || isHlsHeader || isVideoHeader) {
      const tabId = details.tabId;
      if (!mediaStreams.has(tabId)) mediaStreams.set(tabId, []);

      const list = mediaStreams.get(tabId);
      // Collapse HLS trees into one entry: a player fetches the master
      // playlist AND each variant it lists. Variants are already exposed as
      // download rows under the master item, so capturing them again as
      // separate media produced duplicate rows (master_854x480, master_Master,
      // master_Master (1)). If this URL is a variant of an existing master,
      // ignore it.
      if (list.some(item => item.rawUrl === url)) return;
      const isVariantOfKnownMaster = list.some(
        item => item.isHls && Array.isArray(item.qualities) &&
          item.rawUrl !== url && item.qualities.some(q => q.url === url)
      );
      if (isVariantOfKnownMaster) return;

      const isHls = isM3U8 || isHlsHeader;
      const referer = details.initiator || url;

      let qualities = [];
      let probed = { size: null, sizeFormatted: 'Probing...', serverName: null };

      if (isHls) {
        qualities = await parseM3U8Resolutions(url, referer);
      } else {
        probed = await probeMediaInfo(url, referer);
        // Ignore tiny video chunks/ads (< 1MB)
        if (probed.size && probed.size < 1024 * 1024) return;

        const ext = (url.match(/\.(mp4|webm|mkv|mov)/i)?.[1] || 'mp4').toUpperCase();
        qualities = [{
          quality: `${ext} Direct Video`,
          resolution: ext,
          sizeFormatted: probed.sizeFormatted,
          url: url
        }];
      }

      // If the true master playlist arrives after its variants were already
      // captured (player fetch order varies), remove those standalone variants
      // now that they're represented under the master entry.
      if (isHls && qualities.length > 1) {
        const variantUrls = new Set(qualities.map(q => q.url).filter(u => u !== url));
        if (variantUrls.size > 0) {
          for (let i = list.length - 1; i >= 0; i--) {
            if (variantUrls.has(list[i].rawUrl)) list.splice(i, 1);
          }
        }
      }

      const serverProvidedName = probed.serverName && !isGenericMediaName(probed.serverName)
        ? probed.serverName
        : null;
      const cleanName = serverProvidedName || extractCleanFilename(url) || null;

      const mediaItem = {
        id: `media-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        rawUrl: url,
        isHls,
        detectedName: cleanName,
        qualities
      };

      list.push(mediaItem);
      saveMedia();

      chrome.tabs.sendMessage(tabId, { type: 'LSDM_MEDIA_DETECTED', media: list }).catch(() => {});
    }
    } catch (error) {
      console.warn('[LSDM] media detection error:', error?.message || error);
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!mediaStreams.delete(tabId)) return;
  saveMedia();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    mediaStreams.delete(tabId);
    saveMedia();
  }
});

// ---- Auto-capture regular browser downloads ----
// Intercepts Chrome's native download manager and redirects the file to LSDM
// instead. Toggleable via the popup (stored in chrome.storage.local).
let autoCaptureEnabled = true;

chrome.storage.local.get('autoCapture').then(({ autoCapture }) => {
  if (typeof autoCapture === 'boolean') autoCaptureEnabled = autoCapture;
});

const fallbackUrls = new Set();

let cancelledGids = new Map(); // Chrome download id -> timestamp
let gidsLoaded = false;
let gidsLoadPromise = null;

async function ensureCancelledGidsLoaded() {
  if (gidsLoaded) return;
  if (!gidsLoadPromise) gidsLoadPromise = loadCancelledGids();
  await gidsLoadPromise;
}

async function loadCancelledGids() {
  try {
    const stored = await chrome.storage.local.get('cancelledDownloadGids');
    if (Array.isArray(stored.cancelledDownloadGids)) {
      const now = Date.now();
      const entries = stored.cancelledDownloadGids.map((entry) => {
        const [rawId, rawTimestamp] = Array.isArray(entry) ? entry : [entry, now];
        const numericId = Number(rawId);
        const id = Number.isSafeInteger(numericId) ? numericId : rawId;
        return [id, Number(rawTimestamp) || now];
      });
      cancelledGids = new Map(entries);
      const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
      for (const [id, ts] of cancelledGids) {
        if (!Number.isFinite(ts) || ts < cutoff) cancelledGids.delete(id);
      }
    }
  } catch {}
  gidsLoaded = true;
}

let saveGidsTimer = null;
function markGidCancelled(gid) {
  cancelledGids.set(gid, Date.now());
  if (cancelledGids.size > 5000) {
    const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
    for (const [id, ts] of cancelledGids) {
      if (ts < cutoff) cancelledGids.delete(id);
    }
    while (cancelledGids.size > 5000) {
      cancelledGids.delete(cancelledGids.keys().next().value);
    }
  }
  clearTimeout(saveGidsTimer);
  saveGidsTimer = setTimeout(() => {
    chrome.storage.local.set({
      cancelledDownloadGids: Array.from(cancelledGids.entries()),
    }).catch(() => {});
  }, 500);
}

loadCancelledGids();

chrome.downloads.onCreated.addListener(async (downloadItem) => {
  if (!autoCaptureEnabled) return;
  const url = downloadItem?.finalUrl || downloadItem?.url;
  if (!url) return;

  if (downloadItem.state === 'interrupted' || downloadItem.state === 'cancelled') return;
  if (fallbackUrls.has(downloadItem.url) || fallbackUrls.has(downloadItem.finalUrl)) {
    fallbackUrls.delete(downloadItem.url);
    fallbackUrls.delete(downloadItem.finalUrl);
    return;
  }

  // 3000-failed-files FIX: Skip downloads that have already been cancelled
  // in a prior session (stored in chrome.storage.local)
  await ensureCancelledGidsLoaded();
  if (cancelledGids.has(downloadItem.id)) {
    await chrome.downloads.cancel(downloadItem.id).catch(() => {});
    await chrome.downloads.removeFile(downloadItem.id).catch(() => {});
    await chrome.downloads.erase({ id: downloadItem.id }).catch(() => {});
    return;
  }

  // The server performs active-task URL deduplication and returns its existing ID.
  if (!/^https?:\/\//i.test(url)) return;
  if (/127\.0\.0\.1:3000|localhost:3000/i.test(url)) return;

  // Only capture real files, not navigation/pixel beacons (< 100KB unknown)
  const size = downloadItem.totalBytes || 0;
  if (size > 0 && size < 100 * 1024) return;

  try {
    // Ask LSDM first. Only cancel Chrome's copy once the server has accepted
    // (or already has) the task, so an offline LSDM never kills the download.
    const cookieStr = await getCookiesForUrl(url);
    const referer = downloadItem.referrer || url;
    const baseName = String(downloadItem.filename || '').split(/[\\\\/]/).pop();
    const response = await fetch(`${API_BASE}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        fileName: baseName && baseName !== 'download' ? baseName : undefined,
        category: 'General',
        headers: { Referer: referer, cookie: cookieStr }
      })
    });
    const result = await response.json().catch(() => ({}));
    const accepted = response.ok && Boolean(result.id);
    const alreadyActive = response.status === 409 && Boolean(result.existingId);
    if (!accepted && !alreadyActive) {
      throw new Error(result.error || `LSDM rejected the download (HTTP ${response.status})`);
    }

    await chrome.downloads.cancel(downloadItem.id).catch(() => {});
    markGidCancelled(downloadItem.id);
    await chrome.downloads.removeFile(downloadItem.id).catch(() => {});
    await chrome.downloads.erase({ id: downloadItem.id }).catch(() => {});

    pendingBadge += 1;
    renderBadge();
    setTimeout(() => {
      pendingBadge = Math.max(0, pendingBadge - 1);
      renderBadge();
    }, 8000);
  } catch (error) {
    // Native download was never cancelled — let Chrome keep going.
    console.warn('[LSDM] handoff failed; leaving browser download intact:', error?.message || error);
  }
});

let pendingBadge = 0;
function renderBadge() {
  chrome.action
    .setBadgeText({ text: pendingBadge > 9 ? '9+' : pendingBadge > 0 ? String(pendingBadge) : '' })
    .catch(() => {});
  if (pendingBadge > 0) {
    chrome.action.setBadgeBackgroundColor({ color: '#22e8ff' }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
  if (!req || typeof req !== 'object') return false;
  // Only our own extension's content scripts / pages may drive the worker.
  if (sender?.id && sender.id !== chrome.runtime.id) return false;

  if (req.type === 'GET_TAB_MEDIA') {
    const tabId = req.tabId ?? sender.tab?.id;
    loadMedia().then(() => {
      sendResponse({ media: mediaStreams.get(tabId) || [] });
    });
    return true;
  } else if (req.type === 'POPUP_OPENED') {
    // User explicitly opened the popup — they've seen the captures, so
    // clear the badge so it doesn't keep nagging across sessions.
    pendingBadge = 0;
    renderBadge();
    return false;
  } else if (req.type === 'START_MEDIA_DOWNLOAD') {
    (async () => {
      const cookieStr = await getCookiesForUrl(req.url);
      const headers = {
        Referer: req.referer || req.url,
        cookie: cookieStr
      };

      const endpoint = req.isHls ? `${API_BASE}/api/hls/download` : `${API_BASE}/api/download`;

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: req.url,
          fileName: req.fileName || 'video.mp4',
          category: 'Videos',
          headers
        })
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 409 && result.existingId) {
        sendResponse({ ok: true, id: result.existingId, existing: true });
        return;
      }
      if (!response.ok || !result.id) {
        throw new Error(result.error || `LSDM rejected the download (HTTP ${response.status})`);
      }
      sendResponse({ ok: true, id: result.id });
    })().catch((error) => {
      sendResponse({ ok: false, error: error?.message || String(error) });
    });
    return true;
  }
});