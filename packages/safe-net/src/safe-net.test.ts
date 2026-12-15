// Adversarial unit tests for `@sokami/safe-net` (proxy decoupling, pinned-IP direct fetch, DNS fail-closed, Electron/child proxy adapters).

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  buildElectronProxyConfig,
  classifyIpAddress,
  createSafeProxyFetch,
  resolveGlobalProxyFromSettings,
  resolveProxyEnvVars,
  safeFetch,
} from "./index.ts";

describe("@sokami/safe-net", () => {
  it("classifies private, loopback, metadata, NAT64, 6to4, Teredo, and TUN Fake-IP addresses accurately", () => {
    assert.equal(classifyIpAddress("127.0.0.1"), "loopback");
    assert.equal(classifyIpAddress("::1"), "loopback");
    assert.equal(classifyIpAddress("169.254.169.254"), "metadata");
    assert.equal(classifyIpAddress("168.63.129.16"), "metadata");
    assert.equal(classifyIpAddress("fe80::1"), "metadata");
    assert.equal(classifyIpAddress("::ffff:169.254.169.254"), "metadata");
    assert.equal(classifyIpAddress("64:ff9b::169.254.169.254"), "metadata");
    assert.equal(classifyIpAddress("2002:a9fe:a9fe::1"), "metadata");
    assert.equal(classifyIpAddress("10.0.0.1"), "private");
    assert.equal(classifyIpAddress("172.16.0.1"), "private");
    assert.equal(classifyIpAddress("192.168.1.1"), "private");
    assert.equal(classifyIpAddress("fc00::1"), "private");
    assert.equal(classifyIpAddress("198.18.0.1"), "tun_fake_ip");
    assert.equal(classifyIpAddress("100.64.0.1"), "cgnat");
    assert.equal(classifyIpAddress("93.184.216.34"), "public");
  });

  it("F-P1-60: direct safeFetch pins validated IP (zero second DNS lookup) and fails closed on DNS errors", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`pinned-host=${req.headers.host}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      let lookupCalls = 0;
      const res = await safeFetch(
        `http://rebind.example:${port}/hello`,
        { method: "GET" },
        {
          allowLoopback: true,
          lookup: async () => {
            lookupCalls += 1;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        },
      );
      assert.equal(lookupCalls, 1, "must perform exactly ONE DNS lookup and pin the socket");
      assert.equal(await res.text(), `pinned-host=rebind.example:${port}`);

      // DNS failure MUST fail closed (never fail open!).
      await assert.rejects(
        () =>
          safeFetch(
            "https://unresolvable.invalid/api",
            { method: "GET" },
            {
              lookup: async () => {
                const err = new Error("ENOTFOUND") as NodeJS.ErrnoException;
                err.code = "ENOTFOUND";
                throw err;
              },
            },
          ),
        /ENOTFOUND/,
      );

      // DNS resolving to cloud metadata MUST fail closed even when allowLoopback=true!
      await assert.rejects(
        () =>
          safeFetch(
            "https://evil-rebind.example/meta",
            { method: "GET" },
            {
              allowLoopback: true,
              lookup: async () => [{ address: "169.254.169.254", family: 4 }],
            },
          ),
        /metadata/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("F-P1-20: decouples target SSRF blocking from trusted 127.0.0.1 proxy TCP connections and supports proxy-only DNS fallback", async () => {
    const seenProxyUrls: string[] = [];
    const proxyServer = createServer((req, res) => {
      seenProxyUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`via-proxy:${req.url}`);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = proxyServer.address() as AddressInfo;
    try {
      const proxy = { mode: "custom" as const, url: `http://127.0.0.1:${port}`, noProxy: "bypass.local" };

      // 1. Public target in proxy-only network (local DNS ENOTFOUND) succeeds via trusted 127.0.0.1 proxy!
      const res = await safeFetch(
        "http://public.example/resource",
        { method: "GET" },
        {
          proxy,
          allowProxyDnsFallback: true,
          lookup: async () => {
            const err = new Error("getaddrinfo ENOTFOUND") as NodeJS.ErrnoException;
            err.code = "ENOTFOUND";
            throw err;
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "via-proxy:http://public.example/resource");
      assert.deepEqual(seenProxyUrls, ["http://public.example/resource"]);

      // 2. Target SSRF checks STILL block metadata & loopback URLs BEFORE contacting the proxy!
      await assert.rejects(
        () => safeFetch("http://169.254.169.254/latest/meta-data/", { method: "GET" }, { proxy }),
        /metadata/,
      );
      await assert.rejects(() => safeFetch("http://127.0.0.1:8080/admin", { method: "GET" }, { proxy }), /loopback/);
      assert.equal(seenProxyUrls.length, 1, "blocked target URLs must never reach the proxy");

      // 3. `createSafeProxyFetch` reads live proxy config and blocks HTTPS -> HTTP redirect downgrade.
      const boundFetch = createSafeProxyFetch(() => proxy, {
        fetchImpl: async (url) => {
          if (String(url).startsWith("https://")) {
            return new Response(null, { status: 302, headers: { location: "http://public.example/plain" } });
          }
          return new Response("ok");
        },
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      await assert.rejects(() => boundFetch("https://public.example/start", { redirect: "follow" }), /HTTPS-to-HTTP/);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it("resolves settings, Electron proxy configs, and Windows WinINET + NO_PROXY env vars consistently", async () => {
    const map = new Map<string, unknown>([
      ["models.proxyMode", "custom"],
      ["models.proxyUrl", "socks5h://127.0.0.1:1080"],
      ["models.noProxy", "localhost,*.corp.test"],
    ]);
    const effective = resolveGlobalProxyFromSettings({ get: (k) => map.get(k) });
    assert.deepEqual(effective, {
      mode: "custom",
      url: "socks5h://127.0.0.1:1080",
      noProxy: "localhost,*.corp.test",
    });

    assert.deepEqual(buildElectronProxyConfig(effective), {
      mode: "fixed_servers",
      proxyRules: "socks5://127.0.0.1:1080",
      proxyBypassRules: "localhost,*.corp.test",
    });
    assert.deepEqual(buildElectronProxyConfig({ mode: "direct" }), { mode: "direct" });
    assert.deepEqual(buildElectronProxyConfig({ mode: "system", noProxy: "10.*" }), {
      mode: "system",
      proxyBypassRules: "10.*",
    });

    const winEnv = await resolveProxyEnvVars(
      { mode: "system", noProxy: "extra.local" },
      {
        env: {},
        platform: "win32",
        readWindowsProxy: async () => ({
          enabled: true,
          server: "127.0.0.1:7890",
          override: "localhost;127.*;<local>",
        }),
      },
    );
    assert.equal(winEnv.httpProxy, "http://127.0.0.1:7890");
    assert.equal(winEnv.httpsProxy, "http://127.0.0.1:7890");
    assert.equal(winEnv.noProxy, "localhost,127.*,<local>,extra.local");
  });
});
