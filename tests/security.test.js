const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const {
  isAllowedOrigin,
  isPublicAddress,
  validateHttpUrl,
  redactAriaOptions,
  fetchPublicUrl,
  readBodyLimited,
} = require("../lib/security");

describe("local API security helpers", () => {
  test("allows the local UI and rejects arbitrary web origins", () => {
    assert.equal(isAllowedOrigin("http://127.0.0.1:3000"), true);
    assert.equal(isAllowedOrigin("http://127.0.0.1:4000", 4000), true);
    assert.equal(isAllowedOrigin("https://attacker.example"), false);
    assert.equal(isAllowedOrigin("null"), false);
  });

  test("allows extension origins without allowing arbitrary schemes", () => {
    assert.equal(isAllowedOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnop"), true);
    assert.equal(isAllowedOrigin("file://"), false);
  });

  test("rejects private, loopback, and link-local addresses", () => {
    for (const address of ["127.0.0.1", "10.0.0.8", "192.168.1.1", "169.254.169.254", "::1", "fe80::1", "fc00::1"]) {
      assert.equal(isPublicAddress(address), false, address);
    }
    assert.equal(isPublicAddress("8.8.8.8"), true);
    assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  });

  test("accepts only valid HTTP(S) URLs with public literal addresses", () => {
    assert.equal(validateHttpUrl("https://example.com/a.zip").ok, true);
    assert.equal(validateHttpUrl("file:///etc/passwd").ok, false);
    assert.equal(validateHttpUrl("http://127.0.0.1/private").ok, false);
    assert.equal(validateHttpUrl("http://[::1]/private").ok, false);
  });

  test("blocks redirects from public URLs to private addresses", async () => {
    let calls = 0;
    await assert.rejects(
      fetchPublicUrl("http://8.8.8.8/", {}, {
        fetchImpl: async () => {
          calls++;
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1/admin" },
          });
        },
      }),
      /private and local/i,
    );
    assert.equal(calls, 1);
  });

  test("preserves the final URL and body while enforcing response lifetime", async () => {
    const response = await fetchPublicUrl("http://8.8.8.8/file", {}, {
      fetchImpl: async () => new Response("payload"),
      timeoutMs: 500,
    });
    assert.equal(response.url, "http://8.8.8.8/file");
    assert.equal(await response.text(), "payload");
  });

  test("limits streamed HTTP response bodies", async () => {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
        controller.enqueue(new Uint8Array(4));
        controller.close();
      },
    }));
    await assert.rejects(readBodyLimited(response, 6), /exceeds the size limit/i);
  });

  test("redacts credential-bearing aria2 headers before task exposure", () => {
    const result = redactAriaOptions({
      split: "8",
      header: ["Cookie: session=secret", "Authorization: Bearer secret", "Referer: https://example.com/"],
    });
    assert.deepEqual(result.header, ["Cookie: [redacted]", "Authorization: [redacted]", "Referer: https://example.com/"]);
    assert.equal(result.split, "8");
  });
});
