// Tests for outbound HTTP/HTTPS/SOCKS5 proxy transport, Windows registry parsing, and NO_PROXY matching.

import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import {
  createProxyAwareFetch,
  createWindowsProxyReader,
  parseBypassList,
  parseWindowsProxyServer,
  parseWindowsRegistryOutput,
  proxiedFetch,
  resolveProxyUrl,
  shouldBypassProxy,
  stripBrackets,
} from "./proxy-fetch.ts";

test("parseWindowsRegistryOutput reads ProxyEnable, ProxyServer, and ProxyOverride", () => {
  const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;*.internal;<local>
`;
  assert.deepEqual(parseWindowsRegistryOutput(sample), {
    enabled: true,
    server: "127.0.0.1:7890",
    override: "localhost;127.*;*.internal;<local>",
  });
  assert.equal(parseWindowsRegistryOutput("ProxyEnable    REG_DWORD    0x0").enabled, false);
});

test("parseWindowsProxyServer supports single host:port and per-protocol maps", () => {
  assert.equal(parseWindowsProxyServer("127.0.0.1:7890", "https:"), "http://127.0.0.1:7890");
  assert.equal(parseWindowsProxyServer("socks5://127.0.0.1:1080", "https:"), "socks5://127.0.0.1:1080");
  const mapped = "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892";
  assert.equal(parseWindowsProxyServer(mapped, "https:"), "http://127.0.0.1:7891");
  assert.equal(parseWindowsProxyServer(mapped, "http:"), "http://127.0.0.1:7890");
  assert.equal(parseWindowsProxyServer("socks=127.0.0.1:7892", "https:"), "socks5h://127.0.0.1:7892");
});

test("shouldBypassProxy matches exact hosts, wildcards, suffixes, ports, and <local>", () => {
  const patterns = parseBypassList("localhost;127.*;*.internal,.corp.test,api.local:8443,<local>");
  assert.equal(shouldBypassProxy(new URL("http://localhost:11434/v1"), patterns), true);
  assert.equal(shouldBypassProxy(new URL("http://127.0.0.1:8080/v1"), patterns), true);
  assert.equal(shouldBypassProxy(new URL("https://gw.internal/v1"), patterns), true);
  assert.equal(shouldBypassProxy(new URL("https://sub.corp.test/v1"), patterns), true);
  assert.equal(shouldBypassProxy(new URL("https://api.local:8443/v1"), patterns), true);
  assert.equal(shouldBypassProxy(new URL("https://api.local:443/v1"), patterns), false);
  assert.equal(shouldBypassProxy(new URL("http://intranet/v1"), patterns), true);
  assert.equal(shouldBypassProxy(new URL("https://api.openai.com/v1"), patterns), false);
  assert.equal(shouldBypassProxy(new URL("https://api.openai.com/v1"), ["*"]), true);
});

test("resolveProxyUrl follows direct, custom, env, and Windows registry priority with NO_PROXY", async () => {
  const openai = new URL("https://api.openai.com/v1/responses");
  const local = new URL("http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(await resolveProxyUrl(openai, { mode: "direct" }), undefined);
  assert.equal(
    await resolveProxyUrl(openai, { mode: "custom", url: "socks5://127.0.0.1:1080" }),
    "socks5://127.0.0.1:1080",
  );
  assert.equal(
    await resolveProxyUrl(local, { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "127.*" }),
    undefined,
  );
  assert.equal(
    await resolveProxyUrl(
      openai,
      { mode: "system" },
      { env: { HTTPS_PROXY: "http://env-proxy:8080" }, platform: "win32" },
    ),
    "http://env-proxy:8080",
  );
  assert.equal(
    await resolveProxyUrl(
      openai,
      { mode: "system" },
      {
        env: {},
        platform: "win32",
        readWindowsProxy: async () => ({ enabled: true, server: "127.0.0.1:7890", override: "localhost;127.*" }),
      },
    ),
    "http://127.0.0.1:7890",
  );
  assert.equal(
    await resolveProxyUrl(
      local,
      { mode: "system" },
      {
        env: {},
        platform: "win32",
        readWindowsProxy: async () => ({ enabled: true, server: "127.0.0.1:7890", override: "localhost;127.*" }),
      },
    ),
    undefined,
  );
});

test("proxiedFetch streams responses through a real local HTTP proxy server", async (t) => {
  const seen: { url?: string | undefined; auth?: string | undefined; body?: string | undefined } = {};
  const proxy = http.createServer((req, res) => {
    seen.url = req.url;
    seen.auth = req.headers["proxy-authorization"];
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.body = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("chunk-1:");
      res.end("chunk-2");
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const addr = proxy.address() as net.AddressInfo;

  const response = await proxiedFetch(`http://alice:secret@127.0.0.1:${addr.port}`, "http://target.example/v1/models", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"ok":true}',
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "chunk-1:chunk-2");
  assert.equal(seen.url, "http://target.example/v1/models");
  assert.equal(seen.auth, `Basic ${Buffer.from("alice:secret").toString("base64")}`);
  assert.equal(seen.body, '{"ok":true}');
});

test("proxiedFetch tunnels HTTP traffic through a real local SOCKS5 server with auth", async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"via":"socks5"}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const upAddr = upstream.address() as net.AddressInfo;

  let sawAuth: { user: string; pass: string } | undefined;
  const socks = net.createServer((client) => {
    let stage: "greeting" | "auth" | "request" | "pipe" = "greeting";
    const onData = (chunk: Buffer): void => {
      if (stage === "greeting") {
        // Select username/password auth (0x02).
        client.write(Buffer.from([0x05, 0x02]));
        stage = "auth";
        return;
      }
      if (stage === "auth") {
        const uLen = chunk[1] ?? 0;
        const user = chunk.subarray(2, 2 + uLen).toString("utf8");
        const pLen = chunk[2 + uLen] ?? 0;
        const pass = chunk.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        sawAuth = { user, pass };
        client.write(Buffer.from([0x01, 0x00]));
        stage = "request";
        return;
      }
      if (stage === "request") {
        const port = chunk.readUInt16BE(chunk.length - 2);
        stage = "pipe";
        client.off("data", onData);
        const target = net.connect({ host: "127.0.0.1", port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          client.pipe(target);
          target.pipe(client);
        });
        target.on("error", () => client.destroy());
      }
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve) => socks.listen(0, "127.0.0.1", resolve));
  t.after(() => socks.close());
  const socksAddr = socks.address() as net.AddressInfo;

  const response = await proxiedFetch(
    `socks5://user1:pass2@127.0.0.1:${socksAddr.port}`,
    `http://example.local:${upAddr.port}/v1/models`,
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"via":"socks5"}');
  assert.deepEqual(sawAuth, { user: "user1", pass: "pass2" });
});

test("stripBrackets normalizes IPv6 literals and createWindowsProxyReader isolates instances", () => {
  assert.equal(stripBrackets("[::1]"), "::1");
  assert.equal(stripBrackets("[2001:db8::1]"), "2001:db8::1");
  assert.equal(stripBrackets("127.0.0.1"), "127.0.0.1");
  assert.equal(stripBrackets("api.example.com"), "api.example.com");

  const readerA = createWindowsProxyReader();
  const readerB = createWindowsProxyReader();
  assert.notEqual(readerA, readerB);
  assert.equal(typeof readerA, "function");
});

test("createProxyAwareFetch follows 3xx redirects, strips auth headers cross-origin, and tolerates malformed % in proxy credentials", async (t) => {
  const seen: {
    url?: string | undefined;
    auth?: string | undefined;
    apiKey?: string | undefined;
    proxyAuth?: string | undefined;
  }[] = [];
  const proxy = http.createServer((req, res) => {
    seen.push({
      url: req.url,
      auth: req.headers.authorization,
      apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
      proxyAuth: req.headers["proxy-authorization"],
    });
    if (req.url === "http://origin-a.example/start") {
      res.writeHead(302, { location: "http://origin-a.example/same" });
      res.end();
      return;
    }
    if (req.url === "http://origin-a.example/same") {
      res.writeHead(302, { location: "http://origin-b.example/final" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("redirected-ok");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const addr = proxy.address() as net.AddressInfo;

  const proxyFetch = createProxyAwareFetch(
    { mode: "custom", url: `http://user:p%ZZss@127.0.0.1:${addr.port}`, noProxy: "" },
    globalThis.fetch,
  );
  const response = await proxyFetch("http://origin-a.example/start", {
    method: "GET",
    headers: { authorization: "Bearer secret-token", "x-api-key": "key-123" },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "redirected-ok");
  assert.equal(seen.length, 3);
  // Same-origin redirect keeps auth headers.
  assert.equal(seen[1]?.auth, "Bearer secret-token");
  assert.equal(seen[1]?.apiKey, "key-123");
  // Cross-origin redirect strips sensitive headers.
  assert.equal(seen[2]?.auth, undefined);
  assert.equal(seen[2]?.apiKey, undefined);
  // Malformed % sequence in password fell back cleanly instead of throwing URIError.
  assert.equal(seen[0]?.proxyAuth, `Basic ${Buffer.from("user:p%ZZss").toString("base64")}`);
});
