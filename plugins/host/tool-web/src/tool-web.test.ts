import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId, type SettingKey, type SettingValues } from "@sokami/contracts";
import * as toolsPlugin from "@sokami/host-tools";
import { fetchWebDocument } from "./fetch.ts";
import { htmlToMarkdown, htmlToText } from "./html-to-markdown.ts";
import * as toolWebPlugin from "./index.ts";
import { WebToolSettingsKey } from "./protocol.ts";
import { isBlockedIpAddress, validateAndResolveUrl } from "./ssrf.ts";

describe("host-tool-web", () => {
  it("blocks private, loopback, metadata, CGNAT, ULA, and IPv4-mapped IPv6 addresses", () => {
    const alwaysBlocked = [
      "10.0.0.1",
      "172.16.5.10",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "::ffff:0:169.254.169.254",
      "64:ff9b:1::169.254.169.254",
      "2002:a9fe:a9fe::1",
      "fec0::1",
      "2001::1",
      "100::1",
      "2001:db8::1",
      "2001:2::1",
      "198.51.100.1",
      "203.0.113.1",
    ];
    for (const ip of alwaysBlocked) {
      assert.notEqual(isBlockedIpAddress(ip, false), null, `expected ${ip} blocked`);
    }
    assert.notEqual(isBlockedIpAddress("fe80::1%eth0", false), null);
    assert.notEqual(isBlockedIpAddress("127.0.0.1", false), null);
    assert.notEqual(isBlockedIpAddress("::1", false), null);
    // allowLocalhost permits loopback ONLY — cloud metadata and RFC1918 stay blocked!
    assert.equal(isBlockedIpAddress("127.0.0.1", true), null);
    assert.equal(isBlockedIpAddress("::1", true), null);
    assert.notEqual(isBlockedIpAddress("169.254.169.254", true), null);
    assert.notEqual(isBlockedIpAddress("10.0.0.5", true), null);
    // Public IPs pass.
    assert.equal(isBlockedIpAddress("93.184.216.34", false), null);
    assert.equal(isBlockedIpAddress("2606:2800:220:1:248:1893:25c8:1946", false), null);
  });

  it("rejects non-HTTP schemes, embedded credentials, and DNS rebinding to private IPs", async () => {
    await assert.rejects(() => validateAndResolveUrl("file:///etc/passwd", { allowLocalhost: false }), /protocol/);
    await assert.rejects(
      () => validateAndResolveUrl("https://user:pass@example.com/secret", { allowLocalhost: false }),
      /embedded credentials/,
    );
    await assert.rejects(
      () => validateAndResolveUrl("http://localhost./api", { allowLocalhost: false }),
      /local host/i,
    );
    await assert.rejects(
      () =>
        validateAndResolveUrl("https://rebind.test/api", {
          allowLocalhost: false,
          lookup: async () => [{ address: "169.254.169.254", family: 4 }],
        }),
      /metadata/,
    );
  });

  it("pins TCP connections to the validated IP (defeating DNS rebinding) and checks cross-origin redirects", async () => {
    let lookupCalls = 0;
    const server = createServer((req, res) => {
      if (req.url === "/pinned") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`host=${req.headers.host}`);
        return;
      }
      if (req.url === "/redir-other") {
        res.writeHead(302, { location: `http://other.example:${(server.address() as AddressInfo).port}/pinned` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      // Lookup is called ONCE by validateAndResolveUrl and pinned into http.request — zero second DNS lookup!
      const pinnedRes = await fetchWebDocument(
        { url: `http://rebind.example:${port}/pinned` },
        {
          allowLocalhost: true,
          signal: new AbortController().signal,
          lookup: async () => {
            lookupCalls += 1;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        },
      );
      assert.equal(lookupCalls, 1);
      assert.equal(pinnedRes.body, `host=rebind.example:${port}`);

      // Cross-origin redirect triggers `onRedirectHost` and aborts if denied!
      await assert.rejects(
        () =>
          fetchWebDocument(
            { url: `http://start.example:${port}/redir-other` },
            {
              allowLocalhost: true,
              signal: new AbortController().signal,
              lookup: async () => [{ address: "127.0.0.1", family: 4 }],
              onRedirectHost: async ({ hostname }) =>
                hostname === "other.example"
                  ? { allow: false, reason: "Blocked redirect to other.example" }
                  : { allow: true },
            },
          ),
        /Blocked redirect to other\.example/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("converts HTML to clean Markdown stripping scripts/styles", () => {
    const html =
      '<html><head><title>Doc Page</title><style>body{color:red}</style></head><body><h1>Hello</h1><script>alert(1)</script><p>Read <a href="https://example.com">docs</a> &amp; <code>code</code>.</p></body></html>';
    const res = htmlToMarkdown(html);
    assert.equal(res.title, "Doc Page");
    assert.match(res.markdown, /# Hello/);
    assert.match(res.markdown, /\[docs\]\(https:\/\/example\.com\)/);
    assert.match(res.markdown, /`code`/);
    assert.equal(res.markdown.includes("alert(1)"), false);
    assert.equal(res.markdown.includes("color:red"), false);

    // Unsafe schemes & parentheses in href are sanitized.
    const unsafe = htmlToMarkdown(
      '<p><a href="data:text/html,evil">d</a> <a href="  vbscript:msgbox(1)">v</a> <a href="https://example.com/a(1)">ok</a></p>',
    );
    assert.equal(unsafe.markdown.includes("data:text/html"), false);
    assert.equal(unsafe.markdown.includes("vbscript:"), false);
    assert.ok(unsafe.markdown.includes("[ok](https://example.com/a%281%29)"));
  });

  it("fetches local HTTP with allowLocalhost, validates redirects, enforces byte cap & binary filter", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><head><title>Local</title></head><body><h1>OK</h1><p>Works</p></body></html>");
        return;
      }
      if (req.url === "/redirect-meta") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/binary") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from([0, 1, 2, 3]));
        return;
      }
      if (req.url === "/large") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(4096));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      // Blocked when allowLocalhost=false
      await assert.rejects(
        () =>
          fetchWebDocument({ url: `${base}/page` }, { allowLocalhost: false, signal: new AbortController().signal }),
        /loopback/,
      );

      // Succeeds when allowLocalhost=true
      const ok = await fetchWebDocument(
        { url: `${base}/page`, format: "markdown" },
        { allowLocalhost: true, signal: new AbortController().signal },
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.title, "Local");
      assert.match(ok.body, /# OK/);

      // Redirect to cloud metadata MUST be blocked even when allowLocalhost=true!
      await assert.rejects(
        () =>
          fetchWebDocument(
            { url: `${base}/redirect-meta` },
            { allowLocalhost: true, signal: new AbortController().signal },
          ),
        /metadata/,
      );

      // Binary MIME rejected
      await assert.rejects(
        () =>
          fetchWebDocument({ url: `${base}/binary` }, { allowLocalhost: true, signal: new AbortController().signal }),
        /Content-Type/,
      );

      // Byte cap enforced
      const capped = await fetchWebDocument(
        { url: `${base}/large` },
        { allowLocalhost: true, signal: new AbortController().signal, maxBytes: 512 },
      );
      assert.equal(capped.bytesRead, 512);
      assert.equal(capped.truncatedAtByteCap, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("dynamically exposes or hides `web_fetch` when `tool-web.enabled` toggles", async () => {
    const ctx = new Context();
    const values = new Map<string, unknown>();
    class FakeSettings extends Service {
      constructor(c: Context) {
        super(c, "settings");
      }
      declare<K extends SettingKey>(key: K, def: { default: SettingValues[K] }): void {
        if (!values.has(key)) values.set(key, def.default);
      }
      get<K extends SettingKey>(key: K): SettingValues[K] {
        return values.get(key) as SettingValues[K];
      }
      set<K extends SettingKey>(key: K, val: SettingValues[K]): void {
        values.set(key, val);
      }
    }
    ctx.plugin({
      name: "fake-settings",
      apply(c) {
        new FakeSettings(c);
      },
    });
    await ctx.plugin(toolsPlugin, {});
    await ctx.plugin(toolWebPlugin, {});

    const scope = { sessionId: newId("ses", Date.now()), projectId: null, cwd: process.cwd() };
    assert.ok(ctx.tools.resolveModelDefinitions(scope).some((t) => t.name === "web_fetch"));
    ctx.settings.set(WebToolSettingsKey.enabled, false);
    assert.equal(
      ctx.tools.resolveModelDefinitions(scope).some((t) => t.name === "web_fetch"),
      false,
    );
    ctx.settings.set(WebToolSettingsKey.enabled, true);
    assert.ok(ctx.tools.resolveModelDefinitions(scope).some((t) => t.name === "web_fetch"));
  });

  it("blocks TUN Fake-IP (198.18.0.0/15) by default, allows when opted in, pre-validates DNS before proxyFetch, blocks metadata hosts, decodes charset, and renders clean tables/links/images", async () => {
    // Literal 198.18.x.x stays blocked.
    await assert.rejects(() => validateAndResolveUrl("http://198.18.0.1/test", { allowLocalhost: false }), /198\.18/);
    // Metadata/internal hostnames are always blocked before DNS or proxy.
    await assert.rejects(
      () => validateAndResolveUrl("http://metadata.google.internal/computeMetadata/v1/", { allowLocalhost: true }),
      /internal\/metadata/,
    );
    // Domain resolved to 198.18.x.x is blocked by default (opt-in via allowTunFakeIp).
    await assert.rejects(
      () =>
        validateAndResolveUrl("https://docs.example.com/guide", {
          allowLocalhost: false,
          lookup: async () => [{ address: "198.18.0.42", family: 4 }],
        }),
      /198\.18/,
    );
    const resolved = await validateAndResolveUrl("https://docs.example.com/guide", {
      allowLocalhost: false,
      allowTunFakeIp: true,
      lookup: async () => [{ address: "198.18.0.42", family: 4 }],
    });
    assert.equal(resolved.addresses[0]?.address, "198.18.0.42");

    // proxyFetch MUST pre-validate DNS against SSRF by default (blocks 127.0.0.1.nip.io / 169.254.169.254.nip.io).
    let proxyInvokedForSsrf = false;
    await assert.rejects(
      () =>
        fetchWebDocument(
          { url: "http://127.0.0.1.nip.io/secret", format: "markdown" },
          {
            allowLocalhost: false,
            signal: new AbortController().signal,
            lookup: async () => [{ address: "127.0.0.1", family: 4 }],
            proxyFetch: async () => {
              proxyInvokedForSsrf = true;
              return new Response("secret", { status: 200 });
            },
          },
        ),
      /loopback/,
    );
    assert.equal(proxyInvokedForSsrf, false);

    // Public DNS passes pre-check, routes through proxyFetch, and decodes declared ISO-8859-1 charset.
    let dnsCalls = 0;
    const proxied = await fetchWebDocument(
      { url: "https://remote.example/page", format: "markdown" },
      {
        allowLocalhost: false,
        signal: new AbortController().signal,
        lookup: async () => {
          dnsCalls += 1;
          return [{ address: "93.184.216.34", family: 4 }];
        },
        proxyFetch: async () =>
          new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
            status: 200,
            headers: { "content-type": "text/plain; charset=iso-8859-1" },
          }),
      },
    );
    assert.equal(dnsCalls, 1);
    assert.equal(proxied.body, "café");

    // GFM tables, card block links, and image alt text convert cleanly.
    const md = htmlToMarkdown(
      `<a href="https://example.com"><h3>Title</h3><p>Desc</p></a>` +
        `<img src="https://example.com/a.png" alt="Diagram">` +
        `<table><tr><th>Name</th><th>Value</th></tr><tr><td>A</td><td>1</td></tr></table>`,
    ).markdown;
    assert.ok(md.includes("[Title Desc](https://example.com)"), md);
    assert.ok(md.includes("![Diagram](https://example.com/a.png)"), md);
    assert.ok(md.includes("| Name | Value |\n| --- | --- |\n| A | 1 |"), md);

    // Nested tables preserve outer delimiters and unclosed cross-cell `<a>` never drops text.
    const nestedMd = htmlToMarkdown(
      `<table><tr><td><a href="https://example.com">foo</td><td>bar</a></td></tr></table>`,
    ).markdown;
    assert.ok(nestedMd.includes("foo") && nestedMd.includes("bar"), nestedMd);
    const plainTbl = htmlToText(`<table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>`).text;
    assert.ok(plainTbl.includes("\n"), plainTbl);
  });
});
