// public/ariang.js — Aria2 Monitor page logic
// Fixed: XSS via unescaped filenames, full-DOM rebuild every second,
// light-on-dark styling glitches, and listener churn.

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

async function fetchAria2Status() {
  try {
    const r = await fetch('/api/aria2/status');
    if (!r.ok) return { available: false };
    return await r.json();
  } catch (e) {
    return { available: false };
  }
}

async function fetchStatus() {
  try {
    const r = await fetch('/api/status');
    if (!r.ok) return null;
    const tasks = await r.json();
    return tasks.filter(t => t.backend === 'aria2');
  } catch (e) {
    return null;
  }
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0; let value = Math.abs(bytes);
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  const dp = value < 10 ? 2 : value < 100 ? 1 : 0;
  return `${value.toFixed(dp)} ${units[index]}`;
}

function speedStr(bps) { // bytes/sec
  if (!bps) return '0 B/s';
  const units = ['B/s','KB/s','MB/s','GB/s'];
  let i = 0; let v = bps;
  while (v >= 1024 && i < units.length-1) { v /= 1024; i += 1; }
  const dp = v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toFixed(dp)} ${units[i]}`;
}

// Incremental row cache: gid -> refs
const rowCache = new Map();

function buildRow(t) {
  const row = document.createElement('div');
  row.className = 'task';
  row.dataset.gid = t.aria2?.gid || '';
  row.innerHTML = `
    <div class="task-header">
      <strong class="task-name"></strong>
      <span class="task-state"></span>
    </div>
    ${t.note ? `<div class="info-note">${esc(t.note)}</div>` : ''}
    <div class="task-grid">
      <div>
        <div class="progress-bar"><div class="progress-fill"></div></div>
        <div class="task-details"><span class="d-pct">-</span><span class="d-size">-</span></div>
        <div class="segment-row"></div>
        <div class="task-details"><span class="d-split">-</span><span class="d-conn">-</span></div>
        <div class="task-details"><span>Avg / connection:</span><span class="d-avg">-</span></div>
        <div class="task-details d-options-wrap"><span>aria2 options:</span><span class="d-options">-</span></div>
      </div>
      <div style="text-align:right">
        <div class="small">Speed</div>
        <div class="speed d-speed">-</div>
      </div>
      <div style="text-align:right">
        <div class="small">Backend</div>
        <div>${esc(t.backend || 'aria2')}</div>
      </div>
    </div>
    <div style="display:flex; gap:12px; flex-wrap:wrap; align-items:center; margin-top:10px;">
      <div style="min-width:120px;">
        <div class="small">GID</div>
        <div class="d-gid">-</div>
      </div>
      <div class="d-buttons"></div>
      <div style="display:flex; gap:8px; align-items:center;">
        <label style="display:inline-flex; flex-direction:column; align-items:flex-start; font-size:0.9rem; color:#8c9bbd;">Split
          <input type="number" min="1" max="64" class="aria-split" style="width:80px; margin-top:4px;" />
        </label>
        <label style="display:inline-flex; flex-direction:column; align-items:flex-start; font-size:0.9rem; color:#8c9bbd;">Connections
          <input type="number" min="1" max="16" class="aria-maxconn" style="width:80px; margin-top:4px;" />
        </label>
        <button class="aria-update" data-gid="${esc(t.aria2?.gid || '')}">Update</button>
      </div>
      <button class="aria-debug" data-gid="${esc(t.aria2?.gid || '')}">Debug</button>
    </div>
  `;
  return {
    row,
    updatedAt: 0,
    name: row.querySelector('.task-name'),
    state: row.querySelector('.task-state'),
    fill: row.querySelector('.progress-fill'),
    pct: row.querySelector('.d-pct'),
    size: row.querySelector('.d-size'),
    segments: row.querySelector('.segment-row'),
    splitLabel: row.querySelector('.d-split'),
    connLabel: row.querySelector('.d-conn'),
    avg: row.querySelector('.d-avg'),
    optionsWrap: row.querySelector('.d-options-wrap'),
    options: row.querySelector('.d-options'),
    speedEl: row.querySelector('.d-speed'),
    gidEl: row.querySelector('.d-gid'),
    buttons: row.querySelector('.d-buttons'),
    splitInput: row.querySelector('.aria-split'),
    maxConnInput: row.querySelector('.aria-maxconn')
  };
}

// Delegated handlers — attached once
async function postAction(url, body) {
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      alert(data.error || `Action failed (HTTP ${resp.status})`);
      return false;
    }
    return true;
  } catch (err) {
    alert(`Network error: ${err.message}`);
    return false;
  }
}

document.getElementById('list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  // Update/Debug buttons carry data-gid; fall back to the row's gid just in case
  const gid = btn.dataset.gid || btn.closest('.task')?.dataset.gid;
  if (!gid) return;
  let ok = false;

  if (btn.classList.contains('aria-pause')) {
    ok = await postAction(`/api/aria2/${gid}/pause`);
  } else if (btn.classList.contains('aria-resume')) {
    ok = await postAction(`/api/aria2/${gid}/resume`);
  } else if (btn.classList.contains('aria-cancel')) {
    if (!confirm('Cancel download and remove partial files?')) return;
    ok = await postAction(`/api/aria2/${gid}/cancel`);
  } else if (btn.classList.contains('aria-update')) {
    const wrap = btn.closest('.task');
    const splitRaw = wrap.querySelector('.aria-split')?.value;
    const maxRaw = wrap.querySelector('.aria-maxconn')?.value;
    const split = splitRaw ? Number(splitRaw) : null;
    const maxConnectionPerServer = maxRaw ? Number(maxRaw) : null;
    const refs = rowCache.get(gid);
    if (refs) refs.updatedAt = Date.now();
    ok = await postAction(`/api/aria2/${gid}/options`, { split, maxConnectionPerServer });
  } else if (btn.classList.contains('aria-debug')) {
    try {
      const resp = await fetch(`/api/aria2/task/${gid}`);
      if (!resp.ok) {
        alert('Failed to fetch aria2 debug info');
        return;
      }
      const data = await resp.json();
      const debugText = JSON.stringify(data, null, 2);
      const debugWindow = window.open('', '_blank', 'width=900,height=600,scrollbars=yes');
      if (debugWindow) {
        debugWindow.document.open();
        debugWindow.document.write(
          `<!doctype html><title>aria2 ${esc(gid)}</title><body style="background:#0b0f1f;color:#22e8ff;margin:0;"><pre style="padding:16px;white-space:pre-wrap;word-break:break-word;">${esc(debugText)}</pre></body>`,
        );
        debugWindow.document.close();
      } else {
        alert(debugText);
      }
    } catch (err) {
      alert(`Failed to fetch aria2 debug info: ${err.message}`);
    }
    return;
  }
  if (ok) setTimeout(loop, 500);
});

function taskKey(t) {
  return t.aria2?.gid || `id:${t.id}`;
}

function render(tasks, aria2Status) {
  const el = document.getElementById('list');
  let placeholder = document.getElementById('aria2-empty');

  if (!tasks) {
    // /api/status request failed — keep existing rows instead of wiping them.
    return;
  }

  // Remove rows for finished/removed tasks
  const visibleKeys = new Set(tasks.map(taskKey));
  for (const [key, refs] of rowCache) {
    if (!visibleKeys.has(key)) {
      refs.row.remove();
      rowCache.delete(key);
    }
  }

  if (tasks.length === 0) {
    for (const [, refs] of rowCache) refs.row.remove();
    rowCache.clear();
    if (!placeholder) {
      placeholder = document.createElement('p');
      placeholder.id = 'aria2-empty';
      el.appendChild(placeholder);
    }
    const msg = aria2Status && aria2Status.available
      ? 'No aria2-managed downloads yet. Start a download from the main UI or extension.'
      : 'No aria2-managed downloads yet. Aria2 is not connected.';
    if (placeholder.textContent !== msg) placeholder.textContent = msg;
    return;
  }
  if (placeholder) placeholder.remove();

  tasks.forEach(t => {
    const gid = t.aria2?.gid || '';
    const key = taskKey(t);

    let refs = rowCache.get(key);
    if (!refs) {
      refs = buildRow(t);
      rowCache.set(key, refs);
      el.appendChild(refs.row);
    }

    const speed = t.speed || 0;
    const connections = t.connections || 0;
    const avgPerConnection = connections ? Math.round((speed / connections) * 10) / 10 : 0;
    const splitCount = Number(t.options?.split || t.split || 1);
    const maxConn = Number(t.options?.['max-connection-per-server'] || t.maxConnectionPerServer || 1);
    const progress = Math.min(100, Math.max(0, t.progress || 0));

    // Patch in place — no innerHTML rebuild per tick
    const nameText = t.fileName || t.url || '-';
    if (refs.name.textContent !== nameText) {
      refs.name.textContent = nameText;
      refs.name.title = nameText;
    }
    refs.state.textContent = t.state || '';

    refs.fill.style.width = `${progress}%`;
    refs.pct.textContent = t.progress != null ? `${progress}%` : '-';
    refs.size.textContent = `${formatBytes(t.downloaded || 0)} / ${t.total ? formatBytes(t.total) : '-'}`;

    // Segment bars only rebuilt when count changes
    if (Number(refs.segments.dataset.count) !== splitCount) {
      refs.segments.dataset.count = String(splitCount);
      refs.segments.innerHTML = Array.from({ length: splitCount }, () =>
        `<div class="segment"></div>`).join('');
    }
    const filledSegments = Math.round(progress * splitCount / 100);
    Array.from(refs.segments.children).forEach((seg, i) =>
      seg.classList.toggle('filled', i < filledSegments));

    refs.splitLabel.textContent = `Split: ${splitCount}`;
    refs.connLabel.textContent = `Connections: ${connections || maxConn}`;
    refs.avg.textContent = speedStr(avgPerConnection);

    if (t.options) {
      refs.optionsWrap.style.display = '';
      refs.options.textContent = `split=${t.options.split || splitCount}, max-conn=${t.options['max-connection-per-server'] || maxConn}`;
    } else {
      refs.optionsWrap.style.display = 'none';
    }

    refs.speedEl.textContent = speedStr(speed);
    refs.gidEl.textContent = gid || 'pending…';

    // Buttons only rebuilt when state or gid changes
    const stateKey = `${gid}|${t.state || ''}`;
    if (refs.buttons.dataset.state !== stateKey) {
      refs.buttons.dataset.state = stateKey;
      refs.buttons.innerHTML = gid
        ? `<button data-gid="${esc(gid)}" class="aria-pause">Pause</button> ` +
          `<button data-gid="${esc(gid)}" class="aria-resume">Resume</button> ` +
          `<button data-gid="${esc(gid)}" class="aria-cancel">Cancel</button>`
        : 'Waiting for aria2…';
    }

    // Inputs only set when not focused and not just updated by the user
    const recentlyUpdated = refs.updatedAt && Date.now() - refs.updatedAt < 2500;
    if (!recentlyUpdated && document.activeElement !== refs.splitInput && Number(refs.splitInput.value) !== splitCount) {
      refs.splitInput.value = splitCount;
    }
    if (!recentlyUpdated && document.activeElement !== refs.maxConnInput && Number(refs.maxConnInput.value) !== maxConn) {
      refs.maxConnInput.value = maxConn;
    }
    refs.splitInput.dataset.gid = gid;
    refs.maxConnInput.dataset.gid = gid;
  });
}

let loopBusy = false;
async function loop() {
  if (loopBusy) return;
  if (document.hidden) return;
  loopBusy = true;
  try {
    const [aria2Status, tasks] = await Promise.all([fetchAria2Status(), fetchStatus()]);
    const statusEl = document.getElementById('aria2-status');
    const statusText = !aria2Status.available
      ? '<strong>Aria2 status:</strong> unavailable. Make sure aria2 is running and RPC is enabled on http://127.0.0.1:6800/jsonrpc.'
      : (() => {
          const downloadSpeed = Number(aria2Status.global?.downloadSpeed) || 0;
          const active = Number(aria2Status.global?.numActive) || 0;
          const avgPerConn = active ? Math.round((downloadSpeed / active) * 10) / 10 : 0;
          return `<strong>Aria2 status:</strong> connected. Download speed: ${speedStr(downloadSpeed)} / Upload: ${speedStr(Number(aria2Status.global?.uploadSpeed) || 0)} / Active tasks: ${active} / Avg per task: ${speedStr(avgPerConn)}`;
        })();
    if (statusEl.dataset.lastHtml !== statusText) {
      statusEl.dataset.lastHtml = statusText;
      statusEl.innerHTML = statusText;
    }
    render(tasks, aria2Status);
  } finally {
    loopBusy = false;
  }
}

loop();
setInterval(loop, 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) loop();
});
