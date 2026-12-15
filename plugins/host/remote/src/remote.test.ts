import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { PROTOCOL_VERSION, type RemoteDeviceId } from "@sokami/contracts";
import * as platform from "@sokami/host-platform";
import type { StartFailure } from "@sokami/host-platform/protocol";
import * as rpc from "@sokami/host-rpc";
import * as settings from "@sokami/host-settings";
import * as storage from "@sokami/host-storage";
import type { Connection } from "@sokami/rpc";
import { createConnection, wsClientTransport } from "@sokami/rpc/node";
import { memoryTransportPair } from "@sokami/rpc/testing";
import * as remote from "./index.ts";
import { REMOTE_WS_CLOSE_REVOKED, REMOTE_WS_PROTOCOL, type RemoteDevice, type RemoteStatus } from "./protocol.ts";
import {
  generateBearerToken,
  isHostHeaderTrusted,
  isLoopbackHost,
  isOriginAllowed,
  isValidBindHost,
  normalizeAllowedOrigin,
  rateLimitKeyForIp,
  timingSafeHexEqual,
} from "./security.ts";
import { createRemoteDeviceStore } from "./store.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.env.TMP ?? process.env.TEMP ?? tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForStatus(
  client: Connection,
  predicate: (status: RemoteStatus) => boolean,
  timeoutMs = 5000,
): Promise<RemoteStatus> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = (await client.request("remote/status", {})) as { status: RemoteStatus };
    if (predicate(res.status)) return res.status;
    await new Promise((r) => setTimeout(r, 20));
  }
  const final = (await client.request("remote/status", {})) as { status: RemoteStatus };
  throw new Error(`Timed out waiting for status; got ${JSON.stringify(final.status)}`);
}

async function rawUpgradeStatus(urlStr: string, headers: Record<string, string> = {}): Promise<number> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
        ...headers,
      },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });
}

async function setupHarness(webRoot?: string) {
  const home = makeTempDir("sokami-remote-test-");
  const ctx = new Context();
  const [platEnd, platHost] = memoryTransportPair();
  const platConn = createConnection(platEnd, { onRequest: () => ({}) });
  const [guiEnd, guiHost] = memoryTransportPair();
  const closing = new AbortController();
  const started = Promise.withResolvers<readonly string[]>();

  const fPlatform = ctx.plugin(platform, {
    appVersion: "0.1.0-test",
    paths: {
      root: home,
      data: join(home, "data"),
      credentials: join(home, "credentials"),
      logs: join(home, "logs"),
      plugins: join(home, "plugins"),
      ...(webRoot !== undefined ? { webRoot } : {}),
    },
    transport: platHost,
    startFailure: new Promise<StartFailure>(() => {}),
    shutdown: async () => {},
  });
  const fRpc = ctx.plugin(rpc, {
    appVersion: "0.1.0-test",
    onClient(listener) {
      listener(guiHost);
      return () => {};
    },
    started: started.promise,
    closing: closing.signal,
  });
  const fStorage = ctx.plugin(storage);
  const fSettings = ctx.plugin(settings);
  const fRemote = ctx.plugin(remote, { allowEphemeralPort: true, heartbeatMs: 0 });
  const fibers = [fPlatform, fRpc, fStorage, fSettings, fRemote];
  await Promise.all(fibers);
  started.resolve(["platform", "rpc", "storage", "settings", "remote"]);

  const localClient = createConnection(guiEnd);
  await localClient.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: "test-local", version: "0.1.0" },
  });

  return {
    ctx,
    home,
    localClient,
    async dispose() {
      closing.abort();
      localClient.close();
      for (const fiber of [...fibers].reverse()) {
        await fiber.dispose();
      }
      platConn.close();
    },
  };
}

describe("@sokami/host-remote integration", () => {
  it("stays disabled by default and pairs, streams RPC, serves hardened static files, and revokes live sockets", async () => {
    const webDir = makeTempDir("sokami-remote-web-");
    const outsideDir = makeTempDir("sokami-remote-outside-");
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>Sokami Web</body></html>");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(join(webDir, "assets", "app.js"), "console.log('ok');");
    writeFileSync(join(outsideDir, "secret.txt"), "TOP-SECRET");
    try {
      symlinkSync(join(outsideDir, "secret.txt"), join(webDir, "escape.txt"));
    } catch {
      // Symlink creation on unprivileged Windows may fail without Developer Mode; test skips only if absent.
    }

    const h = await setupHarness(webDir);
    try {
      // 1. Default disabled
      const initial = (await h.localClient.request("remote/status", {})) as { status: RemoteStatus };
      assert.equal(initial.status.enabled, false);
      assert.equal(initial.status.listening, false);
      assert.equal(initial.status.webAvailable, true);
      await assert.rejects(() => h.localClient.request("remote/createPairingCode", {}));

      // 2. Enable on 127.0.0.1:0
      await h.localClient.request("settings/set", { key: "remote.port", value: 0 });
      await h.localClient.request("settings/set", { key: "remote.enabled", value: true });
      const live = await waitForStatus(h.localClient, (s) => s.listening && s.port > 0);
      const baseUrl = `http://127.0.0.1:${live.port}`;
      const wsUrl = `ws://127.0.0.1:${live.port}/ws`;
      assert.equal(live.tls, false);
      assert.equal(live.nonLoopbackWithoutTls, false);

      // 3. Health & static security headers + traversal/symlink rejection
      const health = await fetch(`${baseUrl}/api/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true, protocolVersion: PROTOCOL_VERSION });
      assert.equal(health.headers.get("x-content-type-options"), "nosniff");
      assert.equal(health.headers.get("x-frame-options"), "DENY");
      assert.ok((health.headers.get("content-security-policy") ?? "").includes("default-src 'self'"));

      const indexRes = await fetch(`${baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.equal(indexRes.headers.get("cache-control"), "no-store");
      assert.match(await indexRes.text(), /Sokami Web/);

      const assetRes = await fetch(`${baseUrl}/assets/app.js`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get("cache-control") ?? "", /immutable/);

      const spaRes = await fetch(`${baseUrl}/sessions/ses_123`, { headers: { Accept: "text/html" } });
      assert.equal(spaRes.status, 200);

      const missingAsset = await fetch(`${baseUrl}/assets/missing.js`);
      assert.equal(missingAsset.status, 404);

      const traversal = await fetch(`${baseUrl}/%2e%2e/secret.txt`);
      assert.equal(traversal.status, 404);

      const symlinkRes = await fetch(`${baseUrl}/escape.txt`);
      assert.equal(symlinkRes.status, 404);

      // 4. Pairing code creation + bad origin rejection + valid pair + single-use check
      const issued = (await h.localClient.request("remote/createPairingCode", { ttlSeconds: 120 })) as {
        code: string;
        expiresAt: number;
      };
      assert.match(issued.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

      const badOriginPair = await fetch(`${baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ code: issued.code, deviceName: "Evil" }),
      });
      assert.equal(badOriginPair.status, 403);

      const pairRes = await fetch(`${baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: issued.code.toLowerCase().replace("-", " "), deviceName: "My Pixel 9" }),
      });
      assert.equal(pairRes.status, 200);
      assert.equal(pairRes.headers.get("cache-control"), "no-store");
      const paired = (await pairRes.json()) as {
        deviceId: RemoteDeviceId;
        deviceName: string;
        token: string;
        protocolVersion: number;
      };
      assert.ok(paired.token.startsWith("skm_"));
      assert.equal(paired.deviceName, "My Pixel 9");

      // Reuse of single-use code rejected
      const reuse = await fetch(`${baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: issued.code, deviceName: "Replay" }),
      });
      assert.equal(reuse.status, 401);

      // DB stores ONLY SHA-256 hash, NEVER plaintext bearer token!
      const rawRow = h.ctx.storage
        .prepare("SELECT token_hash FROM remote_device WHERE id = ?")
        .get(paired.deviceId) as { token_hash: string };
      assert.equal(rawRow.token_hash.length, 64);
      assert.notEqual(rawRow.token_hash, paired.token);
      assert.equal(rawRow.token_hash.includes("skm_"), false);

      // 5. WebSocket auth hardening: reject query token, bad Origin, missing token
      assert.equal(await rawUpgradeStatus(`${baseUrl}/ws?token=${paired.token}`), 400);
      assert.equal(
        await rawUpgradeStatus(`${baseUrl}/ws`, {
          Authorization: `Bearer ${paired.token}`,
          Origin: "https://evil.example",
        }),
        403,
      );
      assert.equal(await rawUpgradeStatus(`${baseUrl}/ws`), 401);

      // 6. Browser-style Sec-WebSocket-Protocol auth: server echoes ONLY `sokami-rpc`, NEVER the bearer token!
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const sock = new WebSocket(wsUrl, [REMOTE_WS_PROTOCOL, `bearer.${paired.token}`]);
        sock.addEventListener("open", () => resolve(sock), { once: true });
        sock.addEventListener("error", () => reject(new Error("WS failed to connect")), { once: true });
      });
      assert.equal(ws.protocol, REMOTE_WS_PROTOCOL);

      const remoteNotifs: string[] = [];
      const closePromise = new Promise<CloseEvent>((resolve) => {
        ws.addEventListener("close", (evt) => resolve(evt), { once: true });
      });
      const remoteRpc = createConnection(wsClientTransport(ws), {
        onNotification(method) {
          remoteNotifs.push(method);
        },
      });
      const initRes = (await remoteRpc.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "sokami-web-test", version: "0.1.0" },
      })) as { protocolVersion: number; plugins: string[] };
      assert.equal(initRes.protocolVersion, PROTOCOL_VERSION);
      assert.ok(initRes.plugins.includes("remote"));

      // Native Authorization: Bearer header also accepted (wait for the destroyed probe socket's FIN to settle).
      assert.equal(await rawUpgradeStatus(`${baseUrl}/ws`, { Authorization: `Bearer ${paired.token}` }), 101);
      await waitForStatus(h.localClient, (s) => s.activeConnections === 1);

      // Active connection count reflected in device list
      const listed = (await h.localClient.request("remote/listDevices", {})) as { devices: RemoteDevice[] };
      assert.equal(listed.devices.length, 1);
      assert.equal(listed.devices[0]?.activeConnections, 1);

      // 7. Revoke immediately terminates open live socket with 4001 and blocks reconnect!
      const revoked = (await h.localClient.request("remote/revokeDevice", { deviceId: paired.deviceId })) as {
        disconnected: number;
      };
      assert.equal(revoked.disconnected, 1);
      const closeEvt = await closePromise;
      assert.equal(closeEvt.code, REMOTE_WS_CLOSE_REVOKED);
      await remoteRpc.closed;

      // Reconnect with revoked token rejected 401
      assert.equal(await rawUpgradeStatus(`${baseUrl}/ws`, { Authorization: `Bearer ${paired.token}` }), 401);

      // 8. Brute-force lockout triggers 429 with Retry-After
      await h.localClient.request("remote/createPairingCode", { ttlSeconds: 120 });
      for (let i = 0; i < 4; i += 1) {
        const bad = await fetch(`${baseUrl}/api/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: "0000-0000", deviceName: "Guess" }),
        });
        // One prior replay failure already occurred from this IP.
        assert.equal(bad.status, 401);
      }
      const locked = await fetch(`${baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "0000-0000", deviceName: "Guess" }),
      });
      assert.equal(locked.status, 429);
      assert.ok(Number(locked.headers.get("retry-after") ?? "0") >= 1);

      // 9. Half-configured TLS fails closed (never falls back to plain HTTP!)
      await h.localClient.request("settings/set", { key: "remote.tlsCertPath", value: join(webDir, "missing.pem") });
      const tlsErrStatus = await waitForStatus(h.localClient, (s) => !s.listening && s.lastError !== null);
      assert.equal(tlsErrStatus.listening, false);
      assert.match(tlsErrStatus.lastError ?? "", /tlsKeyPath|must be configured/i);
    } finally {
      await h.dispose();
    }
  });

  it("revokeAll disconnects multiple paired devices immediately and clears active pairing code", async () => {
    const h = await setupHarness();
    try {
      await h.localClient.request("settings/set", { key: "remote.port", value: 0 });
      await h.localClient.request("settings/set", { key: "remote.enabled", value: true });
      const live = await waitForStatus(h.localClient, (s) => s.listening && s.port > 0);
      const baseUrl = `http://127.0.0.1:${live.port}`;
      const wsUrl = `ws://127.0.0.1:${live.port}/ws`;

      const pairOne = async (name: string) => {
        const { code } = (await h.localClient.request("remote/createPairingCode", {})) as { code: string };
        const res = await fetch(`${baseUrl}/api/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, deviceName: name }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as { token: string };
      };

      const d1 = await pairOne("Laptop Web");
      const d2 = await pairOne("Android Phone");
      // Issue a third unused code to verify revokeAll cancels it too.
      await h.localClient.request("remote/createPairingCode", {});

      const openWs = (token: string) =>
        new Promise<WebSocket>((resolve, reject) => {
          const sock = new WebSocket(wsUrl, [REMOTE_WS_PROTOCOL, `bearer.${token}`]);
          sock.addEventListener("open", () => resolve(sock), { once: true });
          sock.addEventListener("error", () => reject(new Error("open failed")), { once: true });
        });

      const ws1 = await openWs(d1.token);
      const ws2 = await openWs(d2.token);
      const c1 = new Promise<number>((r) => ws1.addEventListener("close", (e) => r(e.code), { once: true }));
      const c2 = new Promise<number>((r) => ws2.addEventListener("close", (e) => r(e.code), { once: true }));

      const res = (await h.localClient.request("remote/revokeAll", {})) as {
        revokedCount: number;
        disconnected: number;
      };
      assert.equal(res.revokedCount, 2);
      assert.equal(res.disconnected, 2);
      assert.equal(await c1, REMOTE_WS_CLOSE_REVOKED);
      assert.equal(await c2, REMOTE_WS_CLOSE_REVOKED);

      const afterStatus = (await h.localClient.request("remote/status", {})) as { status: RemoteStatus };
      assert.equal(afterStatus.status.pairedDeviceCount, 0);
      assert.equal(afterStatus.status.activePairingCode, null);
      assert.equal(afterStatus.status.activeConnections, 0);

      const withHistory = (await h.localClient.request("remote/listDevices", { includeRevoked: true })) as {
        devices: RemoteDevice[];
      };
      assert.equal(withHistory.devices.length, 2);
      assert.ok(withHistory.devices.every((d) => d.revokedAt !== null));
    } finally {
      await h.dispose();
    }
  });

  it("hardens remote privilege separation, malformed PEM, DNS rebinding, ADS, $/cancelRequest, and auth-check", async () => {
    // Pure security helper regressions
    assert.equal(timingSafeHexEqual("deadZZZZ", "deadYYYY"), false);
    assert.equal(timingSafeHexEqual("dead1", "dead2"), false);
    assert.equal(timingSafeHexEqual("deadbeef", "deadbeef"), true);
    assert.equal(isLoopbackHost("::ffff:127.evil"), false);
    assert.equal(isLoopbackHost("::0:1"), true);
    assert.equal(isLoopbackHost("::ffff:127.0.0.1"), true);
    assert.equal(isValidBindHost("[::1"), false);
    assert.equal(isValidBindHost("[127.0.0.1]"), false);
    assert.equal(isValidBindHost("[::1]"), true);
    assert.equal(normalizeAllowedOrigin("https://*.example.com"), null);
    assert.equal(normalizeAllowedOrigin("https://app.example.com"), "https://app.example.com");
    assert.equal(rateLimitKeyForIp("2001:db8:abcd:12::1"), rateLimitKeyForIp("2001:db8:abcd:12::beef"));

    const webDir = makeTempDir("sokami-remote-sec-web-");
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>OK</body></html>");
    const badCert = join(webDir, "bad-cert.pem");
    const badKey = join(webDir, "bad-key.pem");
    writeFileSync(badCert, "NOT A VALID PEM CERT");
    writeFileSync(badKey, "NOT A VALID PEM KEY");

    const h = await setupHarness(webDir);
    try {
      const updated = (await h.localClient.request("remote/updateConfig", {
        port: 0,
        enabled: true,
      })) as { status: RemoteStatus };
      assert.equal(updated.status.listening, true);
      const port = updated.status.port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const wsUrl = `ws://127.0.0.1:${port}/ws`;

      // NTFS ADS blocked on Windows
      if (process.platform === "win32") {
        const adsRes = await fetch(`${baseUrl}/index.html::$DATA`);
        assert.equal(adsRes.status, 404);
      }

      // Protocol-relative request target rejected 400
      const protoRelStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({ hostname: "127.0.0.1", port, path: "//evil.example/api/health", method: "GET" });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(protoRelStatus, 400);

      // Pair a device
      const { code } = (await h.localClient.request("remote/createPairingCode", {})) as { code: string };
      const pairRes = await fetch(`${baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Remote Audit Client" }),
      });
      assert.equal(pairRes.status, 200);
      const { deviceId, token } = (await pairRes.json()) as { deviceId: RemoteDeviceId; token: string };

      // Case-insensitive query token ban & duplicate bearer subprotocol ban
      assert.equal(await rawUpgradeStatus(`${baseUrl}/ws?TOKEN=${token}`, { Authorization: `Bearer ${token}` }), 400);
      assert.equal(
        await rawUpgradeStatus(`${baseUrl}/ws`, {
          "Sec-WebSocket-Protocol": `${REMOTE_WS_PROTOCOL}, bearer.${token}, bearer.${token}`,
        }),
        400,
      );

      // DNS rebinding Host reflection rejected 403 (both with Origin and without Origin!)
      assert.equal(
        await rawUpgradeStatus(`${baseUrl}/ws`, {
          Host: `evil.example:${port}`,
          Origin: `http://evil.example:${port}`,
          Authorization: `Bearer ${token}`,
        }),
        403,
      );
      const rebindHealth = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          hostname: "127.0.0.1",
          port,
          path: "/api/health",
          method: "GET",
          headers: { Host: `evil.example:${port}` },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(rebindHealth, 403);

      // CSP connect-src allows cross-origin http/https/ws/wss under non-TLS (P1-21 decision).
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.match(healthRes.headers.get("content-security-policy") ?? "", /connect-src 'self' http: https: ws: wss:/);

      // CORS exposes Retry-After header.
      const corsHealth = await fetch(`${baseUrl}/api/health`, { headers: { Origin: baseUrl } });
      assert.equal(corsHealth.headers.get("access-control-expose-headers"), "Retry-After");

      // Dedicated `/sandbox/artifact.html` serves strict opaque-origin sandbox headers even when `serveWeb: false`.
      const sandboxGet = await fetch(`${baseUrl}/sandbox/artifact.html`);
      assert.equal(sandboxGet.status, 200);
      assert.equal(sandboxGet.headers.get("cache-control"), "no-store");
      assert.equal(sandboxGet.headers.get("x-content-type-options"), "nosniff");
      assert.equal(sandboxGet.headers.get("referrer-policy"), "no-referrer");
      const sandboxCsp = sandboxGet.headers.get("content-security-policy") ?? "";
      assert.match(sandboxCsp, /sandbox allow-scripts allow-forms/);
      assert.match(sandboxCsp, /connect-src 'none'/);
      assert.match(sandboxCsp, /frame-ancestors 'self'(?:;|$)/);
      const sandboxHtml = await sandboxGet.text();
      assert.ok(sandboxHtml.includes('e.origin==="null"'));
      assert.ok(sandboxHtml.includes('window.name=""'));

      const sandboxHead = await fetch(`${baseUrl}/sandbox/artifact.html`, { method: "HEAD" });
      assert.equal(sandboxHead.status, 200);
      assert.equal(await sandboxHead.text(), "");

      const sandboxEvilHost = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          hostname: "127.0.0.1",
          port,
          path: "/sandbox/artifact.html",
          method: "GET",
          headers: { Host: `evil.example:${port}` },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(sandboxEvilHost, 403);

      // Even when `serveWeb` is disabled, `/sandbox/artifact.html` stays available while static `/` returns 404.
      await h.localClient.request("remote/updateConfig", { serveWeb: false });
      const rootDisabled = await fetch(`${baseUrl}/`);
      assert.equal(rootDisabled.status, 404);
      const sandboxStillAvailable = await fetch(`${baseUrl}/sandbox/artifact.html`);
      assert.equal(sandboxStillAvailable.status, 200);
      await h.localClient.request("remote/updateConfig", { serveWeb: true });

      // /api/auth-check returns 200 for active token
      const authOk = await fetch(`${baseUrl}/api/auth-check`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authOk.status, 200);

      // Malformed $/cancelRequest closes socket with 1003 without crashing Host
      const badWs = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(wsUrl, [REMOTE_WS_PROTOCOL, `bearer.${token}`]);
        s.addEventListener("open", () => resolve(s), { once: true });
        s.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
      });
      const badClose = new Promise<number>((r) => badWs.addEventListener("close", (e) => r(e.code), { once: true }));
      badWs.send(JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: null }));
      assert.equal(await badClose, 1003);

      // Connect legitimate remote RPC client and verify privilege boundary!
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(wsUrl, [REMOTE_WS_PROTOCOL, `bearer.${token}`]);
        s.addEventListener("open", () => resolve(s), { once: true });
        s.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
      });
      const remoteRpc = createConnection(wsClientTransport(ws));
      await remoteRpc.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "remote-check", version: "0.1.0" },
      });

      // Local issues a pairing code; remote `remote/status` must strip pairing hint, endpoints, host & lastError!
      await h.localClient.request("remote/createPairingCode", {});
      const remoteStatus = (await remoteRpc.request("remote/status", {})) as { status: RemoteStatus };
      assert.equal(remoteStatus.status.activePairingCode, null);
      assert.deepEqual(remoteStatus.status.urls, []);
      assert.deepEqual(remoteStatus.status.endpoints, []);
      assert.equal(remoteStatus.status.host, "");

      // Remote default-deny allowlist blocks non-allowlisted methods (including settings/get, settings/set, remote/* mutations).
      await assert.rejects(() => remoteRpc.request("remote/createPairingCode", {}));
      await assert.rejects(() => remoteRpc.request("remote/cancelPairingCode", {}));
      await assert.rejects(() => remoteRpc.request("remote/listDevices", {}));
      await assert.rejects(() => remoteRpc.request("remote/revokeDevice", { deviceId }));
      await assert.rejects(() => remoteRpc.request("remote/revokeAll", {}));
      await assert.rejects(() => remoteRpc.request("remote/updateConfig", { host: "0.0.0.0" }));
      await assert.rejects(() => remoteRpc.request("settings/get", {}));
      await assert.rejects(() => remoteRpc.request("settings/set", { key: "remote.tlsCertPath", value: "" }));

      // Revoke and verify /api/auth-check returns 401
      await h.localClient.request("remote/revokeDevice", { deviceId });
      await remoteRpc.closed;
      const authRevoked = await fetch(`${baseUrl}/api/auth-check`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authRevoked.status, 401);

      // Malformed PEM fails closed cleanly without crashing Host!
      const badTlsRes = (await h.localClient.request("remote/updateConfig", {
        tlsCertPath: badCert,
        tlsKeyPath: badKey,
      })) as { status: RemoteStatus };
      assert.equal(badTlsRes.status.listening, false);
      assert.ok(badTlsRes.status.lastError !== null && badTlsRes.status.lastError.length > 0);
    } finally {
      await h.dispose();
    }
  });

  it("F-P1-07: normalizes reverse-proxy Host:443, enforces Host check even with allowed Origin, and blocks cross-site Sec-Fetch-Site", () => {
    const httpBehindProxy = { bindHost: "127.0.0.1", boundPort: 7420, tls: false };
    const allowed = ["https://sokami.example.com"];

    assert.equal(
      isHostHeaderTrusted("sokami.example.com:443", httpBehindProxy, allowed),
      true,
      "reverse-proxy HTTPS->HTTP Host:443 must match https://sokami.example.com",
    );
    assert.equal(isHostHeaderTrusted("sokami.example.com", httpBehindProxy, allowed), true);
    assert.equal(isHostHeaderTrusted("sokami.example.com:8443", httpBehindProxy, allowed), false);
    assert.equal(isHostHeaderTrusted("evil.example.com:443", httpBehindProxy, allowed), false);

    // Origin in allowedOrigins MUST NOT bypass untrusted Host header (DNS rebinding guard).
    assert.equal(
      isOriginAllowed("https://sokami.example.com", "evil.example.com:7420", httpBehindProxy, allowed),
      false,
    );
    assert.equal(
      isOriginAllowed("https://sokami.example.com", "sokami.example.com:443", httpBehindProxy, allowed, "cross-site"),
      true,
    );

    // Sec-Fetch-Site: cross-site without an explicitly allowed Origin must be rejected!
    assert.equal(isOriginAllowed(undefined, "127.0.0.1:7420", httpBehindProxy, [], "cross-site"), false);
    assert.equal(isOriginAllowed("http://127.0.0.1:7420", "127.0.0.1:7420", httpBehindProxy, [], "cross-site"), false);
    assert.equal(isOriginAllowed("http://127.0.0.1:7420", "127.0.0.1:7420", httpBehindProxy, [], "same-origin"), true);
    assert.equal(isOriginAllowed(undefined, "127.0.0.1:7420", httpBehindProxy, [], undefined), true);
  });

  it("F-P1-06 & F-P1-09: supports single-use /api/ws-ticket upgrade, rejects ticket replay, enforces idle TTL, and serves remote/ping", async () => {
    const h = await setupHarness();
    try {
      const cfgRes = (await h.localClient.request("remote/updateConfig", {
        enabled: true,
        host: "127.0.0.1",
        port: 0,
      })) as { status: RemoteStatus };
      const port = cfgRes.status.port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const pairCode = (await h.localClient.request("remote/createPairingCode", {})) as { code: string };
      const pairRes = await fetch(`${baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pairCode.code, deviceName: "Ticket Device" }),
      });
      assert.equal(pairRes.status, 200);
      const { token, deviceId } = (await pairRes.json()) as { token: string; deviceId: RemoteDeviceId };

      // 1. Exchange bearer token for a single-use short-lived WS ticket
      const ticketRes = await fetch(`${baseUrl}/api/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(ticketRes.status, 200);
      const { ticket } = (await ticketRes.json()) as { ticket: string; expiresAt: number };
      assert.match(ticket, /^wsk_[A-Za-z0-9_-]{43}$/);

      // 2. Connect via `Sec-WebSocket-Protocol: sokami-rpc, ticket.<wsk_...>` (never leaking static `skm_...`!)
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [REMOTE_WS_PROTOCOL, `ticket.${ticket}`]);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
      });
      assert.equal(ws.protocol, REMOTE_WS_PROTOCOL);

      const remoteRpc = createConnection(wsClientTransport(ws));
      await remoteRpc.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "web-ticket-test", version: "0.1.0" },
      });

      // 3. F-P1-09: `remote/ping` succeeds over remote WebSocket for application-level heartbeat
      const pingRes = (await remoteRpc.request("remote/ping", {})) as { now: number };
      assert.equal(typeof pingRes.now, "number");
      assert.ok(pingRes.now > 0);

      // 4. Replaying the already-consumed single-use ticket MUST fail with HTTP 401
      const replayStatus = await rawUpgradeStatus(`${baseUrl}/ws`, {
        "Sec-WebSocket-Protocol": `${REMOTE_WS_PROTOCOL}, ticket.${ticket}`,
      });
      assert.equal(replayStatus, 401, "replaying a consumed single-use WS ticket must be rejected");

      // 5. Minting another ticket and revoking the device before redemption MUST reject the ticket
      const ticket2Res = await fetch(`${baseUrl}/api/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(ticket2Res.status, 200);
      const { ticket: ticket2 } = (await ticket2Res.json()) as { ticket: string };
      await h.localClient.request("remote/revokeDevice", { deviceId });
      await remoteRpc.closed;
      const revokedTicketStatus = await rawUpgradeStatus(`${baseUrl}/ws`, {
        "Sec-WebSocket-Protocol": `${REMOTE_WS_PROTOCOL}, ticket.${ticket2}`,
      });
      assert.equal(revokedTicketStatus, 401, "revoking device must invalidate unredeemed WS tickets");

      // 6. Idle TTL test on RemoteDeviceStore: device idle past TTL returns null
      let fakeNow = 1_000_000;
      const ttlStore = createRemoteDeviceStore(h.ctx.storage, () => fakeNow, 60_000);
      const fresh = generateBearerToken();
      const created = ttlStore.create({ name: "TTL Device", tokenHash: fresh.tokenHash, ip: "127.0.0.1" });
      assert.equal(ttlStore.findActiveByTokenHash(fresh.tokenHash)?.id, created.id);
      fakeNow += 59_000;
      assert.equal(ttlStore.findActiveByTokenHash(fresh.tokenHash)?.id, created.id);
      fakeNow += 2_000;
      assert.equal(ttlStore.findActiveByTokenHash(fresh.tokenHash), null, "token idle beyond TTL must expire");
      assert.equal(ttlStore.findActiveById(created.id), null, "findActiveById must also enforce idle TTL");
    } finally {
      await h.dispose();
    }
  });
});
