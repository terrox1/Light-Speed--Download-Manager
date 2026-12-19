const button = document.getElementById('send');
const urlInput = document.getElementById('url');
const filenameInput = document.getElementById('filename');
const splitInput = document.getElementById('split');
const maxConnectionsInput = document.getElementById('maxConnections');
const status = document.getElementById('status');
const serverStatus = document.getElementById('serverStatus');
const openUiButton = document.getElementById('openUi');
const openMonitorButton = document.getElementById('openMonitor');
const autoCaptureToggle = document.getElementById('autoCapture');
const apiBase = 'http://127.0.0.1:3000';

// Auto-capture toggle + remembered connection prefs
chrome.storage.local.get(['autoCapture', 'senderSplit', 'senderMaxConn']).then((stored) => {
  if (autoCaptureToggle) autoCaptureToggle.checked = stored.autoCapture !== false;
  const split = Number(stored.senderSplit);
  if (splitInput && Number.isFinite(split) && split >= 1 && split <= 16) splitInput.value = Math.round(split);
  const maxConn = Number(stored.senderMaxConn);
  if (maxConnectionsInput && Number.isFinite(maxConn) && maxConn >= 1 && maxConn <= 16) maxConnectionsInput.value = Math.round(maxConn);
  urlInput?.focus();
});
autoCaptureToggle?.addEventListener('change', () => {
  chrome.storage.local.set({ autoCapture: autoCaptureToggle.checked });
});
splitInput?.addEventListener('change', () => {
  chrome.storage.local.set({ senderSplit: clampInput(splitInput, 1, 16, 16) });
});
maxConnectionsInput?.addEventListener('change', () => {
  chrome.storage.local.set({ senderMaxConn: clampInput(maxConnectionsInput, 1, 16, 16) });
});
urlInput?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    button.click();
  }
});

async function getCookieStringForUrl(url) {
  return new Promise((resolve) => {
    try {
      chrome.cookies.getAll({ url }, (cookies) => {
        // Distinguish "no cookies" from API failure via lastError — silent
        // empty strings here cost us a whole debugging session earlier.
        if (chrome.runtime.lastError) {
          console.warn('[LSDM] cookies.getAll failed:', chrome.runtime.lastError.message);
          return resolve('');
        }
        if (!cookies || cookies.length === 0) {
          console.log('[LSDM] no cookies found for', url);
          return resolve('');
        }
        const cookiePairs = cookies.map(c => `${c.name}=${c.value}`);
        resolve(cookiePairs.join('; '));
      });
    } catch (e) {
      console.warn('[LSDM] cookies API threw (missing permission?):', e?.message || e);
      resolve('');
    }
  });
}

async function sendToFastDL(url, fileName, split, maxConnectionPerServer) {
  const headers = {};
  try {
    const cookieString = await getCookieStringForUrl(url);
    if (cookieString) headers.Cookie = cookieString;
  } catch (error) {
    console.warn('[LSDM] cookie collection failed:', error?.message || error);
  }

  const body = { url, headers, split, maxConnectionPerServer };
  if (fileName) body.fileName = fileName;

  return fetch(`${apiBase}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

let statusBusy = false;
async function updateServerStatus() {
  if (statusBusy) return;
  statusBusy = true;
  // Fail fast: without a timeout, a hung server leaves the popup stuck on
  // the previous status forever instead of showing "offline".
  const fetchWithTimeout = (u, ms = 3000) => fetch(u, { signal: AbortSignal.timeout(ms) });
  try {
    const response = await fetchWithTimeout(`${apiBase}/api/status`);
    if (!response.ok) {
      const detail = response.status === 403
        ? 'LSDM refused the request (HTTP 403 origin check).'
        : `LSDM server returned HTTP ${response.status}.`;
      throw new Error(detail);
    }
    await response.json().catch(() => []);
    try {
      const aria2Response = await fetchWithTimeout(`${apiBase}/api/aria2/status`);
      const aria2Data = aria2Response.ok ? await aria2Response.json() : { available: false };
      if (aria2Data.available) {
        const dl = Number(aria2Data.global?.downloadSpeed) || 0;
        const active = Number(aria2Data.global?.numActive) || 0;
        const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
        let v = dl, i = 0;
        while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
        serverStatus.textContent = 'Online';
        serverStatus.title = `LSDM running · aria2 connected · ${v.toFixed(1)} ${units[i]} · ${active} active`;
        serverStatus.className = 'info success';
      } else {
        serverStatus.textContent = 'No aria2';
        serverStatus.title = 'LSDM server is running, but aria2 is not connected.';
        serverStatus.className = 'info warning';
      }
    } catch (aria2Error) {
      serverStatus.textContent = 'No aria2';
      serverStatus.title = 'LSDM server is running, but aria2 is not connected.';
      serverStatus.className = 'info warning';
    }
  } catch (error) {
    const detail = error?.message && !/fetch|network|timeout|abort/i.test(error.message)
      ? error.message
      : 'LSDM is offline. Start the local server first.';
    serverStatus.textContent = 'Offline';
    serverStatus.title = detail;
    serverStatus.className = 'info error';
  } finally {
    statusBusy = false;
  }
}

function clampInput(input, min, max, fallback) {
  const n = Number(input?.value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

button.addEventListener('click', async () => {
  status.textContent = '';
  const url = urlInput.value.trim();
  if (!url) {
    status.textContent = 'Enter a valid URL.';
    status.className = 'info error';
    return;
  }

  button.disabled = true;
  status.textContent = 'Sending…';
  status.className = 'info';
  try {
    const split = clampInput(splitInput, 1, 16, 16);
    const maxConn = clampInput(maxConnectionsInput, 1, 16, 16);
    chrome.storage.local.set({ senderSplit: split, senderMaxConn: maxConn });
    const response = await sendToFastDL(url, filenameInput.value.trim(), split, maxConn);
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && body.existingId) {
      status.textContent = `Already downloading: ${body.existingId}`;
      status.className = 'info warning';
      return;
    }
    if (!response.ok) {
      throw new Error(body.error || `Server returned ${response.status}`);
    }
    status.textContent = `Download started: ${body.id}`;
    status.className = 'info success';
  } catch (error) {
    status.textContent = `Error: ${error.message}`;
    status.className = 'info error';
  } finally {
    button.disabled = false;
  }
});

openUiButton.addEventListener('click', () => {
  chrome.tabs.create({ url: 'http://127.0.0.1:3000' });
});

openMonitorButton.addEventListener('click', () => {
  chrome.tabs.create({ url: 'http://127.0.0.1:3000/ariang' });
});

updateServerStatus();
setInterval(updateServerStatus, 5000);

// Tell the background worker the user has seen the captures so it can
// drop the persistent ↓ badge. Cheap idempotent signal.
try { chrome.runtime.sendMessage({ type: 'POPUP_OPENED' }); } catch {}
