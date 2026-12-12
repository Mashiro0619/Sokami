import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { transformDevCsp } from "../../electron.vite.config.ts";
import { filterConsoleLogsByLevel, sanitizeBrowserUserAgent } from "./browser-url.ts";
import { createArtifactStageStore } from "./security.ts";

describe("createArtifactStageStore (true LRU + byte cap + release)", () => {
  it("refreshes recency on serve() and evicts the least-recently-used entry under count and byte caps", () => {
    const store = createArtifactStageStore({ maxEntries: 2, maxSingleBytes: 1024, maxTotalBytes: 2048 });
    const u1 = store.stage({ html: "<html>1</html>", kind: "html" });
    const u2 = store.stage({ html: "<html>2</html>", kind: "html" });
    // Access u1 so u2 becomes the LRU victim.
    assert.equal(store.serve({ method: "GET", url: u1 }).status, 200);
    const u3 = store.stage({ html: "<html>3</html>", kind: "html" });
    assert.equal(store.serve({ method: "GET", url: u1 }).status, 200);
    assert.equal(store.serve({ method: "GET", url: u2 }).status, 404);
    assert.equal(store.serve({ method: "GET", url: u3 }).status, 200);

    // Byte cap evicts older entries even when count limit has room.
    const small = createArtifactStageStore({ maxEntries: 10, maxSingleBytes: 100, maxTotalBytes: 120 });
    const a = small.stage({ html: "a".repeat(70), kind: "html" });
    const b = small.stage({ html: "b".repeat(70), kind: "html" });
    assert.equal(small.serve({ method: "GET", url: a }).status, 404);
    assert.equal(small.serve({ method: "GET", url: b }).status, 200);
    assert.equal(small.release(b), true);
    assert.equal(small.serve({ method: "GET", url: b }).status, 404);

    assert.throws(() => small.stage({ html: "x".repeat(101), kind: "html" }), /exceeds maximum stage size/);
  });

  it("emits worker-src 'none', child-src 'none', and CSP sandbox on SVG and HTML artifacts", () => {
    const store = createArtifactStageStore();
    const svgUrl = store.stage({ html: "<svg/>", kind: "svg" });
    const htmlOfflineUrl = store.stage({ html: "<html/>", kind: "html", allowExternal: false });
    const htmlExtUrl = store.stage({ html: "<html/>", kind: "html", allowExternal: true });

    const svgCsp = store.serve({ method: "GET", url: svgUrl }).headers.get("Content-Security-Policy") ?? "";
    assert.match(svgCsp, /worker-src 'none'/);
    assert.match(svgCsp, /child-src 'none'/);
    assert.match(svgCsp, /;\s*sandbox$/);

    const offlineCsp = store.serve({ method: "GET", url: htmlOfflineUrl }).headers.get("Content-Security-Policy") ?? "";
    assert.match(offlineCsp, /worker-src 'none'/);
    assert.match(offlineCsp, /child-src 'none'/);
    assert.match(offlineCsp, /form-action 'none'/);
    assert.match(offlineCsp, /;\s*sandbox allow-scripts allow-forms$/);

    const extCsp = store.serve({ method: "GET", url: htmlExtUrl }).headers.get("Content-Security-Policy") ?? "";
    assert.match(extCsp, /worker-src 'none'/);
    assert.match(extCsp, /child-src 'none'/);
    assert.match(extCsp, /form-action 'none'/);
    assert.match(extCsp, /;\s*sandbox allow-scripts allow-forms$/);
  });
});

describe("browser UA sanitization & cumulative console diagnostics level filter", () => {
  it("strips Electron and Sokami tokens from User-Agent while preserving Chromium Chrome token", () => {
    const raw =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Sokami/0.1.0 Chrome/136.0.7103.48 Electron/45.6.1 Safari/537.36";
    assert.equal(
      sanitizeBrowserUserAgent(raw),
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.7103.48 Safari/537.36",
    );
  });

  it("filters browser console diagnostics cumulatively by severity threshold", () => {
    const logs = [
      { level: "error" as const, message: "e" },
      { level: "warning" as const, message: "w" },
      { level: "info" as const, message: "i" },
      { level: "debug" as const, message: "d" },
    ];
    assert.deepEqual(
      filterConsoleLogsByLevel(logs, "error").map((x) => x.level),
      ["error"],
    );
    assert.deepEqual(
      filterConsoleLogsByLevel(logs, "warning").map((x) => x.level),
      ["error", "warning"],
    );
    assert.deepEqual(
      filterConsoleLogsByLevel(logs, "info").map((x) => x.level),
      ["error", "warning", "info"],
    );
    assert.deepEqual(
      filterConsoleLogsByLevel(logs, "debug").map((x) => x.level),
      ["error", "warning", "info", "debug"],
    );
  });
});

describe("renderer CSP & transformDevCsp", () => {
  it("keeps strict font-src 'self' in production and emits zero duplicate font-src directives in dev", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../renderer/index.html"), "utf8");
    assert.match(html, /font-src 'self';/);
    assert.doesNotMatch(html, /font-src[^;]*data:/);

    const devHtml = transformDevCsp(html);
    const fontSrcMatches = devHtml.match(/\bfont-src\b/g) ?? [];
    assert.equal(fontSrcMatches.length, 1);
    assert.match(devHtml, /font-src 'self' sokami:\/\/app;/);
    assert.match(devHtml, /connect-src 'self' sokami:\/\/app;/);
  });
});
