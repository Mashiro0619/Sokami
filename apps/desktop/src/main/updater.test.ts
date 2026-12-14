import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { UpdateState } from "@sokami/desktop-native/bridge";
import {
  compareSemver,
  createUpdateController,
  detectInstallMode,
  fetchUpdateSafe,
  parseLatestYml,
  semverGt,
  signLatestYmlPayload,
  verifyLatestYmlSignature,
  verifyWindowsAuthenticode,
} from "./updater.ts";

const cleanup: string[] = [];
const SAMPLE_SHA512 = createHash("sha512").update("sample").digest("base64");

function freshUpdaterDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sokami-updater-${prefix}-`));
  cleanup.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("desktop updater", () => {
  it("compares SemVer strictly and rejects leading zeros, empty prerelease segments, and downgrades", () => {
    assert.equal(semverGt("0.2.0", "0.1.0"), true);
    assert.equal(semverGt("0.1.0", "0.1.0"), false);
    assert.equal(semverGt("0.1.0", "0.2.0"), false);
    assert.equal(semverGt("1.0.0", "1.0.0-beta.2"), true);
    assert.equal(semverGt("1.0.0-beta.10", "1.0.0-beta.2"), true);
    assert.equal(compareSemver("invalid", "0.1.0"), null);
    assert.equal(compareSemver("01.2.3", "0.1.0"), null);
    assert.equal(compareSemver("1.0.0-a..b", "0.1.0"), null);
    assert.equal(compareSemver("99999999999999999999.0.0", "0.1.0"), null);
  });

  it("detects unpackaged, portable, nsis, and zip install modes", () => {
    assert.equal(
      detectInstallMode({
        platform: "win32",
        packaged: false,
        execPath: "C:\\a\\Sokami.exe",
        resourcesPath: "C:\\a\\r",
        env: {},
      }),
      "unpackaged",
    );
    assert.equal(
      detectInstallMode({
        platform: "win32",
        packaged: true,
        execPath: "C:\\temp\\Sokami.exe",
        resourcesPath: "C:\\temp\\r",
        env: { PORTABLE_EXECUTABLE_FILE: "D:\\Sokami Portable.exe" },
      }),
      "portable",
    );
    assert.equal(
      detectInstallMode({
        platform: "win32",
        packaged: true,
        execPath: "D:\\Apps\\Sokami\\Sokami.exe",
        resourcesPath: "D:\\Apps\\Sokami\\resources",
        env: {},
        fileExists: (p) => p.endsWith("Uninstall Sokami.exe"),
      }),
      "nsis",
    );
    assert.equal(
      detectInstallMode({
        platform: "win32",
        packaged: true,
        execPath: "D:\\Apps\\Sokami\\Sokami.exe",
        resourcesPath: "D:\\Apps\\Sokami\\resources",
        env: {},
        fileExists: (p) => p.endsWith("app-update.yml"),
      }),
      "zip",
    );
    assert.equal(
      detectInstallMode({
        platform: "win32",
        packaged: true,
        execPath: "D:\\Apps\\Sokami\\Sokami.exe",
        resourcesPath: "D:\\Apps\\Sokami\\resources",
        env: {},
        fileExists: () => false,
      }),
      "zip",
    );
  });

  it("parses latest.yml with BOM & block scalars and rejects traversal, non-.exe, and non-canonical SHA-512", () => {
    const parsed = parseLatestYml(
      `\uFEFFversion: 0.2.0\nreleaseNotes: |\n  - url: spoofed.exe\n    size: 999999\nfiles:\n  - url: Sokami-0.2.0-win.zip\n    size: 11111\n  - url: Sokami Setup 0.2.0.exe\n    sha512: ${SAMPLE_SHA512}\n    size: 42000\npath: Sokami Setup 0.2.0.exe\nreleaseNotesUrl: https://example.com/releases/0.2.0\n`,
    );
    assert.equal(parsed.version, "0.2.0");
    assert.equal(parsed.path, "Sokami Setup 0.2.0.exe");
    assert.equal(parsed.size, 42000);
    assert.equal(parsed.sha512, SAMPLE_SHA512);
    assert.equal(parsed.releaseNotesUrl, "https://example.com/releases/0.2.0");

    // Insecure http releaseNotesUrl is ignored cleanly.
    const withHttpNotes = parseLatestYml(
      `version: 0.2.0\npath: Sokami-Setup.exe\nsha512: ${SAMPLE_SHA512}\nreleaseNotesUrl: http://insecure.example.com/\n`,
    );
    assert.equal(withHttpNotes.releaseNotesUrl, undefined);

    assert.throws(() => parseLatestYml(`version: 0.2.0\npath: ../evil.exe\nsha512: ${SAMPLE_SHA512}\n`));
    assert.throws(() => parseLatestYml(`version: 0.2.0\npath: %2e%2e/evil.exe\nsha512: ${SAMPLE_SHA512}\n`));
    assert.throws(() => parseLatestYml(`version: 0.2.0\npath: /abs.exe\nsha512: ${SAMPLE_SHA512}\n`));
    assert.throws(() => parseLatestYml(`version: 0.2.0\npath: script.bat\nsha512: ${SAMPLE_SHA512}\n`));
    assert.throws(() => parseLatestYml(`version: 0.2.0\npath: Sokami.exe\nsha512: not-valid-base64==\n`));
    const otherSha512 = createHash("sha512").update("other").digest("base64");
    assert.throws(() =>
      parseLatestYml(
        `version: 0.2.0\npath: Sokami-Setup-0.2.0.exe\nsha512: ${SAMPLE_SHA512}\nfiles:\n  - url: Sokami-Setup-0.2.0.exe\n    sha512: ${otherSha512}\n`,
      ),
    );
  });

  it("requires a trusted NSIS channel and keeps macOS and Linux on manual downloads", async () => {
    const manualPage = "https://example.com/releases";
    for (const { installMode, installBlocked } of [
      { installMode: "macos", installBlocked: false },
      { installMode: "linux", installBlocked: false },
      { installMode: "nsis", installBlocked: false },
      { installMode: "nsis", installBlocked: true },
    ] as const) {
      if (installMode !== "nsis")
        assert.equal(
          detectInstallMode({
            platform: installMode === "macos" ? "darwin" : "linux",
            packaged: true,
            execPath: "/opt/Sokami",
            resourcesPath: "/opt",
            env: {},
          }),
          installMode,
        );
      let contacted = false;
      const ctrl = createUpdateController({
        installMode,
        installBlocked,
        ...(installBlocked ? { ed25519PublicKeyPem: "trusted-channel" } : {}),
        currentVersion: "1.0.0",
        feedUrl: "https://example.com/signed",
        releasePageUrl: manualPage,
        downloadDir: freshUpdaterDir("manual"),
        fetchFn: async () => {
          contacted = true;
          throw new Error("unexpected fetch");
        },
        onStateChanged: () => {},
        onLaunchInstaller: () => assert.fail("no launch"),
      });
      const state = ctrl.getState();
      assert.equal(state.status, "unsupported");
      assert.equal(state.downloadPageUrl, manualPage);
      await ctrl.check();
      await assert.rejects(ctrl.download(1));
      await assert.rejects(ctrl.install(1));
      assert.equal(contacted, false);
      ctrl.dispose();
    }
  });
  it("downloads, verifies SHA-512, blocks cross-origin redirects, preserves ready on poll, and catches TOCTOU tampering", async () => {
    const goodPayload = Buffer.from("fake-nsis-installer-binary-payload-v0.2.0");
    const goodSha512 = createHash("sha512").update(goodPayload).digest("base64");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest = `version: 0.2.0\npath: Sokami-Setup-0.2.0.exe\nsha512: ${goodSha512}\nfiles:\n  - url: Sokami-Setup-0.2.0.exe\n    size: ${goodPayload.byteLength}\n`;
    let serveTampered = false;
    let redirectCrossOrigin = false;

    const server = http.createServer((req, res) => {
      if (req.url === "/latest.yml") {
        if (redirectCrossOrigin) {
          res.writeHead(302, { Location: "https://evil.example.com/latest.yml" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/yaml" });
        res.end(manifest);
        return;
      }
      if (req.url === "/latest.yml.sig") {
        res.writeHead(200);
        res.end(signLatestYmlPayload(manifest, privateKey));
        return;
      }
      if (req.url === "/Sokami-Setup-0.2.0.exe") {
        const body = serveTampered ? Buffer.from("TAMPERED-BINARY") : goodPayload;
        res.writeHead(200, { "Content-Length": String(body.byteLength) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr !== null && typeof addr === "object");
    const feedUrl = `http://127.0.0.1:${addr.port}`;

    const dlDir = freshUpdaterDir("dl");

    const launched: string[] = [];
    const seen: UpdateState[] = [];
    const ctrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "nsis",
      feedUrl,
      ed25519PublicKeyPem: publicKey,
      downloadDir: dlDir,
      allowInsecureHttpForTest: true,
      onLaunchInstaller: (p) => {
        launched.push(p);
      },
      onStateChanged: (s) => seen.push(s),
    });

    try {
      // 0. Cross-origin redirect is blocked.
      redirectCrossOrigin = true;
      await ctrl.check(true);
      const redirErr = ctrl.getState();
      assert.equal(redirErr.status, "error");
      if (redirErr.status === "error") assert.match(redirErr.message, /cross-origin/i);
      redirectCrossOrigin = false;

      // 1. Check finds v0.2.0 with revision 1.
      await ctrl.check(true);
      const avail = ctrl.getState();
      assert.equal(avail.status, "available");
      if (avail.status !== "available") return;
      assert.equal(avail.version, "0.2.0");
      assert.equal(avail.canAutoInstall, true);

      // 2. Stale revision is rejected.
      await assert.rejects(() => ctrl.download(avail.revision + 99));

      // 3. Tampered payload fails SHA-512 verification and leaves no installer on disk.
      serveTampered = true;
      await ctrl.download(avail.revision);
      const badState = ctrl.getState();
      assert.equal(badState.status, "error");
      if (badState.status === "error") assert.equal(badState.stage, "verify");
      assert.equal(existsSync(join(dlDir, "Sokami-Setup-0.2.0.exe")), false);

      // 4. Clean payload verifies and marks ready; background poll for same version preserves `ready` & revision!
      serveTampered = false;
      await ctrl.download(avail.revision);
      const ready = ctrl.getState();
      assert.equal(ready.status, "ready");
      await ctrl.check(false);
      const stillReady = ctrl.getState();
      assert.equal(stillReady.status, "ready");
      if (stillReady.status === "ready") assert.equal(stillReady.revision, avail.revision);

      // 5. `install(rev)` succeeds when intact.
      await ctrl.install(avail.revision);
      assert.equal(launched.length, 1);
      const stagedPath = launched[0] ?? "";
      assert.equal(existsSync(stagedPath), true);

      // 6. Post-download TOCTOU tampering is rejected at `install(rev)` and discards the file.
      writeFileSync(stagedPath, "REPLACED-AFTER-DOWNLOAD");
      await assert.rejects(() => ctrl.install(avail.revision), /SHA-512/i);
      assert.equal(existsSync(stagedPath), false);
      assert.equal(ctrl.getState().status, "error");

      // 7. Portable build reports `canAutoInstall: false` and refuses `install`.
      const portableCtrl = createUpdateController({
        currentVersion: "0.1.0",
        installMode: "portable",
        feedUrl,
        downloadDir: dlDir,
        allowInsecureHttpForTest: true,
        onLaunchInstaller: () => {},
        onStateChanged: () => {},
      });
      await portableCtrl.check(true);
      const pState = portableCtrl.getState();
      assert.equal(pState.status, "available");
      if (pState.status === "available") assert.equal(pState.canAutoInstall, false);
      await assert.rejects(() => portableCtrl.install(1));
      portableCtrl.dispose();
    } finally {
      ctrl.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("revokes a previously staged installer when a later manifest signature fails", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const payload = "test executable";
    const manifest = `version: 2.0.0\npath: Sokami-Setup-2.0.0.exe\nsha512: ${createHash("sha512").update(payload).digest("base64")}\n`;
    let invalid = false;
    const ctrl = createUpdateController({
      installMode: "nsis",
      currentVersion: "1.0.0",
      feedUrl: "https://updates.example.com/windows",
      releasePageUrl: "https://updates.example.com/releases",
      ed25519PublicKeyPem: publicKey,
      downloadDir: freshUpdaterDir("revoked"),
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith(".sig")) return new Response(invalid ? "invalid" : signLatestYmlPayload(manifest, privateKey));
        return new Response(url.endsWith(".yml") ? manifest : payload);
      },
      onStateChanged: () => {},
      onLaunchInstaller: () => assert.fail("invalid signature must revoke the candidate"),
    });
    try {
      await ctrl.check();
      await ctrl.download(1);
      assert.equal(ctrl.getState().status, "ready");
      invalid = true;
      await ctrl.check(false);
      const state = ctrl.getState();
      assert.equal(state.status, "error");
      assert.equal(state.stage, "verify");
      assert.equal(state.downloadPageUrl, "https://updates.example.com/releases");
      await assert.rejects(ctrl.download(1), /expired/);
      await assert.rejects(ctrl.install(1), /no verified/);
    } finally {
      ctrl.dispose();
    }
  });
  it("allows GitHub Releases HTTPS redirects, blocks HTTPS->HTTP downgrades & credentials, isolates downloadPageUrl, and guards check/download races", async () => {
    const visited: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      visited.push(url);
      if (url === "https://github.com/org/sokami/releases/latest/download/latest.yml") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/bucket/latest.yml?token=ok" },
        });
      }
      if (url.startsWith("https://objects.githubusercontent.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://release-assets.githubusercontent.com/bucket/latest.yml" },
        });
      }
      if (url.startsWith("https://release-assets.githubusercontent.com/")) {
        return new Response("ok-yaml", { status: 200 });
      }
      if (url === "https://github.com/downgrade") {
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/evil.exe" } });
      }
      if (url === "https://github.com/creds") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://user:pass@objects.githubusercontent.com/x.exe" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const okRes = await fetchUpdateSafe(
      mockFetch,
      "https://github.com/org/sokami/releases/latest/download/latest.yml",
      "https://github.com",
      true,
      { signal: AbortSignal.timeout(5000) },
    );
    assert.equal(await okRes.text(), "ok-yaml");
    assert.equal(visited.length, 3);

    await assert.rejects(
      () =>
        fetchUpdateSafe(mockFetch, "https://github.com/downgrade", "https://github.com", true, {
          signal: AbortSignal.timeout(5000),
        }),
      /downgrade/i,
    );
    await assert.rejects(
      () =>
        fetchUpdateSafe(mockFetch, "https://github.com/creds", "https://github.com", true, {
          signal: AbortSignal.timeout(5000),
        }),
      /credentials/i,
    );

    // Custom non-GitHub feed must NOT allow cross-origin redirects to github.com or *.githubusercontent.com,
    // both in `fetchUpdateSafe` directly AND through `createUpdateController`.
    const customFeedFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://objects.githubusercontent.com/attacker/latest.yml" },
      });
    await assert.rejects(
      () =>
        fetchUpdateSafe(
          customFeedFetch,
          "https://updates.example.com/feed/latest.yml",
          "https://updates.example.com",
          false,
          {
            signal: AbortSignal.timeout(5000),
          },
        ),
      /cross-origin redirect/i,
    );
    const customCtrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "zip",
      feedUrl: "https://updates.example.com/feed",
      releasePageUrl: "https://updates.example.com/releases",
      downloadDir: freshUpdaterDir("custom-feed-ctrl"),
      fetchFn: customFeedFetch,
      onLaunchInstaller: () => {},
      onStateChanged: () => {},
    });
    try {
      await customCtrl.check(true);
      const customState = customCtrl.getState();
      assert.equal(customState.status, "error");
      assert.match(customState.message ?? "", /cross-origin redirect/i);
    } finally {
      customCtrl.dispose();
    }

    // P1-20: Untrusted `releaseNotesUrl` in latest.yml must NEVER hijack `downloadPageUrl` or `notesUrl`.
    const dlDir = freshUpdaterDir("race");
    const payload = Buffer.from("installer-bytes");
    const sha = createHash("sha512").update(payload).digest("base64");
    const fixedReleasePage = "https://github.com/org/sokami/releases";

    let resolveSlowCheck: (() => void) | undefined;
    let checkCalls = 0;
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest = `version: 0.2.0\npath: Sokami-0.2.0.exe\nsha512: ${sha}\nreleaseNotesUrl: https://phishing.example.com/dl\n`;
    const raceFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/latest.yml")) {
        checkCalls += 1;
        if (checkCalls === 2) {
          await new Promise<void>((resolve, reject) => {
            resolveSlowCheck = resolve;
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return new Response(manifest, { status: 200 });
      }
      if (url.endsWith("/latest.yml.sig"))
        return new Response(signLatestYmlPayload(manifest, privateKey), { status: 200 });
      // Download streams slowly until cancelled.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          init?.signal?.addEventListener("abort", () => controller.error(new Error("cancelled")), { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Length": "1000" } });
    };

    const ctrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "nsis",
      feedUrl: "https://github.com/org/sokami/releases/latest/download",
      releasePageUrl: fixedReleasePage,
      ed25519PublicKeyPem: publicKey,
      downloadDir: dlDir,
      fetchFn: raceFetch,
      onLaunchInstaller: () => {},
      onStateChanged: () => {},
    });
    try {
      await ctrl.check(true);
      const avail = ctrl.getState();
      assert.equal(avail.status, "available");
      if (avail.status === "available") {
        assert.equal(avail.downloadPageUrl, fixedReleasePage);
        assert.equal(avail.notesUrl, fixedReleasePage);
      }
      // P1-18: Start slow check, then start download; check must be aborted and must NOT clear `isDownloading()`.
      const slowCheck = ctrl.check(false);
      const dlPromise = ctrl.download(1);
      assert.equal(ctrl.isDownloading(), true);
      resolveSlowCheck?.();
      await slowCheck;
      assert.equal(ctrl.isDownloading(), true);
      assert.equal(ctrl.getState().status, "downloading");
      await ctrl.cancelDownload();
      await dlPromise;
      assert.equal(ctrl.isDownloading(), false);
      assert.equal(ctrl.getState().status, "available");
    } finally {
      ctrl.dispose();
    }
  });

  it("verifies detached Ed25519 latest.yml.sig, rejects tampered manifests, and enforces redirect prefix/private-IP guards", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const otherKeys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const payload = Buffer.from("signed-installer-v0.3.0");
    const sha = createHash("sha512").update(payload).digest("base64");
    const yaml = `version: 0.3.0\npath: Sokami-Setup-0.3.0.exe\nsha512: ${sha}\n`;
    const validSig = signLatestYmlPayload(yaml, privateKey);

    assert.equal(verifyLatestYmlSignature(yaml, validSig, publicKey), true);
    assert.equal(verifyLatestYmlSignature(`${yaml}\n`, validSig, publicKey), false);
    assert.equal(verifyLatestYmlSignature(yaml, validSig, otherKeys.publicKey), false);
    assert.equal(verifyLatestYmlSignature(yaml, "not-a-valid-signature", publicKey), false);

    // Fail-closed when pinned key is set and signature is tampered or missing.
    let serveTampered = false;
    const signedFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/latest.yml")) {
        return new Response(serveTampered ? yaml.replace("0.3.0", "0.3.1") : yaml, { status: 200 });
      }
      if (url.endsWith("/latest.yml.sig")) {
        return new Response(validSig, { status: 200 });
      }
      return new Response(payload, { status: 200 });
    };

    const dir = freshUpdaterDir("ed25519");
    const ctrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "nsis",
      feedUrl: "https://updates.example.com/releases",
      ed25519PublicKeyPem: publicKey,
      requireAuthenticode: true,
      verifyAuthenticodeFn: async () => ({ trusted: false, statusCode: 0x800b0100, statusHex: "0x800b0100" }),
      downloadDir: dir,
      fetchFn: signedFetch,
      onLaunchInstaller: () => {},
      onStateChanged: () => {},
    });
    try {
      await ctrl.check(true);
      assert.equal(ctrl.getState().status, "available");

      // Download rejects unsigned installer when requireAuthenticode is enabled.
      await ctrl.download(1);
      const errState = ctrl.getState();
      assert.equal(errState.status, "error");
      if (errState.status === "error") {
        assert.equal(errState.stage, "verify");
        assert.match(errState.message, /Authenticode/i);
      }

      // Tampered latest.yml fails signature check immediately.
      serveTampered = true;
      await ctrl.check(true);
      const sigErr = ctrl.getState();
      assert.equal(sigErr.status, "error");
      if (sigErr.status === "error") {
        assert.match(sigErr.message, /Ed25519/i);
      }
    } finally {
      ctrl.dispose();
    }

    // Redirect guards: private IP & outside same-origin prefix must be blocked.
    const redirectFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/to-private")) {
        return new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/evil.exe" } });
      }
      if (url.endsWith("/escape-prefix")) {
        return new Response(null, { status: 302, headers: { Location: "https://updates.example.com/other/evil.exe" } });
      }
      return new Response("ok", { status: 200 });
    };
    await assert.rejects(
      () =>
        fetchUpdateSafe(
          redirectFetch,
          "https://updates.example.com/releases/to-private",
          "https://updates.example.com",
          false,
          {
            signal: AbortSignal.timeout(5000),
            allowedRedirectHosts: new Set(["127.0.0.1"]),
          },
        ),
      /private or loopback/i,
    );
    await assert.rejects(
      () =>
        fetchUpdateSafe(
          redirectFetch,
          "https://updates.example.com/releases/escape-prefix",
          "https://updates.example.com",
          false,
          {
            signal: AbortSignal.timeout(5000),
            allowedOriginPathPrefix: "/releases/",
          },
        ),
      /path prefix/i,
    );
  });

  it("verifies Windows Authenticode via WinVerifyTrust (signed node.exe vs unsigned temp file and publisher thumbprint)", async () => {
    if (process.platform !== "win32") return;
    const signedNode = process.versions.electron ? process.env.SOKAMI_TEST_NODE_EXE : process.execPath;
    assert.ok(signedNode, "Run Electron tests through scripts/test-electron.ts to supply the signed Node fixture");
    const signedRes = await verifyWindowsAuthenticode(signedNode);
    assert.equal(signedRes.trusted, true);
    assert.equal(signedRes.statusCode, 0);
    assert.ok(signedRes.signerSha256 !== undefined && /^[0-9a-f]{64}$/u.test(signedRes.signerSha256));

    // Pinned publisher thumbprint matches the verified signer and rejects mismatches.
    const pinnedMatch = await verifyWindowsAuthenticode(signedNode, {
      allowedPublisherThumbprints: [signedRes.signerSha256.toUpperCase()],
    });
    assert.equal(pinnedMatch.trusted, true);
    const pinnedMismatch = await verifyWindowsAuthenticode(signedNode, {
      allowedPublisherThumbprints: ["0".repeat(64)],
    });
    assert.equal(pinnedMismatch.trusted, false);
    assert.match(pinnedMismatch.reason ?? "", /thumbprint mismatch/i);

    const dir = freshUpdaterDir("authenticode");
    const unsignedPath = join(dir, "unsigned.exe");
    writeFileSync(unsignedPath, Buffer.from("MZ-unsigned-test-binary"));
    const unsignedRes = await verifyWindowsAuthenticode(unsignedPath);
    assert.equal(unsignedRes.trusted, false);
    assert.notEqual(unsignedRes.statusCode, 0);
  });

  it("blocks IPv6-mapped IPv4/fe90::1 redirects, enforces allowedOriginPathPrefix in controller, and unescapes \\n PEM keys", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const escapedPublicPem = publicKey.replaceAll("\n", "\\n");
    const payload = Buffer.from("signed-v0.4.0");
    const sha = createHash("sha512").update(payload).digest("base64");
    const yaml = `version: 0.4.0\npath: Sokami-Setup-0.4.0.exe\nsha512: ${sha}\n`;
    const validSig = signLatestYmlPayload(yaml, privateKey.replaceAll("\n", "\\n"));
    assert.equal(verifyLatestYmlSignature(yaml, validSig, escapedPublicPem), true);

    // IPv6-mapped IPv4 (`[::ffff:127.0.0.1]` -> `[::ffff:7f00:1]`), IMDS (`[::ffff:169.254.169.254]`), and `fe90::1` must be blocked.
    const ipv6RedirectFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/mapped-loopback")) {
        return new Response(null, { status: 302, headers: { Location: "https://[::ffff:127.0.0.1]/evil.exe" } });
      }
      if (url.endsWith("/mapped-imds")) {
        return new Response(null, { status: 302, headers: { Location: "https://[::ffff:169.254.169.254]/latest" } });
      }
      if (url.endsWith("/fe90-linklocal")) {
        return new Response(null, { status: 302, headers: { Location: "https://[fe90::1]/evil.exe" } });
      }
      return new Response("ok", { status: 200 });
    };
    for (const [suffix, host] of [
      ["/mapped-loopback", "[::ffff:7f00:1]"],
      ["/mapped-imds", "[::ffff:a9fe:a9fe]"],
      ["/fe90-linklocal", "[fe90::1]"],
    ] as const) {
      await assert.rejects(
        () =>
          fetchUpdateSafe(
            ipv6RedirectFetch,
            `https://updates.example.com/releases${suffix}`,
            "https://updates.example.com",
            false,
            {
              signal: AbortSignal.timeout(5000),
              allowedRedirectHosts: new Set([host]),
            },
          ),
        /private or loopback/i,
      );
    }

    // Controller enforces `allowedOriginPathPrefix` on same-origin redirects and supports escaped `\n` Ed25519 PEM.
    let escapePrefix = true;
    const ctrlFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://updates.example.com/releases/latest.yml") {
        if (escapePrefix) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://updates.example.com/other/latest.yml" },
          });
        }
        return new Response(yaml, { status: 200 });
      }
      if (url === "https://updates.example.com/releases/latest.yml.sig") {
        return new Response(validSig, { status: 200 });
      }
      return new Response(payload, { status: 200 });
    };

    const dir = freshUpdaterDir("prefix-and-pem");
    const ctrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "nsis",
      feedUrl: "https://updates.example.com/releases",
      ed25519PublicKeyPem: escapedPublicPem,
      downloadDir: dir,
      fetchFn: ctrlFetch,
      onLaunchInstaller: () => {},
      onStateChanged: () => {},
    });
    try {
      await ctrl.check(true);
      const blocked = ctrl.getState();
      assert.equal(blocked.status, "error");
      if (blocked.status === "error") assert.match(blocked.message, /path prefix/i);

      escapePrefix = false;
      await ctrl.check(true);
      assert.equal(ctrl.getState().status, "available");
    } finally {
      ctrl.dispose();
    }

    // GitHub Releases `/releases/latest/download` allows same-origin redirect to `/releases/download/<tag>/` but blocks other repos.
    let ghEscapeRepo = false;
    const ghFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://github.com/org/sokami/releases/latest/download/latest.yml") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: ghEscapeRepo
              ? "https://github.com/attacker/evil/releases/download/v0.4.0/latest.yml"
              : "https://github.com/org/sokami/releases/download/v0.4.0/latest.yml",
          },
        });
      }
      if (url === "https://github.com/org/sokami/releases/download/v0.4.0/latest.yml") {
        return new Response(yaml, { status: 200 });
      }
      return new Response(null, { status: 404 });
    };
    const ghCtrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "portable",
      feedUrl: "https://github.com/org/sokami/releases/latest/download",
      downloadDir: dir,
      fetchFn: ghFetch,
      onLaunchInstaller: () => {},
      onStateChanged: () => {},
    });
    try {
      await ghCtrl.check(true);
      assert.equal(ghCtrl.getState().status, "available");

      ghEscapeRepo = true;
      await ghCtrl.check(true);
      const err = ghCtrl.getState();
      assert.equal(err.status, "error");
      if (err.status === "error") assert.match(err.message, /path prefix/i);
    } finally {
      ghCtrl.dispose();
    }
  });

  it("async onLaunchInstaller returning early (e.g. cancelled dirty-document guard) keeps update ready for retry", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const payload = Buffer.from("fake-nsis-installer-bytes-for-retry");
    const sha512 = createHash("sha512").update(payload).digest("base64");
    const yaml = `version: 0.9.0\nfiles:\n  - url: Sokami-Setup-0.9.0.exe\n    sha512: ${sha512}\n    size: ${payload.length}\npath: Sokami-Setup-0.9.0.exe\nsha512: ${sha512}\nreleaseDate: '2026-12-14T00:00:00.000Z'\n`;
    const sig = signLatestYmlPayload(yaml, privateKey);
    const fetchStub: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/latest.yml")) return new Response(yaml, { status: 200 });
      if (url.endsWith("/latest.yml.sig")) return new Response(sig, { status: 200 });
      return new Response(payload, { status: 200 });
    };
    let launchAttempts = 0;
    let allowLaunch = false;
    let launchedPath: string | null = null;
    const ctrl = createUpdateController({
      currentVersion: "0.1.0",
      installMode: "nsis",
      feedUrl: "https://updates.example.com/releases",
      ed25519PublicKeyPem: publicKey,
      downloadDir: freshUpdaterDir("dirty-cancel"),
      fetchFn: fetchStub,
      onLaunchInstaller: async (installerPath) => {
        launchAttempts += 1;
        await Promise.resolve();
        if (!allowLaunch) return;
        launchedPath = installerPath;
      },
      onStateChanged: () => {},
    });
    try {
      await ctrl.check(true);
      await ctrl.download(1);
      assert.equal(ctrl.getState().status, "ready");

      // First install attempt is cancelled by unsaved-document guard -> stays ready.
      await ctrl.install(1);
      assert.equal(launchAttempts, 1);
      assert.equal(launchedPath, null);
      assert.equal(ctrl.getState().status, "ready");

      // After user saves documents, second attempt succeeds cleanly.
      allowLaunch = true;
      await ctrl.install(1);
      assert.equal(launchAttempts, 2);
      assert.ok(launchedPath !== null);
    } finally {
      ctrl.dispose();
    }
  });
});
