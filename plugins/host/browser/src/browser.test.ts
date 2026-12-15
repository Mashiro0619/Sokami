import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId, SokamiError } from "@sokami/contracts";
import type { DynamicToolProvider, ToolDefinition, ToolExecutionContext } from "@sokami/host-tools";
import * as browserPlugin from "./index.ts";
import { BrowserErrorCode, BrowserSettingsKey } from "./protocol.ts";

// Minimal 1x1 transparent PNG.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const TEST_WORK_DIR = process.platform === "win32" ? "D:\\work" : "/tmp/sokami-work";
const TEST_DATA_DIR = process.platform === "win32" ? "D:\\data" : "/tmp/sokami-data";
const TEST_OUTSIDE_FILE = process.platform === "win32" ? "C:\\Users\\victim\\.ssh\\id_rsa" : "/etc/passwd";

function makeExecCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: newId("ses"),
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_1",
    cwd: TEST_WORK_DIR,
    workspaceRoot: TEST_WORK_DIR,
    sokamiDataRoot: TEST_DATA_DIR,
    modelSupportsImages: true,
    signal: new AbortController().signal,
    onDelta: () => {},
    ...overrides,
  };
}

function setupHarness(options: {
  readonly handler: (action: string, params: Record<string, unknown>) => Promise<unknown>;
  readonly withResources?: boolean;
  readonly variantSize?: { readonly width: number; readonly height: number; readonly resized?: boolean };
}) {
  const ctx = new Context();
  const settings = new Map<string, unknown>();
  const rpcMethods = new Map<string, (params: unknown) => Promise<unknown>>();
  const notifications: { method: string; payload: unknown }[] = [];
  const providers: DynamicToolProvider[] = [];
  const browserListeners = new Set<(event: string, payload: unknown) => void>();
  const stagedBuffers: { filename: string | null | undefined; bytes: number }[] = [];

  class FakePlatform extends Service {
    constructor(c: Context) {
      super(c, "platform");
    }
    browserCall<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
      return options.handler(action, params) as Promise<T>;
    }
    onBrowserEvent(listener: (event: string, payload: unknown) => void): () => void {
      browserListeners.add(listener);
      return () => void browserListeners.delete(listener);
    }
  }
  class FakeRpc extends Service {
    constructor(c: Context) {
      super(c, "rpc");
    }
    method(
      name: string,
      def: {
        params: { parse: (v: unknown) => unknown };
        handler: (p: unknown, call: { connection: string; origin: "local"; signal: AbortSignal }) => Promise<unknown>;
      },
    ) {
      rpcMethods.set(name, (raw) =>
        def.handler(def.params.parse(raw), {
          connection: "con_test",
          origin: "local",
          signal: new AbortController().signal,
        }),
      );
    }
    notify(method: string, payload: unknown) {
      notifications.push({ method, payload });
    }
    notifyOrigin(_origin: "local" | "remote", method: string, payload: unknown) {
      notifications.push({ method, payload });
    }
  }
  class FakeSettings extends Service {
    constructor(c: Context) {
      super(c, "settings");
    }
    declare(key: string, spec: { default: unknown }) {
      if (!settings.has(key)) settings.set(key, spec.default);
    }
    get(key: string) {
      return settings.get(key);
    }
    set(key: string, value: unknown) {
      settings.set(key, value);
    }
  }
  class FakeTools extends Service {
    constructor(c: Context) {
      super(c, "tools");
    }
    registerDynamicProvider(provider: DynamicToolProvider) {
      providers.push(provider);
      return () => {};
    }
    validatePath(rawPath: string, baseDir: string) {
      const resolved = resolve(baseDir, rawPath);
      return { ok: true as const, lexicalPath: resolved, realPath: resolved };
    }
    isWithinRoot(targetRealPath: string, rootDir: string) {
      const a = targetRealPath.toLowerCase();
      const b = rootDir.toLowerCase().replace(/[\\/]+$/u, "");
      return a === b || a.startsWith(`${b}\\`) || a.startsWith(`${b}/`);
    }
    classifyProtectedPath(lexicalPath: string) {
      const lower = lexicalPath.toLowerCase();
      if (lower.endsWith("\\.env") || lower.endsWith("/.env") || lower.includes(".ssh")) {
        return { protected: true, reason: "protected secret file" };
      }
      return { protected: false };
    }
  }
  class FakeResources extends Service {
    constructor(c: Context) {
      super(c, "resources");
    }
    async createFromBuffer(input: { data: Uint8Array; filename?: string | null; mimeType: string }) {
      const id = newId("res");
      stagedBuffers.push({ filename: input.filename, bytes: input.data.byteLength });
      return { id, mimeType: input.mimeType, sizeBytes: input.data.byteLength, width: 1, height: 1 };
    }
    async ensureImageVariant() {
      return {
        buffer: Buffer.from(TINY_PNG_BASE64, "base64"),
        mimeType: "image/png",
        width: options.variantSize?.width ?? 1,
        height: options.variantSize?.height ?? 1,
        resized: options.variantSize?.resized ?? false,
      };
    }
    async delete() {
      return true;
    }
  }

  const ready = (async () => {
    await ctx.plugin({ name: "fake-platform", apply: (c) => void new FakePlatform(c) });
    await ctx.plugin({ name: "fake-rpc", apply: (c) => void new FakeRpc(c) });
    await ctx.plugin({ name: "fake-settings", apply: (c) => void new FakeSettings(c) });
    await ctx.plugin({ name: "fake-tools", apply: (c) => void new FakeTools(c) });
    if (options.withResources !== false) {
      await ctx.plugin({ name: "fake-resources", apply: (c) => void new FakeResources(c) });
    }
    await ctx.plugin(browserPlugin, {});
  })();

  const resolveTools = (): readonly ToolDefinition[] =>
    providers.flatMap((p) => p({ sessionId: newId("ses"), projectId: null, cwd: "D:\\work" }));

  return {
    ctx,
    ready,
    dispose: () => ctx.fiber.dispose(),
    settings,
    rpcMethods,
    notifications,
    stagedBuffers,
    emitBrowserEvent: (event: string, payload: unknown) => {
      for (const listener of browserListeners) listener(event, payload);
    },
    resolveTools,
  };
}

describe("@sokami/host-browser", () => {
  it("registers 7 dynamic tools gated by browser.enabled and marks browser_eval as forceAsk", async () => {
    const h = setupHarness({ handler: async () => ({ revision: 1, tabs: [], activeTabId: null }) });
    await h.ready;
    try {
      const tools = h.resolveTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        [
          "browser_tabs",
          "browser_navigate",
          "browser_snapshot",
          "browser_act",
          "browser_eval",
          "browser_diagnostics",
          "browser_screenshot",
        ],
      );
      const evalTool = tools.find((t) => t.name === "browser_eval");
      assert.equal(evalTool?.category, "execute");
      const evalTarget = evalTool?.describeTarget?.({ expression: "document.title", args: [1] }, "D:\\work");
      assert.equal(evalTarget?.forceAsk, true);
      assert.ok(evalTarget?.command?.includes("document.title"));
      const navTool = tools.find((t) => t.name === "browser_navigate");
      assert.equal(navTool?.describeTarget?.({ url: "localhost:3000" }, "D:\\work").url, "http://localhost:3000");
      assert.equal(navTool?.describeTarget?.({ url: "about:blank" }, "D:\\work").kind, "meta");

      h.settings.set(BrowserSettingsKey.enabled, false);
      assert.equal(h.resolveTools().length, 0);
      h.settings.set(BrowserSettingsKey.enabled, true);
      assert.equal(h.resolveTools().length, 7);
    } finally {
      await h.dispose();
    }
  });

  it("maps platform browser errors cleanly (including headless browser.unavailable)", async () => {
    const h = setupHarness({
      handler: async (action) => {
        if (action === "listTabs") {
          throw new SokamiError("platform.browser_unavailable", "No GUI shell");
        }
        throw new SokamiError("platform.browser_blocked", "Blocked file:");
      },
    });
    await h.ready;
    try {
      const list = h.rpcMethods.get("browser/listTabs");
      assert.ok(list);
      await assert.rejects(
        () => list({}),
        (err: unknown) => err instanceof SokamiError && err.code === BrowserErrorCode.unavailable,
      );
      const navTool = h.resolveTools().find((t) => t.name === "browser_navigate");
      assert.ok(navTool);
      const res = await navTool.execute({ url: "file:///C:/Windows/win.ini" }, makeExecCtx());
      assert.equal(res.isError, true);
      assert.match(res.content[0]?.type === "text" ? res.content[0].text : "", /Blocked file:/);
    } finally {
      await h.dispose();
    }
  });

  it("stages browser_screenshot PNG into resources and returns image part for vision models only", async () => {
    const h = setupHarness({
      handler: async () => ({
        tabId: "brw_01",
        url: "http://localhost:5173/",
        title: "Dev App",
        dataBase64: TINY_PNG_BASE64,
        mimeType: "image/png",
        width: 1,
        height: 1,
        cached: false,
      }),
    });
    await h.ready;
    try {
      const shotTool = h.resolveTools().find((t) => t.name === "browser_screenshot");
      assert.ok(shotTool);
      const visionRes = await shotTool.execute({}, makeExecCtx({ modelSupportsImages: true }));
      assert.equal(visionRes.isError, false);
      assert.equal(visionRes.content.length, 2);
      assert.equal(visionRes.content[1]?.type, "image");
      assert.equal(visionRes.resourceIds?.length, 1);

      const textOnlyRes = await shotTool.execute({}, makeExecCtx({ modelSupportsImages: false }));
      assert.equal(textOnlyRes.isError, false);
      assert.equal(textOnlyRes.content.length, 1);
      assert.equal(textOnlyRes.resourceIds?.length, 1);
      assert.equal(h.stagedBuffers.length, 2);
    } finally {
      await h.dispose();
    }
  });

  it("forwards platform tabsChanged and reveal notifications to ctx.rpc", async () => {
    const h = setupHarness({ handler: async () => ({ revision: 1, tabs: [], activeTabId: null }) });
    await h.ready;
    try {
      h.emitBrowserEvent("tabsChanged", { revision: 2, tabs: [], activeTabId: null });
      h.emitBrowserEvent("tabsChanged", { revision: 1, tabs: [], activeTabId: null });
      h.emitBrowserEvent("reveal", { tabId: "brw_01" });
      assert.equal(h.notifications.length, 2);
      assert.equal(h.notifications[0]?.method, "browser/tabsChanged");
      assert.equal(h.notifications[1]?.method, "browser/reveal");
    } finally {
      await h.dispose();
    }
  });

  it("browser_act aligns describeTarget with sessionTabHints, fails closed on unknown tab, and forwards expectedOrigin", async () => {
    const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
    const h = setupHarness({
      handler: async (action, params) => {
        calls.push({ action, params });
        if (action === "createTab") {
          return {
            tab: {
              id: "brw_bank",
              url: "https://bank.example/account",
              title: "Bank",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              ephemeral: false,
              lastError: null,
              errorCount: 0,
              warningCount: 0,
              createdAt: 1,
            },
            activeTabId: "brw_bank",
          };
        }
        return { ok: true, kind: "click" };
      },
    });
    await h.ready;
    try {
      const tools = h.resolveTools();
      const tabsTool = tools.find((t) => t.name === "browser_tabs");
      const actTool = tools.find((t) => t.name === "browser_act");
      assert.ok(tabsTool && actTool);

      const unknownTarget = actTool.describeTarget?.({ kind: "click", ref: "@e1" }, "D:\\work", "ses_a" as never);
      assert.equal(unknownTarget?.forceAsk, true, "unknown tab mutation must fail closed with forceAsk");

      await tabsTool.execute(
        { action: "create", url: "https://bank.example/account" },
        makeExecCtx({ sessionId: "ses_a" as never }),
      );
      // Another session makes localhost active, while ses_a stays bound to persistent bank tab.
      h.emitBrowserEvent("tabsChanged", {
        revision: 1,
        activeTabId: "brw_local",
        tabs: [
          {
            id: "brw_bank",
            url: "https://bank.example/account",
            title: "Bank",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            ephemeral: false,
            lastError: null,
            errorCount: 0,
            warningCount: 0,
            createdAt: 1,
          },
          {
            id: "brw_local",
            url: "http://localhost:5173/",
            title: "Dev",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            ephemeral: false,
            lastError: null,
            errorCount: 0,
            warningCount: 0,
            createdAt: 2,
          },
        ],
      });

      const sesATarget = actTool.describeTarget?.({ kind: "click", ref: "@e1" }, "D:\\work", "ses_a" as never);
      assert.equal(
        sesATarget?.forceAsk,
        true,
        "ses_a bound to persistent non-local tab must require confirmation even when localhost is globally active",
      );
      await actTool.execute({ kind: "click", ref: "@e1" }, makeExecCtx({ sessionId: "ses_a" as never }));
      const actCall = calls.find((c) => c.action === "act");
      assert.equal(actCall?.params.tabId, "brw_bank");
      assert.equal(actCall?.params.expectedOrigin, "https://bank.example");
      assert.equal(actCall?.params.approvedPersistent, true);
    } finally {
      await h.dispose();
    }
  });

  it("enforces forceAsk on browser_act upload, formats delta snapshots, SoM annotations, and redacted request details", async () => {
    const h = setupHarness({
      handler: async (action, params) => {
        if (action === "snapshot") {
          return {
            tabId: "brw_01",
            url: "http://localhost:5173/",
            title: "App",
            viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
            selectorFound: true,
            modalScoped: true,
            revision: 2,
            delta: { kind: "unchanged", revision: 2, baseRevision: 1 },
            elements: [],
            text: "",
            textTruncated: false,
          };
        }
        if (action === "screenshot") {
          return {
            tabId: "brw_01",
            url: "http://localhost:5173/",
            title: "App",
            dataBase64: TINY_PNG_BASE64,
            mimeType: "image/png",
            width: 1,
            height: 1,
            cached: false,
            annotations: [
              { ref: "@e1", number: 1, role: "button", name: "Submit", box: { x: 10, y: 20, width: 80, height: 30 } },
            ],
          };
        }
        if (action === "diagnostics" && params.requestId === 7) {
          return {
            tabId: "brw_01",
            url: "http://localhost:5173/",
            consoleLogs: [],
            networkErrors: [],
            pageErrors: [],
            summary: { consoleErrors: 0, consoleWarnings: 0, networkErrors: 0, pageErrors: 0 },
            requestDetail: {
              reqId: 7,
              method: "POST",
              url: "http://localhost:5173/api/login",
              resourceType: "Fetch",
              statusCode: 200,
              statusText: "OK",
              mimeType: "application/json",
              error: null,
              requestHeaders: { authorization: "<redacted>", "content-type": "application/json" },
              responseHeaders: { "set-cookie": "<redacted>" },
              responseBody: '{"ok":true}',
            },
          };
        }
        if (action === "diagnostics" && params.requestId === 8) {
          // Simulate minimal requestDetail payload without `summary` (must NEVER throw TypeError).
          return {
            tabId: "brw_01",
            requestDetail: {
              reqId: 8,
              method: "GET",
              url: "http://localhost:5173/api/health",
              resourceType: "Fetch",
              statusCode: 204,
              statusText: "No Content",
              mimeType: "text/plain",
              error: null,
              requestHeaders: {},
              responseHeaders: {},
            },
          };
        }
        return { ok: true, kind: params.kind };
      },
    });
    await h.ready;
    try {
      const tools = h.resolveTools();
      const actTool = tools.find((t) => t.name === "browser_act");
      const snapTool = tools.find((t) => t.name === "browser_snapshot");
      const shotTool = tools.find((t) => t.name === "browser_screenshot");
      const diagTool = tools.find((t) => t.name === "browser_diagnostics");
      assert.ok(actTool && snapTool && shotTool && diagTool);

      // Even on localhost, `upload` must ALWAYS enforce forceAsk.
      h.emitBrowserEvent("tabsChanged", {
        revision: 1,
        activeTabId: "brw_01",
        tabs: [
          {
            id: "brw_01",
            url: "http://localhost:5173/",
            title: "Dev",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            ephemeral: false,
            lastError: null,
            errorCount: 0,
            warningCount: 0,
            createdAt: 1,
          },
        ],
      });
      const okUploadFile = join(TEST_WORK_DIR, "a.txt");
      const envUploadFile = join(TEST_WORK_DIR, ".env");
      const uploadTarget = actTool.describeTarget?.(
        { kind: "upload", ref: "@e2", files: [okUploadFile] },
        TEST_WORK_DIR,
      );
      assert.equal(uploadTarget?.forceAsk, true);
      assert.deepEqual(uploadTarget?.paths, [okUploadFile]);
      assert.ok((uploadTarget?.summary ?? "").includes(okUploadFile));
      assert.ok((uploadTarget?.forceAskReason ?? "").includes(okUploadFile));

      // Upload MUST block paths outside workspace and protected paths like .env
      const outsideUpload = await actTool.execute(
        { kind: "upload", ref: "@e2", files: [TEST_OUTSIDE_FILE] },
        makeExecCtx(),
      );
      assert.equal(outsideUpload.isError, true);
      const envUpload = await actTool.execute({ kind: "upload", ref: "@e2", files: [envUploadFile] }, makeExecCtx());
      assert.equal(envUpload.isError, true);
      const okUpload = await actTool.execute({ kind: "upload", ref: "@e2", files: [okUploadFile] }, makeExecCtx());
      assert.equal(okUpload.isError, false);

      const snapRes = await snapTool.execute({}, makeExecCtx());
      const snapText = snapRes.content[0]?.type === "text" ? snapRes.content[0].text : "";
      assert.match(snapText, /Active aria-modal dialog/);
      assert.match(snapText, /No changes since snapshot rev 1/);

      const shotRes = await shotTool.execute({ annotate: true, fullPage: true }, makeExecCtx());
      const shotText = shotRes.content[0]?.type === "text" ? shotRes.content[0].text : "";
      assert.match(shotText, /#1 @e1 \[button\] "Submit"/);

      const diagRes = await diagTool.execute({ requestId: 7 }, makeExecCtx());
      const diagText = diagRes.content[0]?.type === "text" ? diagRes.content[0].text : "";
      assert.match(diagText, /authorization: <redacted>/);
      assert.match(diagText, /set-cookie: <redacted>/);
      assert.match(diagText, /\{"ok":true\}/);

      const minimalDiagRes = await diagTool.execute({ requestId: 8 }, makeExecCtx());
      assert.equal(minimalDiagRes.isError, false);
      assert.equal(minimalDiagRes.details?.requestId, 8);
      assert.equal(minimalDiagRes.details?.statusCode, 204);
    } finally {
      await h.dispose();
    }
  });

  it("F-P1-42: reverse-maps bare browser_act (x, y) coordinates from scaled HiDPI viewport screenshot back to CSS viewport pixels", async () => {
    const actPayloads: Array<Record<string, unknown>> = [];
    const h = setupHarness({
      variantSize: { width: 1600, height: 900, resized: true },
      handler: async (action, params) => {
        if (action === "screenshot") {
          return {
            tabId: "brw_hidpi",
            url: "http://localhost:5173/canvas",
            title: "Canvas",
            dataBase64: TINY_PNG_BASE64,
            mimeType: "image/png",
            width: 2560,
            height: 1440,
            viewportCssWidth: 1280,
            viewportCssHeight: 720,
            devicePixelRatio: 2,
            cached: false,
          };
        }
        if (action === "navigate") {
          return {
            tab: {
              id: "brw_hidpi",
              url: "http://localhost:5173/other",
              title: "Other",
              loading: false,
              canGoBack: true,
              canGoForward: false,
              ephemeral: false,
              lastError: null,
              errorCount: 0,
              warningCount: 0,
              createdAt: 1,
              navigationRevision: 2,
            },
            activeTabId: "brw_hidpi",
          };
        }
        if (action === "act") {
          actPayloads.push(params);
          return { ok: true, kind: params.kind, x: params.x, y: params.y };
        }
        return { ok: true };
      },
    });
    await h.ready;
    try {
      const sessionId = newId("ses");
      const tools = h.resolveTools();
      const shotTool = tools.find((t) => t.name === "browser_screenshot");
      const actTool = tools.find((t) => t.name === "browser_act");
      const navTool = tools.find((t) => t.name === "browser_navigate");
      assert.ok(shotTool && actTool && navTool);

      // 1. Capture HiDPI viewport (1280x720 CSS @2x -> 2560x1440 physical -> 1600x900 model variant).
      const shotRes = await shotTool.execute({ tabId: "brw_hidpi" }, makeExecCtx({ sessionId }));
      assert.equal(shotRes.isError, false);
      const shotText = shotRes.content[0]?.type === "text" ? shotRes.content[0].text : "";
      assert.match(shotText, /viewport 1280x720 CSS px @2x DPR/);

      // 2. Model reads center of 1600x900 image -> (800, 450) -> reverse-mapped to CSS (640, 360)!
      const clickRes = await actTool.execute(
        { tabId: "brw_hidpi", kind: "click", x: 800, y: 450 },
        makeExecCtx({ sessionId }),
      );
      assert.equal(clickRes.isError, false);
      assert.equal(actPayloads.at(-1)?.x, 640);
      assert.equal(actPayloads.at(-1)?.y, 360);

      // 3. Full-page screenshot must NOT overwrite viewport geometry.
      await shotTool.execute({ tabId: "brw_hidpi", fullPage: true }, makeExecCtx({ sessionId }));
      await actTool.execute({ tabId: "brw_hidpi", kind: "hover", x: 400, y: 225 }, makeExecCtx({ sessionId }));
      assert.equal(actPayloads.at(-1)?.x, 320);
      assert.equal(actPayloads.at(-1)?.y, 180);

      // 4. Navigating clears stale screenshot geometry so bare coords pass through unchanged until next screenshot.
      await navTool.execute(
        { tabId: "brw_hidpi", action: "goto", url: "http://localhost:5173/other" },
        makeExecCtx({ sessionId }),
      );
      await actTool.execute({ tabId: "brw_hidpi", kind: "click", x: 500, y: 300 }, makeExecCtx({ sessionId }));
      assert.equal(actPayloads.at(-1)?.x, 500);
      assert.equal(actPayloads.at(-1)?.y, 300);
    } finally {
      await h.dispose();
    }
  });
});
