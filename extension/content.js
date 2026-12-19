// extension/content.js
let widgetContainer = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function sanitizeName(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .replace(/_+/g, '_')
    .trim()
    .slice(0, 90);
}

function stripMediaExt(name) {
  return String(name || '')
    .replace(/\.(m3u8|mp4|webm|mkv|mov|ts|avi|m4v|m4s)(?:\.\w+)?$/i, '')
    .trim();
}

// CDN manifests are almost always named index.m3u8 / master.m3u8 / playlist.m3u8
// or hash-like strings (_TPL_av1.mp4). Those are not real titles — treat them
// as generic so the page title is used instead of "master_854x480".
function isGenericMediaName(name) {
  const base = stripMediaExt(String(name || '').replace(/^.*[\\/]/, ''));
  if (base.length < 3) return true;
  if (/^[_\-.\d]+$/.test(base)) return true;
  if (/^_/.test(base)) return true;
  const stripped = base
    .replace(/_TPL_[\w.-]*/gi, '')
    .replace(/(?:index|master|playlist|manifest|stream|video|media|main|output|out|source|file|download|chunklist|prog_index|rendition|auto)/gi, '')
    .replace(/\b(?:av1|vp9|hevc|h\.?26[45]|x26[45]|mp4|m3u8|ts|hd|sd|fhd|uhd|hdr|sdr|aac|opus|dash|hls)\b/gi, '')
    .replace(/\d{2,4}x\d{2,4}|\d{2,4}p?/gi, '')
    .replace(/[^a-z0-9]/gi, '');
  return stripped.length < 3;
}

function cleanPageTitle(raw) {
  let title = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!title) return '';
  // Trim trailing " | Site Name" style suffixes only when they're the site
  // name (not part of the episode title).
  const siteName = document.querySelector('meta[property="og:site_name"]')?.content?.trim();
  const parts = title.split(/\s+[|•»\-–—]\s+|\s*::\s*/);
  if (parts.length > 1) {
    const last = parts[parts.length - 1].trim();
    const isSite = siteName
      ? last.toLowerCase() === siteName.toLowerCase()
      : last.length <= 22 && !/\b(ep|episode|season|part|chapter|vol|ova)\b/i.test(last) && !/\d/.test(last);
    if (isSite) title = parts.slice(0, -1).join(' - ').trim();
  }
  title = title.replace(/^(?:watch|stream|download)\s+(?:online\s+)?/i, '').trim();
  if (title.length < 3 || /^(untitled|home|video player|index of|document|loading)\b/i.test(title)) return '';
  return sanitizeName(title);
}

function getBestPageTitle() {
  const ogTitle = document.querySelector('meta[property="og:title"]')?.content
    || document.querySelector('meta[name="twitter:title"]')?.content;
  const heading = document.querySelector(
    'h1, [itemprop="name"], .video-title, [class*="video-title"], [class*="episode-title"], .episode-title, [class*="series-title"], .title, h2'
  )?.innerText?.trim();
  for (const candidate of [ogTitle, heading, document.title]) {
    const cleaned = cleanPageTitle(candidate);
    if (cleaned) return cleaned;
  }
  return 'Video_Stream';
}

function createFloatingWidget(mediaList) {
  if (!mediaList || mediaList.length === 0) return;

  if (!widgetContainer) {
    widgetContainer = document.createElement('div');
    widgetContainer.id = 'lsdm-sniffer-widget';
    document.body.appendChild(widgetContainer);
  }

  // Flicker fix: only rebuild the card contents when the media set actually
  // changed. Repeated LSDM_MEDIA_DETECTED messages with identical data no
  // longer wipe and redraw the widget (which killed in-flight button states).
  const signature = JSON.stringify(mediaList.map(m => [m.rawUrl, m.qualities?.map(q => q.url)]));
  if (widgetContainer.dataset.signature === signature && widgetContainer.style.display !== 'none') {
    return;
  }
  widgetContainer.dataset.signature = signature;

  const baseTitle = getBestPageTitle();

  let cardsHtml = '';
  const usedTitles = new Map();
  mediaList.forEach((media, mIdx) => {
    const detected = media.detectedName && !isGenericMediaName(media.detectedName)
      ? sanitizeName(stripMediaExt(media.detectedName))
      : '';
    const base = detected || baseTitle || `Video_${mIdx + 1}`;
    const seen = usedTitles.get(base.toLowerCase()) || 0;
    usedTitles.set(base.toLowerCase(), seen + 1);
    // Only disambiguate multiple media that fell back to the same page title;
    // specific server filenames stay untouched.
    const itemTitle = (detected || seen === 0)
      ? base
      : `${base}_${seen + 1}`;

    media.qualities.forEach((q) => {
      const ext = media.isHls ? 'mp4' : (media.rawUrl.match(/\.(mp4|webm|mkv|mov)/i)?.[1] || 'mp4');
      const rawQuality = String(q.resolution || q.quality || '').replace(/\s+/g, '_');
      const isJustExt = /^(mp4|mkv|webm|mov|avi)$/i.test(rawQuality) || /^Direct$/i.test(rawQuality);
      const qualityTag = rawQuality && !isJustExt ? rawQuality : '';
      const targetFilename = sanitizeName(
        `${itemTitle}${qualityTag ? '_' + qualityTag : ''}.${ext}`
      );

      cardsHtml += `
        <div class="lsdm-media-row">
          <div class="lsdm-row-info">
            <div class="lsdm-media-title" title="${escapeHtml(targetFilename)}">
              ${escapeHtml(itemTitle)}
            </div>
            <div class="lsdm-media-meta">
              <span class="lsdm-badge-quality">${escapeHtml(q.quality)}</span>
              <span class="lsdm-meta-size">${escapeHtml(q.sizeFormatted)}</span>
              <span class="lsdm-meta-type">${media.isHls ? 'HLS Stream' : 'Direct Media'}</span>
            </div>
          </div>
          <div class="lsdm-btn-group">
            <button class="lsdm-btn-copy" data-url="${escapeHtml(q.url)}" title="Copy Media Link">📋</button>
            <button class="lsdm-btn-download" data-url="${escapeHtml(q.url)}" data-hls="${Boolean(media.isHls)}" data-filename="${escapeHtml(targetFilename)}">
              Download
            </button>
          </div>
        </div>
      `;
    });
  });

  widgetContainer.innerHTML = `
    <div class="lsdm-widget-card">
      <div class="lsdm-widget-header">
        <div class="lsdm-header-title">
          <span class="lsdm-pulse">⚡</span>
          <strong>Detected Media (${mediaList.length})</strong>
        </div>
        <button id="lsdm-widget-close" title="Close">&times;</button>
      </div>
      <div class="lsdm-widget-body">
        ${cardsHtml}
      </div>
    </div>
  `;

  widgetContainer.querySelector('#lsdm-widget-close').onclick = () => {
    // Remove from DOM entirely instead of just hiding — avoids leaving stale
    // listeners/nodes around and lets a fresh detection rebuild cleanly
    widgetContainer?.remove();
    widgetContainer = null;
  };

  // Copy Link Handler
  widgetContainer.querySelectorAll('.lsdm-btn-copy').forEach(btn => {
    btn.onclick = () => {
      navigator.clipboard.writeText(btn.dataset.url).then(() => {
        btn.textContent = '✅';
        setTimeout(() => { btn.textContent = '📋'; }, 1500);
      }).catch(() => {
        btn.title = 'Clipboard unavailable on this page';
      });
    };
  });

  // Download Handler
  widgetContainer.querySelectorAll('.lsdm-btn-download').forEach(btn => {
    btn.onclick = () => {
      const url = btn.dataset.url;
      const isHls = btn.dataset.hls === 'true';
      const fileName = btn.dataset.filename;

      btn.disabled = true;
      btn.textContent = 'Sending…';
      chrome.runtime.sendMessage({
        type: 'START_MEDIA_DOWNLOAD',
        url,
        isHls,
        fileName,
        // Strip query/hash so signed page tokens aren't stored as Referer.
        referer: window.location.origin + window.location.pathname
      }).then((result) => {
        if (!result?.ok) throw new Error(result?.error || 'Download was not accepted');
        btn.textContent = 'Added';
        btn.style.background = '#6bffb0';
        btn.style.color = '#000';
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = 'Download';
          btn.style.background = '';
          btn.style.color = '';
        }, 2000);
      }).catch((error) => {
        btn.disabled = false;
        btn.textContent = 'Retry';
        btn.title = error?.message || 'Could not send the download';
      });
    };
  });

  widgetContainer.style.display = 'block';
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'LSDM_MEDIA_DETECTED') {
    createFloatingWidget(msg.media);
  }
});

function requestMedia() {
  try {
    chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA' }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res?.media) createFloatingWidget(res.media);
    });
  } catch {}
}
requestMedia();

// Cleanup: remove the widget when the page is being unloaded or restored
// from the back/forward cache, so no detached nodes linger across restores.
window.addEventListener('pagehide', () => {
  widgetContainer?.remove();
  widgetContainer = null;
});
window.addEventListener('pageshow', () => {
  // bfcache restore removes the widget on pagehide; rebuild it if needed.
  if (!widgetContainer) requestMedia();
});