import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
      detectInstallMode({ packaged: false, execPath: "C:\\a\\Sokami.exe", resourcesPath: "C:\\a\\r", env: {} }),
      "unpackaged",
    );
    assert.equal(
      detectInstallMode({
        packaged: true,
        execPath: "C:\\temp\\Sokami.exe",
        resourcesPath: "C:\\temp\\r",
        env: { PORTABLE_EXECUTABLE_FILE: "D:\\Sokami Portable.exe" },
      }),
      "portable",
    );
    assert.equal(
      detectInstallMode({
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

  it("downloads, verifies SHA-512, blocks cross-origin redirects, preserves ready on poll, and catches TOCTOU tampering", async () => {
    const goodPayload = Buffer.from("fake-nsis-installer-binary-payload-v0.2.0");
    const goodSha512 = createHash("sha512").update(goodPayload).digest("base64");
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
        res.end(
          `version: 0.2.0\npath: Sokami-Setup-0.2.0.exe\nsha512: ${goodSha512}\nfiles:\n  - url: Sokami-Setup-0.2.0.exe\n    size: ${goodPayload.byteLength}\n`,
        );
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

    // P1-20: Untrusted `releaseNotesUrl` in latest.yml must NEVER hijack `downloadPageUrl` or `notesUrl`.
    const dlDir = freshUpdaterDir("race");
    const payload = Buffer.from("installer-bytes");
    const sha = createHash("sha512").update(payload).digest("base64");
    const fixedReleasePage = "https://github.com/org/sokami/releases";

    let resolveSlowCheck: (() => void) | undefined;
    let checkCalls = 0;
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
        return new Response(
          `version: 0.2.0\npath: Sokami-0.2.0.exe\nsha512: ${sha}\nreleaseNotesUrl: https://phishing.example.com/dl\n`,
          { status: 200 },
        );
      }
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
});
