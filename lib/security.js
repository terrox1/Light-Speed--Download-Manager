const dns = require("node:dns/promises");
const net = require("node:net");

function isAllowedOrigin(origin, apiPort = 3000) {
  if (origin == null || origin === "") return true;
  try {
    const parsed = new URL(origin);
    const effectivePort = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    if (
      parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
      effectivePort === Number(apiPort)
    ) return true;
  } catch {}
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin) ||
    /^moz-extension:\/\/[a-z0-9-]+$/.test(origin);
}

function isPublicAddress(address) {
  const value = String(address).replace(/^\[|\]$/g, "").toLowerCase();
  const version = net.isIP(value);
  if (version === 4) {
    const octets = value.split(".").map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || (b === 0 && c <= 2) || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (version === 6) {
    if (value === "::" || value === "::1") return false;
    if (/^(fc|fd)/.test(value) || /^fec|^fe[89ab]|^ff/.test(value)) return false;
    if (/^2001:db8(:|$)/.test(value)) return false;
    if (/^0100:0{1,4}(:|$)/.test(value)) return false;
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses:
    // validate the embedded IPv4 address against the v4 rules above.
    const embedded = value.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
    if (embedded) return isPublicAddress(embedded[1]);
    if (value.startsWith("::ffff:") || value.startsWith("::")) return false;
    // 6to4 (2002::/16) embeds an IPv4 address in the next two hextets.
    if (/^2002:/.test(value)) {
      const parts = value.split(":");
      const hi = parseInt(parts[1], 16);
      const lo = parseInt(parts[2], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const v4 = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
        return isPublicAddress(v4);
      }
      return false;
    }
    // Teredo (2001:0000::/32) and NAT64 (64:ff9b::/96) can reach local hosts.
    if (/^2001:0{1,4}(:|$)/.test(value) || /^64:ff9b:/.test(value)) {
      const embeddedV4 = value.match(/(\d+\.\d+\.\d+\.\d+)$/);
      if (embeddedV4) return isPublicAddress(embeddedV4[1]);
      return false;
    }
    return true;
  }
  return false;
}

function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, error: "URL is required" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "URL is invalid" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only HTTP and HTTPS URLs are supported" };
  }
  if (!parsed.hostname) return { ok: false, error: "URL has no hostname" };
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) {
    return { ok: false, error: "Private and local network addresses are not allowed" };
  }
  return { ok: true, url: parsed };
}

async function assertPublicHttpUrl(rawUrl, originCache) {
  const checked = validateHttpUrl(rawUrl);
  if (!checked.ok) throw new Error(checked.error);
  const host = checked.url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return checked.url.href;
  const cacheKey = checked.url.origin;
  if (originCache instanceof Map && (originCache.get(cacheKey) || 0) > Date.now()) {
    return checked.url.href;
  }
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("URL hostname could not be resolved");
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("URL hostname resolves to a private or local network address");
  }
  if (originCache instanceof Map) originCache.set(cacheKey, Date.now() + 30000);
  return checked.url.href;
}

async function fetchPublicUrl(rawUrl, init = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 120000;
  const maxRedirects = options.maxRedirects ?? 5;
  const originCache = options.originCache instanceof Map ? options.originCache : null;
  let current = await assertPublicHttpUrl(rawUrl, originCache);
  let previousOrigin = null;

  for (let redirects = 0; ; redirects++) {
    const currentUrl = new URL(current);
    const headers = new Headers(init.headers || {});
    if (previousOrigin && previousOrigin !== currentUrl.origin) {
      headers.delete("cookie");
      headers.delete("authorization");
      headers.delete("proxy-authorization");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abortFromCaller = () => controller.abort(init.signal?.reason);
    const release = () => {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", abortFromCaller);
    };
    if (init.signal?.aborted) abortFromCaller();
    else init.signal?.addEventListener("abort", abortFromCaller, { once: true });
    let handedOff = false;
    try {
      const response = await fetchImpl(current, {
        ...init,
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      const location = response.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(response.status) && location) {
        await response.body?.cancel?.().catch?.(() => {});
        if (redirects >= maxRedirects) throw new Error("Too many redirects");
        previousOrigin = currentUrl.origin;
        current = new URL(location, current).href;
        await assertPublicHttpUrl(current, originCache);
        continue;
      }
      if (!response.body || response.status === 204 || response.status === 304) return response;
      const reader = response.body.getReader();
      const body = new ReadableStream({
        async pull(streamController) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              release();
              streamController.close();
            } else {
              streamController.enqueue(value);
            }
          } catch (error) {
            release();
            streamController.error(error);
          }
        },
        async cancel(reason) {
          release();
          await reader.cancel(reason);
        },
      });
      const wrapped = new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      Object.defineProperty(wrapped, "url", { value: response.url || current });
      handedOff = true;
      return wrapped;
    } finally {
      if (!handedOff) release();
    }
  }
}

async function readBodyLimited(response, maxBytes) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel?.();
    throw new Error(`Response body exceeds the size limit (${maxBytes} bytes)`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`Response body exceeds the size limit (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

const SENSITIVE_HEADER_RE =
  /^\s*(cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-session-token)\s*:/i;

function redactAriaOptions(options = {}) {
  const result = { ...options };
  if (Array.isArray(result.header)) {
    result.header = result.header.map((header) =>
      SENSITIVE_HEADER_RE.test(header)
        ? `${header.split(":", 1)[0]}: [redacted]`
        : header,
    );
  } else if (typeof result.header === "string") {
    result.header = result.header
      .split(/\r?\n/)
      .map((header) => SENSITIVE_HEADER_RE.test(header)
        ? `${header.split(":", 1)[0]}: [redacted]`
        : header)
      .join("\n");
  }
  for (const key of ["http-user", "http-passwd", "ftp-user", "ftp-passwd"]) {
    if (result[key] != null) result[key] = "[redacted]";
  }
  return result;
}

module.exports = {
  assertPublicHttpUrl,
  fetchPublicUrl,
  isAllowedOrigin,
  isPublicAddress,
  readBodyLimited,
  redactAriaOptions,
  validateHttpUrl,
};
