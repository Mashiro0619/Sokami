// Tests for the pure parts of the main process: data root, window state, origins, assets, permissions, IPC rules.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DataDirNotAbsoluteError, resolveDataPaths } from "./data-root.ts";
import { checkArgs, isTrustedSender } from "./ipc.ts";
import { readProfilePatch } from "./profile-patch.ts";
import { APP_ORIGIN, allowPermission, isOwnOrigin, originOf, resolveAsset, serveAsset } from "./security.ts";
import { strings, text } from "./strings.ts";
import { applyBounds, createWindowStateKeeper, menuTemplate, WINDOW_COLORS, windowOptions } from "./window.ts";
import { fitBounds, parseWindowState, readWindowState, type WindowState, writeWindowState } from "./window-state.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sokami-main-"));
}

const silentLog = { info() {}, warn() {}, error() {}, close() {} };

// Data root

test("without SOKAMI_DATA_DIR the root is <appData>/Sokami", () => {
  const paths = resolveDataPaths({}, "C:\\Users\\u\\AppData\\Roaming");
  assert.equal(paths.root, join("C:\\Users\\u\\AppData\\Roaming", "Sokami"));
});

test("SOKAMI_DATA_DIR replaces the root and every path hangs under it", () => {
  const paths = resolveDataPaths({ SOKAMI_DATA_DIR: "F:\\dev\\a" }, "C:\\appdata");
  assert.deepEqual(paths, {
    root: "F:\\dev\\a",
    data: join("F:\\dev\\a", "data"),
    credentials: join("F:\\dev\\a", "credentials"),
    logs: join("F:\\dev\\a", "logs"),
    electron: join("F:\\dev\\a", "electron"),
    profilePatch: join("F:\\dev\\a", "profile.patch.json"),
    windowState: join("F:\\dev\\a", "window-state.json"),
  });
});

test("a relative SOKAMI_DATA_DIR is rejected with its value", () => {
  assert.throws(
    () => resolveDataPaths({ SOKAMI_DATA_DIR: "dev\\a" }, "C:\\appdata"),
    (error) => error instanceof DataDirNotAbsoluteError && error.value === "dev\\a",
  );
});

// window-state.json

const STATE: WindowState = { bounds: { x: 320, y: 140, width: 1280, height: 800 }, maximized: false, theme: "dark" };

test("a valid window state is read back as written", () => {
  const path = join(scratch(), "window-state.json");
  writeWindowState(path, STATE);
  assert.deepEqual(readWindowState(path), { kind: "ok", state: STATE });
});

test("a missing window state file is missing, not invalid", () => {
  assert.deepEqual(readWindowState(join(scratch(), "window-state.json")), { kind: "missing" });
});

test("a missing field, an extra key, a size below the minimum and non-JSON are all invalid", () => {
  const { theme: _theme, ...withoutTheme } = STATE;
  assert.equal(parseWindowState(JSON.stringify(withoutTheme)).kind, "invalid");
  assert.equal(parseWindowState(JSON.stringify({ ...STATE, extra: 1 })).kind, "invalid");
  assert.equal(parseWindowState(JSON.stringify({ ...STATE, bounds: { ...STATE.bounds, width: 100 } })).kind, "invalid");
  assert.equal(parseWindowState("{not json").kind, "invalid");
});

const PRIMARY = { x: 0, y: 0, width: 1920, height: 1040 };

test("without saved bounds the window is the default size, centred on the primary display", () => {
  assert.deepEqual(fitBounds(undefined, [PRIMARY], PRIMARY), { x: 320, y: 120, width: 1280, height: 800 });
});

test("saved bounds that are on a display are kept", () => {
  assert.deepEqual(fitBounds(STATE.bounds, [PRIMARY], PRIMARY), STATE.bounds);
});

test("saved bounds that are on no display keep their size and are centred", () => {
  const off = { x: 5000, y: 3000, width: 1000, height: 700 };
  assert.deepEqual(fitBounds(off, [PRIMARY], PRIMARY), { x: 460, y: 170, width: 1000, height: 700 });
});

test("an overlap of less than 100 pixels in one direction counts as off screen", () => {
  const sliver = { x: 1900, y: 100, width: 1000, height: 700 };
  assert.deepEqual(fitBounds(sliver, [PRIMARY], PRIMARY), { x: 460, y: 170, width: 1000, height: 700 });
});

test("a size larger than the work area is shrunk to it", () => {
  const small = { x: 0, y: 0, width: 1024, height: 728 };
  assert.deepEqual(fitBounds({ x: 0, y: 0, width: 1280, height: 800 }, [small], small), small);
});

// Keeping the window state

test("rememberTheme writes at once when the theme changed and not at all when it did not", () => {
  const writes: WindowState[] = [];
  const keeper = createWindowStateKeeper({
    path: "unused",
    initial: STATE,
    log: silentLog,
    write: (_path, state) => void writes.push(state),
  });
  keeper.rememberTheme("dark");
  assert.equal(writes.length, 0);
  keeper.rememberTheme("light");
  assert.deepEqual(writes, [{ ...STATE, theme: "light" }]);
});

test("rememberTheme throws and logs when the file cannot be written", () => {
  const warnings: string[] = [];
  const keeper = createWindowStateKeeper({
    path: "unused",
    initial: STATE,
    log: { ...silentLog, warn: (_name, msg) => void warnings.push(msg) },
    write: () => {
      throw new Error("disk full");
    },
  });
  assert.throws(() => keeper.rememberTheme("light"));
  assert.deepEqual(warnings, ["window state write failed"]);
});

test("a moved window is written after the delay, a closing one at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes: WindowState[] = [];
  const listeners = new Map<string, () => void>();
  let bounds = { x: 1, y: 2, width: 900, height: 600 };
  const keeper = createWindowStateKeeper({
    path: "unused",
    initial: STATE,
    log: silentLog,
    write: (_path, state) => void writes.push(state),
  });
  keeper.track({
    getNormalBounds: () => bounds,
    isMaximized: () => false,
    on: (event, listener) => void listeners.set(event, listener),
  });
  listeners.get("move")?.();
  bounds = { x: 5, y: 6, width: 900, height: 600 };
  listeners.get("move")?.();
  t.mock.timers.tick(499);
  assert.equal(writes.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(writes, [{ ...STATE, bounds }]);
  listeners.get("close")?.();
  assert.equal(writes.length, 2);
});

/** A window that, like Electron's on a scaled display, comes out larger than asked for. */
function inflatingWindow(extra: { create: number; set: number }, minWidth = 0) {
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  let sets = 0;
  return {
    create(want: { x: number; y: number; width: number; height: number }) {
      bounds = { ...want, width: want.width + extra.create, height: want.height + extra.create };
    },
    getBounds: () => bounds,
    setBounds(next: { x?: number; y?: number; width?: number; height?: number }) {
      sets += 1;
      const width = Math.max((next.width ?? bounds.width) + extra.set, minWidth);
      bounds = {
        x: next.x ?? bounds.x,
        y: next.y ?? bounds.y,
        width,
        height: (next.height ?? bounds.height) + extra.set,
      };
    },
    sets: () => sets,
  };
}

test("a new window is corrected to exactly the wanted bounds", () => {
  const want = { x: 200, y: 150, width: 1000, height: 700 };
  const window = inflatingWindow({ create: 6, set: 2 });
  window.create(want);
  applyBounds(window, want);
  assert.deepEqual(window.getBounds(), want);
});

test("a window that already has the wanted bounds is left alone", () => {
  const want = { x: 200, y: 150, width: 1000, height: 700 };
  const window = inflatingWindow({ create: 0, set: 0 });
  window.create(want);
  applyBounds(window, want);
  assert.equal(window.sets(), 0);
});

test("the correction gives up when the window cannot reach the wanted bounds", () => {
  const want = { x: 0, y: 0, width: 720, height: 480 };
  const window = inflatingWindow({ create: 6, set: 2 }, 724);
  window.create(want);
  applyBounds(window, want);
  assert.equal(window.sets(), 4);
  assert.equal(window.getBounds().width, 724);
});

// The page's own origin

const DEV = originOf("http://localhost:5173/");

test("only sokami://app is the packaged page's own origin", () => {
  assert.equal(isOwnOrigin("sokami://app/index.html", [APP_ORIGIN]), true);
  assert.equal(isOwnOrigin("sokami://other/index.html", [APP_ORIGIN]), false);
  assert.equal(isOwnOrigin("https://app/index.html", [APP_ORIGIN]), false);
  assert.equal(isOwnOrigin("other://app/index.html", [APP_ORIGIN]), false);
  assert.equal(isOwnOrigin("not a url", [APP_ORIGIN]), false);
});

test("the dev server address is an own origin only when it is given", () => {
  assert.equal(isOwnOrigin("http://localhost:5173/src/main.tsx", [APP_ORIGIN]), false);
  assert.equal(isOwnOrigin("http://localhost:5173/src/main.tsx", [DEV]), true);
  assert.equal(isOwnOrigin("http://localhost:5174/", [DEV]), false);
  assert.equal(isOwnOrigin("sokami://app/index.html", [DEV]), false);
});

// The protocol handler

function rendererRoot(): string {
  const root = join(scratch(), "renderer");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<!doctype html>");
  writeFileSync(join(root, "assets", "a b.js"), "");
  writeFileSync(join(root, "..", "secret.txt"), "secret");
  return root;
}

test("a file inside the renderer output resolves, with its path decoded", () => {
  const root = rendererRoot();
  assert.deepEqual(resolveAsset(root, "sokami://app/index.html"), { status: 200, path: join(root, "index.html") });
  assert.deepEqual(resolveAsset(root, "sokami://app/assets/a%20b.js"), {
    status: 200,
    path: join(root, "assets", "a b.js"),
  });
});

test("a path that leaves the renderer output is 403, however it is encoded", () => {
  const root = rendererRoot();
  // The URL parser itself folds a `%2e%2e` segment back to the root, so it never leaves it.
  assert.deepEqual(resolveAsset(root, "sokami://app/%2e%2e/secret.txt"), { status: 404 });
  assert.deepEqual(resolveAsset(root, "sokami://app/..%2Fsecret.txt"), { status: 403 });
  assert.deepEqual(resolveAsset(root, "sokami://app/assets/..%5C..%5Csecret.txt"), { status: 403 });
  assert.deepEqual(resolveAsset(root, "sokami://app/%00"), { status: 403 });
  assert.deepEqual(resolveAsset(root, "sokami://app/%E0%A4%A"), { status: 403 });
  assert.deepEqual(resolveAsset(root, "sokami://other/index.html"), { status: 403 });
});

test("a missing file and a directory are 404", () => {
  const root = rendererRoot();
  assert.deepEqual(resolveAsset(root, "sokami://app/missing.js"), { status: 404 });
  assert.deepEqual(resolveAsset(root, "sokami://app/assets"), { status: 404 });
  assert.deepEqual(resolveAsset(root, "sokami://app/"), { status: 404 });
});

test("only GET and HEAD are served", async () => {
  const root = rendererRoot();
  const fetched: string[] = [];
  const fetchFile = async (path: string): Promise<Response> => {
    fetched.push(path);
    return new Response("ok");
  };
  assert.equal((await serveAsset(root, { method: "POST", url: "sokami://app/index.html" }, fetchFile)).status, 405);
  assert.equal((await serveAsset(root, { method: "GET", url: "sokami://app/nope" }, fetchFile)).status, 404);
  assert.equal((await serveAsset(root, { method: "GET", url: "sokami://app/index.html" }, fetchFile)).status, 200);
  assert.deepEqual(fetched, [join(root, "index.html")]);
});

// Permissions

test("only the sanitized clipboard write of the page's own main frame is allowed", () => {
  const own = "sokami://app/index.html";
  assert.equal(allowPermission("clipboard-sanitized-write", own, true, [APP_ORIGIN]), true);
  assert.equal(allowPermission("clipboard-sanitized-write", own, false, [APP_ORIGIN]), false);
  assert.equal(allowPermission("clipboard-sanitized-write", "https://example.com/", true, [APP_ORIGIN]), false);
  assert.equal(allowPermission("clipboard-sanitized-write", undefined, true, [APP_ORIGIN]), false);
  for (const permission of ["clipboard-read", "media", "geolocation", "notifications", "openExternal", "hid"]) {
    assert.equal(allowPermission(permission, own, true, [APP_ORIGIN]), false);
  }
});

// The sender check

test("a call is trusted only from the window's main frame on the page's own origin", () => {
  const main = { processId: 7, routingId: 1, url: "sokami://app/index.html" };
  assert.equal(isTrustedSender(main, main, [APP_ORIGIN]), true);
  assert.equal(isTrustedSender(null, main, [APP_ORIGIN]), false);
  assert.equal(isTrustedSender({ ...main, routingId: 2 }, main, [APP_ORIGIN]), false);
  assert.equal(isTrustedSender({ ...main, processId: 8 }, main, [APP_ORIGIN]), false);
  const elsewhere = { ...main, url: "https://example.com/" };
  assert.equal(isTrustedSender(elsewhere, elsewhere, [APP_ORIGIN]), false);
});

// Argument rules

function accepts(channel: Parameters<typeof checkArgs>[0], ...args: unknown[]): boolean {
  return checkArgs(channel, args).ok;
}

test("channels without arguments reject any argument", () => {
  assert.equal(accepts("sokami:host:status"), true);
  assert.equal(accepts("sokami:host:status", 1), false);
  assert.equal(accepts("sokami:paths", undefined), false);
});

test("openExternal takes an http or https address without credentials, at most 2048 characters", () => {
  assert.equal(accepts("sokami:shell:open-external", "https://example.com/a?b=1"), true);
  assert.equal(accepts("sokami:shell:open-external", "http://example.com/"), true);
  assert.equal(accepts("sokami:shell:open-external", "file:///C:/Windows/System32/calc.exe"), false);
  assert.equal(accepts("sokami:shell:open-external", "javascript:alert(1)"), false);
  assert.equal(accepts("sokami:shell:open-external", "ms-settings:"), false);
  assert.equal(accepts("sokami:shell:open-external", "https://user:pass@example.com/"), false);
  assert.equal(accepts("sokami:shell:open-external", "https://user@example.com/"), false);
  assert.equal(accepts("sokami:shell:open-external", "not a url"), false);
  assert.equal(accepts("sokami:shell:open-external", `https://example.com/${"a".repeat(2048)}`), false);
  assert.equal(accepts("sokami:shell:open-external", 5), false);
  assert.equal(accepts("sokami:shell:open-external", "https://example.com/", "extra"), false);
});

test("showItemInFolder takes an absolute path without NUL", () => {
  assert.equal(accepts("sokami:shell:show-item-in-folder", "C:\\Users\\u\\file.txt"), true);
  assert.equal(accepts("sokami:shell:show-item-in-folder", "relative\\file.txt"), false);
  assert.equal(accepts("sokami:shell:show-item-in-folder", "C:\\a\0b"), false);
  assert.equal(accepts("sokami:shell:show-item-in-folder", ""), false);
  assert.equal(accepts("sokami:shell:show-item-in-folder", `C:\\${"a".repeat(32767)}`), false);
});

test("setTitleBarOverlay takes exactly two #rrggbb colours", () => {
  const channel = "sokami:window:set-title-bar-overlay";
  assert.equal(accepts(channel, { color: "#111111", symbolColor: "#EDEDED" }), true);
  assert.equal(accepts(channel, { color: "#111", symbolColor: "#ededed" }), false);
  assert.equal(accepts(channel, { color: "red", symbolColor: "#ededed" }), false);
  assert.equal(accepts(channel, { color: "#111111" }), false);
  assert.equal(accepts(channel, { color: "#111111", symbolColor: "#ededed", height: 400 }), false);
});

test("openFolder and remember take their enumerations only", () => {
  assert.equal(accepts("sokami:shell:open-folder", "data"), true);
  assert.equal(accepts("sokami:shell:open-folder", "logs"), true);
  assert.equal(accepts("sokami:shell:open-folder", "C:\\Windows"), false);
  assert.equal(accepts("sokami:theme:remember", "dark"), true);
  assert.equal(accepts("sokami:theme:remember", "system"), false);
});

test("pickFolder takes a title of 1 to 200 characters and nothing else", () => {
  assert.equal(accepts("sokami:dialog:pick-folder", { title: "选择文件夹" }), true);
  assert.equal(accepts("sokami:dialog:pick-folder", { title: "" }), false);
  assert.equal(accepts("sokami:dialog:pick-folder", { title: "a".repeat(201) }), false);
  assert.equal(accepts("sokami:dialog:pick-folder", { title: "a", defaultPath: "C:\\" }), false);
});

test("reportStartupFailure takes a bounded reason and details and no other key", () => {
  const channel = "sokami:startup-failure";
  assert.equal(accepts(channel, { reason: "r", details: "" }), true);
  assert.equal(accepts(channel, { reason: "r".repeat(500), details: "d".repeat(65536) }), true);
  assert.equal(accepts(channel, { reason: "", details: "" }), false);
  assert.equal(accepts(channel, { reason: "r".repeat(501), details: "" }), false);
  assert.equal(accepts(channel, { reason: "r", details: "d".repeat(65537) }), false);
  assert.equal(accepts(channel, { reason: "r", details: "", extra: 1 }), false);
});

test("a rejected call reports where the rule broke, never the value", () => {
  const checked = checkArgs("sokami:shell:open-external", ["https://user:hunter2@example.com/"]);
  assert.equal(checked.ok, false);
  if (checked.ok) return;
  assert.deepEqual(checked.issues, [{ path: "0", message: "must not carry a user name or password" }]);
});

// The user patch

test("a missing patch file is an empty patch", () => {
  assert.deepEqual(readProfilePatch(join(scratch(), "profile.patch.json")), { ok: true, patch: {} });
});

test("a valid patch is returned with its two sections", () => {
  const path = join(scratch(), "profile.patch.json");
  writeFileSync(path, JSON.stringify({ host: { sessions: { disabled: true } } }));
  assert.deepEqual(readProfilePatch(path), { ok: true, patch: { host: { sessions: { disabled: true } } } });
});

test("an invalid patch becomes a profile failure with the place that is wrong", () => {
  const path = join(scratch(), "profile.patch.json");
  writeFileSync(path, JSON.stringify({ host: { sessions: { disabled: "yes" } } }));
  const read = readProfilePatch(path);
  assert.equal(read.ok, false);
  if (read.ok) return;
  assert.equal(read.failure.kind, "profile");
  assert.match(read.failure.message, /^profile\.patch\.json: /);
  assert.equal(read.failure.path, "host.sessions.disabled");
});

test("a patch that cannot be read is a profile failure too", () => {
  const path = join(scratch(), "profile.patch.json");
  mkdirSync(path);
  const read = readProfilePatch(path);
  assert.equal(read.ok, false);
  if (read.ok) return;
  assert.equal(read.failure.path, "(file)");
});

// Window options, menu, dialog text

test("the window colours equal the sidebar tokens of the theme stylesheet", () => {
  const css = readFileSync(join(import.meta.dirname, "../../../../packages/ui-desktop/src/styles/theme.css"), "utf8");
  const light = css.slice(css.indexOf(":root {"), css.indexOf(".dark {"));
  const dark = css.slice(css.indexOf(".dark {"));
  const token = (block: string, name: string): string | undefined =>
    new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6});`).exec(block)?.[1];
  assert.deepEqual(WINDOW_COLORS, {
    light: { background: token(light, "sidebar"), symbol: token(light, "sidebar-foreground") },
    dark: { background: token(dark, "sidebar"), symbol: token(dark, "sidebar-foreground") },
  });
});

test("window options carry the security baseline and the two boot arguments", () => {
  const options = windowOptions({
    bounds: STATE.bounds,
    theme: "dark",
    appVersion: "0.1.0",
    packaged: true,
    preload: "C:\\app\\out\\preload\\index.cjs",
    icon: "C:\\app\\build\\icon.ico",
  });
  assert.equal(options.show, false);
  assert.equal(options.backgroundColor, "#111111");
  assert.deepEqual(options.titleBarOverlay, { color: "#111111", symbolColor: "#ededed", height: 40 });
  assert.deepEqual(options.webPreferences, {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    devTools: false,
    preload: "C:\\app\\out\\preload\\index.cjs",
    additionalArguments: ["--sokami-app-version=0.1.0", "--sokami-theme=dark"],
  });
});

test("the packaged menu has the seven edit accelerators and no developer items", () => {
  const roles = (packaged: boolean): unknown[] =>
    menuTemplate(packaged).flatMap((menu) =>
      Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.role) : [],
    );
  assert.deepEqual(roles(true), ["undo", "redo", "redo", "cut", "copy", "paste", "selectAll"]);
  assert.deepEqual(roles(false).slice(7), ["reload", "forceReload", "toggleDevTools", "toggleDevTools"]);
});

test("dialog text fills its parameters", () => {
  assert.equal(
    text("error.dataDirNotAbsolute", { value: "a\\b" }),
    strings["error.dataDirNotAbsolute"].replace("{value}", "a\\b"),
  );
  assert.equal(text("renderer.gone"), "界面进程已停止。");
});
