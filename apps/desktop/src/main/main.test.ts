// Tests for the pure parts of the main process: data root, window state, origins, assets, permissions, IPC rules.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  BOOT_GUARD_THRESHOLD,
  beginGuardedBoot,
  clearBootGuard,
  hasEnabledExternalPlugins,
  hasSafeModeFlag,
  readBootGuard,
} from "./boot-guard.ts";
import {
  BootstrapInvalidError,
  completePendingLocalState,
  HomeDirNotAbsoluteError,
  isFullAbsolutePath,
  normalizeHomePath,
  readBootstrap,
  resolveDataPaths,
  runtimeDirForHome,
  runtimeHash,
  TestProfileError,
  writeBootstrap,
} from "./data-root.ts";
import {
  buildIdeLaunchArgs,
  extractExecutableFromRegValue,
  parseCustomCommandTemplate,
  parseRegQueryOutput,
  quoteBatchArg,
  stripElectronRunAsNode,
  UNSAFE_BATCH_ARG_RE,
} from "./external-ide.ts";
import { aggregateFontRecords, listSystemFonts } from "./fonts.ts";
import {
  HOME_CHANGE_CONFIRM_BUTTON,
  homeChangeConfirmOptions,
  inspectTargetHome,
  migrateHomeDirectory,
  switchHomeDirectory,
} from "./home-migration.ts";
import { checkArgs, isTrustedSender, registerIpc } from "./ipc.ts";
import { createNotificationController, type NotificationLike } from "./notifications.ts";
import { readProfilePatch } from "./profile-patch.ts";
import {
  APP_ORIGIN,
  allowPermission,
  isAllowedNavigation,
  isOwnOrigin,
  originOf,
  resolveAsset,
  resolvePluginAsset,
  serveAsset,
} from "./security.ts";
import { strings, text } from "./strings.ts";
import { buildToastXml, bytesToGuid, escapeToastXml, guidToBytes, normalizeToastTag } from "./win-toast.ts";
import {
  applyBounds,
  buildContextMenuTemplate,
  createWindowStateKeeper,
  menuTemplate,
  resolveRelaunchOptions,
  WINDOW_COLORS,
  windowOptions,
} from "./window.ts";
import { fitBounds, parseWindowState, readWindowState, type WindowState, writeWindowState } from "./window-state.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sokami-main-"));
}

const silentLog = { info() {}, warn() {}, error() {}, close() {} };
const ABS_FILE = process.platform === "win32" ? "C:\\Users\\u\\file.txt" : "/tmp/sokami-u/file.txt";
const ABS_HOME = process.platform === "win32" ? "D:\\Sokami" : "/tmp/sokami-home";
const ABS_PROJ = process.platform === "win32" ? "D:\\Project\\Sokami" : "/tmp/sokami-proj";
const ABS_OTHER = process.platform === "win32" ? "D:\\other" : "/tmp/sokami-other";

// Data root

test("an isolated test cannot fall through to personal data or follow a redirected test root", () => {
  const root = realpathSync.native(scratch());
  const outside = scratch();
  const localAppData = join(root, "local");
  const options = { env: { SOKAMI_TEST_ROOT: root }, homeDir: outside, localAppData, appData: outside };
  assert.throws(() => resolveDataPaths(options), TestProfileError);
  assert.throws(() => resolveDataPaths({ ...options, localAppData: outside }), TestProfileError);
  assert.throws(
    () => resolveDataPaths({ ...options, env: { ...options.env, SOKAMI_HOME: outside } }),
    TestProfileError,
  );
  assert.deepEqual(readdirSync(outside), []);
  const bootstrap = join(localAppData, "Sokami", "bootstrap.json");
  writeBootstrap(bootstrap, { home: outside });
  assert.throws(() => resolveDataPaths(options), TestProfileError);
  const home = join(root, "sample");
  writeBootstrap(bootstrap, { home });
  assert.equal(resolveDataPaths(options).paths.root, home);
  symlinkSync(outside, home, process.platform === "win32" ? "junction" : "dir");
  try {
    assert.throws(() => resolveDataPaths(options), TestProfileError);
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    unlinkSync(home);
  }
});

test("Windows resolves local storage without asking Electron for a roaming profile", () => {
  for (const local of ["F:\\LocalData", "relative"]) {
    const { paths } = resolveDataPaths({
      platform: "win32",
      env: { LOCALAPPDATA: local, SOKAMI_HOME: "F:\\Agent" },
      homeDir: "F:\\Profile",
      get appData(): string {
        throw new Error("Roaming profile unavailable");
      },
    });
    const base = local === "relative" ? "F:\\Profile\\AppData\\Local" : local;
    assert.equal(paths.bootstrap, join(base, "Sokami", "bootstrap.json"));
    assert.equal(paths.root, "F:\\Agent");
  }
  const { paths } = resolveDataPaths({
    platform: "linux",
    env: { SOKAMI_HOME: "/data/agent", LOCALAPPDATA: "/ignored" },
    homeDir: "/home/test",
    appData: "/data/config",
  });
  assert.equal(paths.bootstrap, join("/data/config", "Sokami", "bootstrap.json"));
});

test("without SOKAMI_HOME or bootstrap.json the root is <homeDir>/.sokami with separated runtime", () => {
  const localAppData = scratch();
  const { paths, pendingLocalStateFrom } = resolveDataPaths({
    env: {},
    homeDir: "C:\\Users\\u",
    appData: "C:\\Users\\u\\AppData\\Roaming",
    localAppData,
    platform: "win32",
  });
  const expectedRoot = win32.join("C:\\Users\\u", ".sokami");
  assert.equal(paths.root, expectedRoot);
  assert.equal(paths.source, "default");
  assert.equal(paths.data, win32.join(expectedRoot, "data"));
  assert.equal(paths.credentials, win32.join(expectedRoot, "credentials"));
  assert.equal(paths.logs, win32.join(expectedRoot, "logs"));
  assert.equal(paths.profilePatch, win32.join(expectedRoot, "profile.patch.json"));
  assert.equal(paths.windowState, win32.join(expectedRoot, "window-state.json"));
  assert.equal(paths.electron, runtimeDirForHome(join(localAppData, "Sokami", "runtime"), expectedRoot, "win32"));
  assert.equal(pendingLocalStateFrom, undefined);
});

test("SOKAMI_HOME overrides bootstrap.json and separates its Electron runtime by path hash", () => {
  const localAppData = scratch();
  writeBootstrap(join(localAppData, "Sokami", "bootstrap.json"), { home: "D:\\CustomHome" });
  const { paths } = resolveDataPaths({
    env: { SOKAMI_HOME: "F:\\dev\\a" },
    homeDir: "C:\\Users\\u",
    appData: "C:\\appdata",
    localAppData,
    platform: "win32",
  });
  assert.equal(paths.root, "F:\\dev\\a");
  assert.equal(paths.source, "env");
  assert.equal(paths.data, win32.join("F:\\dev\\a", "data"));
  assert.equal(paths.electron, runtimeDirForHome(join(localAppData, "Sokami", "runtime"), "F:\\dev\\a", "win32"));
});

test("bootstrap.json selects a custom home when SOKAMI_HOME is unset and fails loudly when invalid", () => {
  const localAppData = scratch();
  const bootstrapPath = join(localAppData, "Sokami", "bootstrap.json");
  writeBootstrap(bootstrapPath, { home: "D:\\SokamiData", pendingLocalStateFrom: "C:\\old\\runtime" });
  const { paths, pendingLocalStateFrom } = resolveDataPaths({
    env: {},
    homeDir: "C:\\Users\\u",
    appData: "C:\\appdata",
    localAppData,
    platform: "win32",
  });
  assert.equal(paths.root, "D:\\SokamiData");
  assert.equal(paths.source, "custom");
  assert.equal(pendingLocalStateFrom, "C:\\old\\runtime");

  writeFileSync(bootstrapPath, JSON.stringify({ home: "relative\\path" }));
  assert.throws(
    () =>
      resolveDataPaths({
        env: {},
        homeDir: "C:\\Users\\u",
        appData: "C:\\appdata",
        localAppData,
        platform: "win32",
      }),
    (error) => error instanceof BootstrapInvalidError,
  );
});

test("a relative SOKAMI_HOME is rejected with its value", () => {
  assert.throws(
    () =>
      resolveDataPaths({
        env: { SOKAMI_HOME: "dev\\a" },
        homeDir: "C:\\Users\\u",
        appData: "C:\\appdata",
        localAppData: scratch(),
      }),
    (error) => error instanceof HomeDirNotAbsoluteError && error.value === "dev\\a",
  );
});

test("runtimeHash normalizes Windows casing and trailing slashes", () => {
  assert.equal(normalizeHomePath("D:\\Sokami\\Data\\", "win32"), "d:\\sokami\\data");
  assert.equal(runtimeHash("D:\\Sokami\\Data", "win32"), runtimeHash("d:\\sokami\\data\\", "win32"));
});

function seedMetadata(root: string) {
  const db = new DatabaseSync(join(root, "data", "sokami.db"));
  db.exec("CREATE TABLE storage_migration(plugin TEXT PRIMARY KEY,version INTEGER,applied_at INTEGER)");
  db.close();
}

test("inspectTargetHome rejects self, subpath, ancestor, and files; classifies empty vs existing data", () => {
  const base = scratch();
  const current = join(base, "current");
  const child = join(current, "sub");
  const emptyDir = join(base, "empty");
  const existingDb = join(base, "existing");
  const nonEmpty = join(base, "other");
  const aFile = join(base, "file.txt");
  mkdirSync(child, { recursive: true });
  mkdirSync(emptyDir, { recursive: true });
  mkdirSync(join(existingDb, "data"), { recursive: true });
  seedMetadata(existingDb);
  mkdirSync(nonEmpty, { recursive: true });
  writeFileSync(join(nonEmpty, "readme.txt"), "hello");
  writeFileSync(aFile, "x");

  assert.deepEqual(inspectTargetHome(current, "relative"), { ok: false, reason: "not_absolute" });
  assert.deepEqual(inspectTargetHome(current, current), { ok: false, reason: "same_as_current" });
  assert.deepEqual(inspectTargetHome(current, child), { ok: false, reason: "inside_current" });
  assert.deepEqual(inspectTargetHome(current, base), { ok: false, reason: "contains_current" });
  const otherDriveRoot = current.toUpperCase().startsWith("Z:") ? "Y:\\" : "Z:\\";
  assert.deepEqual(inspectTargetHome(current, otherDriveRoot, "win32"), { ok: false, reason: "drive_root" });
  assert.deepEqual(inspectTargetHome(current, aFile), { ok: false, reason: "not_directory" });
  assert.deepEqual(inspectTargetHome(current, emptyDir), {
    ok: true,
    target: emptyDir,
    state: "empty",
    recommendedMode: "migrate",
  });
  assert.deepEqual(inspectTargetHome(current, existingDb), {
    ok: true,
    target: existingDb,
    state: "has_sokami_data",
    recommendedMode: "switch",
  });
  assert.deepEqual(inspectTargetHome(current, nonEmpty), {
    ok: true,
    target: join(nonEmpty, "Sokami"),
    state: "empty",
    dedicatedSubdirectory: true,
    recommendedMode: "migrate",
  });
});

test("migrateHomeDirectory copies business data, syncs Local State, and completes handoff on next start", async () => {
  const base = scratch();
  const sourceHome = join(base, "old-home");
  const targetHome = join(base, "new-home");
  const localAppData = join(base, "local");
  const runtimeRoot = join(localAppData, "Sokami", "runtime");
  const sourceElectron = runtimeDirForHome(runtimeRoot, sourceHome);
  const targetElectron = runtimeDirForHome(runtimeRoot, targetHome);
  const bootstrapPath = join(localAppData, "Sokami", "bootstrap.json");

  mkdirSync(join(sourceHome, "data"), { recursive: true });
  mkdirSync(join(sourceHome, "credentials", "models"), { recursive: true });
  mkdirSync(sourceElectron, { recursive: true });
  mkdirSync(targetHome, { recursive: true });
  seedMetadata(sourceHome);
  writeFileSync(join(sourceHome, "credentials", "models", "crd_1"), "cipher-bytes");
  writeFileSync(join(sourceHome, "window-state.json"), "{}");

  await migrateHomeDirectory({
    sourceHome,
    targetHome,
    sourceElectron,
    targetElectron,
    bootstrapPath,
  });

  assert.deepEqual(
    readFileSync(join(targetHome, "data", "sokami.db")),
    readFileSync(join(sourceHome, "data", "sokami.db")),
  );
  assert.equal(readFileSync(join(targetHome, "credentials", "models", "crd_1"), "utf8"), "cipher-bytes");
  assert.deepEqual(readBootstrap(bootstrapPath), {
    home: targetHome,
    pendingLocalStateFrom: sourceElectron,
  });

  // Simulate Chromium flushing Local State during app.quit(), then relaunch calling completePendingLocalState.
  writeFileSync(join(sourceElectron, "Local State"), '{"os_crypt":{"encrypted_key":"abc"}}');
  const resolved = resolveDataPaths({
    env: {},
    homeDir: base,
    appData: base,
    localAppData,
  });
  assert.equal(resolved.paths.root, targetHome);
  assert.equal(resolved.pendingLocalStateFrom, sourceElectron);
  completePendingLocalState(resolved.paths, resolved.pendingLocalStateFrom);
  assert.equal(
    readFileSync(join(resolved.paths.electron, "Local State"), "utf8"),
    '{"os_crypt":{"encrypted_key":"abc"}}',
  );
  assert.deepEqual(readBootstrap(bootstrapPath), { home: targetHome });
});

test("switchHomeDirectory points bootstrap.json directly to existing directory without overwriting", () => {
  const base = scratch();
  const sourceHome = join(base, "old-home");
  const targetHome = join(base, "existing-home");
  const bootstrapPath = join(base, "local", "Sokami", "bootstrap.json");
  mkdirSync(join(targetHome, "data"), { recursive: true });
  seedMetadata(targetHome);
  const original = readFileSync(join(targetHome, "data", "sokami.db"));
  switchHomeDirectory({ sourceHome, targetHome, bootstrapPath });
  assert.deepEqual(readBootstrap(bootstrapPath), { home: targetHome });
  assert.deepEqual(readFileSync(join(targetHome, "data", "sokami.db")), original);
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
  assert.deepEqual(
    parseWindowState(JSON.stringify({ ...STATE, bounds: { ...STATE.bounds, width: 719, height: 479 } })),
    { kind: "ok", state: { ...STATE, bounds: { ...STATE.bounds, width: 720, height: 480 } } },
  );
  assert.equal(parseWindowState("{not json").kind, "invalid");
});

test("buildContextMenuTemplate builds localized menus only for editable targets or selected text", () => {
  const allEnabled = {
    canUndo: true,
    canRedo: false,
    canCut: true,
    canCopy: true,
    canPaste: true,
    canSelectAll: true,
  };
  assert.equal(buildContextMenuTemplate({ isEditable: false, selectionText: "", editFlags: allEnabled }), null);
  const selMenu = buildContextMenuTemplate({ isEditable: false, selectionText: "hello", editFlags: allEnabled });
  assert.equal(selMenu?.length, 1);
  assert.equal(selMenu?.[0]?.role, "copy");
  const editMenu = buildContextMenuTemplate({ isEditable: true, selectionText: "", editFlags: allEnabled });
  assert.ok(editMenu !== null && editMenu.length >= 6);
  assert.equal(editMenu[1]?.enabled, false);

  assert.deepEqual(resolveRelaunchOptions({}), {});
  assert.deepEqual(
    resolveRelaunchOptions({ PORTABLE_EXECUTABLE_FILE: "D:\\Apps\\Sokami-Portable.exe" }, () => false),
    {},
  );
  assert.deepEqual(
    resolveRelaunchOptions({ PORTABLE_EXECUTABLE_FILE: "D:\\Apps\\Sokami-Portable.exe" }, () => true),
    { execPath: "D:\\Apps\\Sokami-Portable.exe" },
  );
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
  keeper.rememberTheme("light", "mauve");
  assert.deepEqual(writes.at(-1), { ...STATE, theme: "light", baseColor: "mauve" });
  keeper.rememberTheme("light", "mauve");
  assert.equal(writes.length, 2);
  keeper.rememberTheme("light", "neutral");
  assert.deepEqual(writes.at(-1), { ...STATE, theme: "light" });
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
  assert.equal(accepts("sokami:shell:show-item-in-folder", ABS_FILE), true);
  assert.equal(accepts("sokami:shell:show-item-in-folder", "relative\\file.txt"), false);
  assert.equal(accepts("sokami:shell:show-item-in-folder", `${ABS_HOME}\0b`), false);
  assert.equal(accepts("sokami:shell:show-item-in-folder", ""), false);
  assert.equal(accepts("sokami:shell:show-item-in-folder", `${ABS_HOME}/${"a".repeat(32767)}`), false);
});

test("setTitleBarOverlay takes exactly two #rrggbb colours", () => {
  const channel = "sokami:window:set-title-bar-overlay";
  assert.equal(accepts(channel, { color: "#111111", symbolColor: "#EDEDED" }), true);
  assert.equal(accepts(channel, { color: "#111", symbolColor: "#ededed" }), false);
  assert.equal(accepts(channel, { color: "red", symbolColor: "#ededed" }), false);
  assert.equal(accepts(channel, { color: "#111111" }), false);
  assert.equal(accepts(channel, { color: "#111111", symbolColor: "#ededed", height: 400 }), false);
});

test("openFolder, storage channels, and remember take their schemas only", () => {
  assert.equal(accepts("sokami:shell:open-folder", "root"), true);
  assert.equal(accepts("sokami:shell:open-folder", "data"), true);
  assert.equal(accepts("sokami:shell:open-folder", "logs"), true);
  assert.equal(accepts("sokami:shell:open-folder", "C:\\Windows"), false);
  assert.equal(accepts("sokami:storage:inspect-target", ABS_HOME), true);
  assert.equal(accepts("sokami:storage:inspect-target", "relative"), false);
  assert.equal(accepts("sokami:storage:change-home", { target: ABS_HOME, mode: "migrate" }), true);
  assert.equal(accepts("sokami:storage:change-home", { target: ABS_HOME, mode: "switch", removeOld: false }), true);
  assert.equal(accepts("sokami:storage:change-home", { target: "relative", mode: "migrate" }), false);
  assert.equal(accepts("sokami:storage:change-home", { target: ABS_HOME, mode: "copy" }), false);
  assert.equal(accepts("sokami:theme:remember", "dark"), true);
  assert.equal(accepts("sokami:theme:remember", "dark", "olive"), true);
  assert.equal(accepts("sokami:theme:remember", "dark", "neon"), false);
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

test("window options carry the security baseline, boot arguments, and omit icon when packaged", () => {
  const options = windowOptions({
    bounds: STATE.bounds,
    theme: "dark",
    appVersion: "0.1.0",
    packaged: true,
    preload: "C:\\app\\out\\preload\\index.cjs",
    icon: "C:\\app\\build\\icon.ico",
  });
  assert.equal(options.show, false);
  assert.equal(options.icon, undefined);
  assert.equal(options.backgroundColor, "#171717");
  assert.deepEqual(options.titleBarOverlay, { color: "#171717", symbolColor: "#fafafa", height: 32 });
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

  const devOptions = windowOptions({
    bounds: STATE.bounds,
    theme: "light",
    appVersion: "0.1.0",
    packaged: false,
    preload: "C:\\app\\out\\preload\\index.cjs",
    icon: "C:\\app\\build\\icon.ico",
  });
  assert.equal(devOptions.icon, "C:\\app\\build\\icon.ico");
  assert.equal(devOptions.webPreferences?.devTools, true);
});

test("the packaged menu has the seven edit accelerators and no developer items", () => {
  const roles = (packaged: boolean): unknown[] =>
    menuTemplate(packaged).flatMap((menu) =>
      Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.role) : [],
    );
  const edit = menuTemplate(true)[0]?.submenu;
  assert.ok(Array.isArray(edit));
  assert.ok(edit.every((item) => item.accelerator?.startsWith("CommandOrControl+")));
  assert.deepEqual(roles(true), ["undo", "redo", "redo", "cut", "copy", "paste", "selectAll"]);
  assert.deepEqual(roles(false).slice(7), ["reload", "forceReload", "toggleDevTools", "toggleDevTools"]);
});

test("dialog text fills its parameters", () => {
  assert.equal(
    text("error.homeNotAbsolute", { value: "a\\b" }),
    strings["error.homeNotAbsolute"].replace("{value}", "a\\b"),
  );
  assert.equal(text("renderer.gone"), "界面进程已停止。");
});

test("isFullAbsolutePath and inspectTargetHome reject Windows drive-relative paths and ..prefix subpaths", () => {
  assert.equal(isFullAbsolutePath("\\foo\\bar", "win32"), false);
  assert.equal(isFullAbsolutePath("/foo/bar", "win32"), false);
  assert.equal(isFullAbsolutePath("C:foo", "win32"), false);
  assert.equal(isFullAbsolutePath("C:\\foo", "win32"), true);
  assert.equal(isFullAbsolutePath("\\\\server\\share\\dir", "win32"), false);
  assert.equal(isFullAbsolutePath("//server/share/dir", "win32"), false);
  assert.equal(isFullAbsolutePath("\\\\?\\C:\\foo", "win32"), false);
  assert.equal(isFullAbsolutePath("\\\\.\\pipe\\foo", "win32"), false);
  assert.equal(isFullAbsolutePath("C:\\dir\\CON.txt", "win32"), false);
  assert.equal(isFullAbsolutePath("C:\\NUL", "win32"), false);
  assert.equal(isFullAbsolutePath("C:\\COM1\\a", "win32"), false);
  assert.equal(isFullAbsolutePath("/foo/bar", "linux"), true);

  const base = scratch();
  const current = join(base, "current");
  const dotdotChild = join(current, "..bar");
  mkdirSync(dotdotChild, { recursive: true });
  assert.deepEqual(inspectTargetHome(current, dotdotChild), { ok: false, reason: "inside_current" });
  assert.deepEqual(inspectTargetHome(current, "\\drive-relative", "win32"), { ok: false, reason: "not_absolute" });
});

test("failed migrateHomeDirectory cleans up staging directory and leaves target directory untouched", async () => {
  const base = scratch();
  const sourceHome = join(base, "missing-source");
  const targetHome = join(base, "empty-target");
  const bootstrapPath = join(base, "local", "Sokami", "bootstrap.json");
  mkdirSync(targetHome, { recursive: true });

  await assert.rejects(
    migrateHomeDirectory({
      sourceHome,
      targetHome,
      sourceElectron: join(base, "e-src"),
      targetElectron: join(base, "e-dst"),
      bootstrapPath,
    }),
  );

  // Target directory remains completely empty and no leftover .sokami-migrating-* staging folder exists.
  assert.deepEqual(readdirSync(targetHome), []);
  assert.equal(
    readdirSync(base).some((name) => name.startsWith(".sokami-migrating-")),
    false,
  );
  assert.equal(existsSync(bootstrapPath), false);
});

test("homeChangeConfirmOptions always defaults to cancel, shows source/target paths, and warns on removeOld", () => {
  const migrateKeep = homeChangeConfirmOptions({
    sourceHome: "C:\\Users\\u\\.sokami",
    targetHome: "D:\\SokamiData",
    mode: "migrate",
    removeOld: false,
  });
  assert.equal(migrateKeep.type, "question");
  assert.equal(migrateKeep.defaultId, 0);
  assert.equal(migrateKeep.cancelId, 0);
  assert.equal(HOME_CHANGE_CONFIRM_BUTTON, 1);
  assert.ok(migrateKeep.detail.includes("C:\\Users\\u\\.sokami"));
  assert.ok(migrateKeep.detail.includes("D:\\SokamiData"));

  const migrateDelete = homeChangeConfirmOptions({
    sourceHome: "C:\\Users\\u\\.sokami",
    targetHome: "D:\\SokamiData",
    mode: "migrate",
    removeOld: true,
  });
  assert.equal(migrateDelete.type, "warning");
  assert.equal(migrateDelete.defaultId, 0);
  assert.equal(migrateDelete.cancelId, 0);
  assert.match(migrateDelete.detail, /永久删除/);
  assert.match(migrateDelete.buttons[HOME_CHANGE_CONFIRM_BUTTON], /删除/);

  const switchOnly = homeChangeConfirmOptions({
    sourceHome: "C:\\Users\\u\\.sokami",
    targetHome: "D:\\Existing",
    mode: "switch",
    removeOld: true,
  });
  assert.equal(switchOnly.type, "question");
  assert.equal(switchOnly.defaultId, 0);
  assert.ok(switchOnly.detail.includes("D:\\Existing"));
});

test("registerIpc forwards the calling window to storage.changeHome and returns its boolean outcome", async () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const fakeWindow = { id: "win-1" } as unknown as Electron.BrowserWindow;
  const received: { options: unknown; window: unknown }[] = [];

  registerIpc({
    documents: { setDirty: () => {}, acknowledge: () => {}, prepare: async () => false },
    ipcMain: {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown);
      },
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    },
    shell: {
      openExternal: async () => {},
      showItemInFolder: () => {},
      openPath: async () => "",
    },
    nativeTheme: { shouldUseDarkColors: false },
    log: silentLog,
    origins: [APP_ORIGIN],
    windowOf: () => fakeWindow,
    desktopPatch: {},
    patchReadable: true,
    host: {
      status: () => ({ state: "running" }),
      restart: async () => {},
      forceRestart: async () => {},
      connect: () => {},
    },
    rememberTheme: () => {},
    listFonts: () => [],
    ide: {
      detect: () => [],
      open: async () => {},
    },
    paths: {
      root: "C:\\Users\\u\\.sokami",
      data: "C:\\Users\\u\\.sokami\\data",
      logs: "C:\\Users\\u\\.sokami\\logs",
      plugins: "C:\\Users\\u\\.sokami\\plugins",
      source: "default",
    },
    storage: {
      inspectTarget: () => ({ ok: true, target: "D:\\Sokami", state: "empty", recommendedMode: "migrate" }),
      changeHome: async (options, win) => {
        received.push({ options, window: win });
        return false;
      },
    },
  });

  const handler = handlers.get("sokami:storage:change-home");
  assert.ok(handler !== undefined);
  const frame = { processId: 1, routingId: 1, url: "sokami://app/index.html" };
  const result = await handler(
    { senderFrame: frame, sender: { mainFrame: frame } },
    {
      target: ABS_HOME,
      mode: "migrate",
      removeOld: true,
    },
  );
  assert.equal(result, false);
  assert.deepEqual(received, [{ options: { target: ABS_HOME, mode: "migrate", removeOld: true }, window: fakeWindow }]);
});

test("pickFiles validates schema and shares the per-window dialog lock with pickFolder", async () => {
  assert.equal(accepts("sokami:dialog:pick-files", { title: "添加附件" }), true);
  assert.equal(accepts("sokami:dialog:pick-files", { title: "添加附件", multiple: false }), true);
  assert.equal(
    accepts("sokami:dialog:pick-files", {
      title: "选择技能文件",
      multiple: true,
      filters: [{ name: "技能文件", extensions: ["md", "zip", "skill"] }],
    }),
    true,
  );
  assert.equal(
    accepts("sokami:dialog:pick-files", {
      title: "选择技能文件",
      filters: [{ name: "空", extensions: [] }],
    }),
    false,
  );
  assert.equal(accepts("sokami:dialog:pick-files", { title: "" }), false);
  assert.equal(accepts("sokami:dialog:pick-files", { title: "a".repeat(201) }), false);
  assert.equal(accepts("sokami:dialog:pick-files", { title: "a", extra: true }), false);

  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const fakeWindow = { id: "win-lock" } as unknown as Electron.BrowserWindow;
  let dialogOpens = 0;
  let lastOpenOptions: Electron.OpenDialogOptions | undefined;
  let resolveDialog!: (value: { canceled: boolean; filePaths: string[] }) => void;

  registerIpc({
    documents: { setDirty: () => {}, acknowledge: () => {}, prepare: async () => false },
    ipcMain: {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown);
      },
    },
    dialog: {
      showOpenDialog: ((_windowOrOptions: unknown, maybeOptions?: Electron.OpenDialogOptions) => {
        dialogOpens += 1;
        lastOpenOptions = (maybeOptions ?? _windowOrOptions) as Electron.OpenDialogOptions;
        return new Promise((resolve) => {
          resolveDialog = resolve;
        });
      }) as Electron.Dialog["showOpenDialog"],
    },
    shell: {
      openExternal: async () => {},
      showItemInFolder: () => {},
      openPath: async () => "",
    },
    nativeTheme: { shouldUseDarkColors: false },
    log: silentLog,
    origins: [APP_ORIGIN],
    windowOf: () => fakeWindow,
    desktopPatch: {},
    patchReadable: true,
    host: {
      status: () => ({ state: "running" }),
      restart: async () => {},
      forceRestart: async () => {},
      connect: () => {},
    },
    rememberTheme: () => {},
    listFonts: () => [],
    ide: {
      detect: () => [],
      open: async () => {},
    },
    paths: {
      root: "C:\\Users\\u\\.sokami",
      data: "C:\\Users\\u\\.sokami\\data",
      logs: "C:\\Users\\u\\.sokami\\logs",
      plugins: "C:\\Users\\u\\.sokami\\plugins",
      source: "default",
    },
    storage: {
      inspectTarget: () => ({ ok: true, target: "D:\\Sokami", state: "empty", recommendedMode: "migrate" }),
      changeHome: async () => false,
    },
  });

  const pickFiles = handlers.get("sokami:dialog:pick-files");
  const pickFolder = handlers.get("sokami:dialog:pick-folder");
  assert.ok(pickFiles !== undefined && pickFolder !== undefined);
  const frame = { processId: 1, routingId: 1, url: "sokami://app/index.html" };
  const ev = { senderFrame: frame, sender: { mainFrame: frame } };

  const p1 = pickFiles(ev, {
    title: "选择文件",
    multiple: true,
    filters: [{ name: "技能文件", extensions: ["md", "zip", "skill"] }],
  }) as Promise<string[]>;
  const p2 = pickFiles(ev, { title: "选择文件", multiple: true }) as Promise<string[]>;
  const folderWhileFilesOpen = await (pickFolder(ev, { title: "选择文件夹" }) as Promise<string | null>);
  assert.equal(dialogOpens, 1, "concurrent pick-files and pick-folder must open at most one modal dialog per window");
  assert.deepEqual(lastOpenOptions?.filters, [{ name: "技能文件", extensions: ["md", "zip", "skill"] }]);
  assert.equal(folderWhileFilesOpen, null);

  resolveDialog({ canceled: false, filePaths: ["C:\\work\\a.png"] });
  assert.deepEqual(await p1, ["C:\\work\\a.png"]);
  assert.deepEqual(await p2, ["C:\\work\\a.png"]);
});

test("aggregateFontRecords deduplicates, merges charset/pitch flags, and filters vertical @ fonts", () => {
  const result = aggregateFontRecords([
    { name: "@Microsoft YaHei", charSet: 134, pitchAndFamily: 0x22 },
    { name: "Microsoft YaHei", charSet: 0, pitchAndFamily: 0x22 },
    { name: "Microsoft YaHei", charSet: 134, pitchAndFamily: 0x22 },
    { name: "Consolas", charSet: 0, pitchAndFamily: 0x31 },
    { name: "Maple Mono NF CN", charSet: 0, pitchAndFamily: 0x31 },
    { name: "Maple Mono NF CN", charSet: 134, pitchAndFamily: 0x31 },
    { name: "  ", charSet: 0, pitchAndFamily: 0 },
    { name: "Bad\u0007Name", charSet: 0, pitchAndFamily: 0 },
  ]);
  assert.deepEqual(result, [
    { name: "Consolas", monospace: true, cjk: false },
    { name: "Maple Mono NF CN", monospace: true, cjk: true },
    { name: "Microsoft YaHei", monospace: false, cjk: true },
  ]);
});

test("listSystemFonts enumerates installed fonts on Windows and sokami:fonts:list accepts empty args", () => {
  assert.equal(accepts("sokami:fonts:list"), true);
  assert.equal(accepts("sokami:fonts:list", "extra"), false);
  if (process.platform === "win32") {
    const fonts = listSystemFonts(silentLog);
    assert.ok(fonts.length > 0, "expected at least one installed Windows font");
    assert.equal(
      fonts.some((font) => font.name.startsWith("@")),
      false,
      "vertical @-prefixed fonts must be filtered",
    );
    assert.ok(
      fonts.some((font) => font.cjk),
      "expected at least one CJK font on Windows",
    );
    assert.ok(
      fonts.some((font) => font.monospace),
      "expected at least one monospace font on Windows",
    );
  }
});

test("external-ide strips ELECTRON_RUN_AS_NODE case-insensitively and parses zh-CN/en-US registry output", () => {
  const clean = stripElectronRunAsNode({
    PATH: "C:\\Windows",
    ELECTRON_RUN_AS_NODE: "1",
    Electron_Run_As_Node: "1",
  });
  assert.deepEqual(clean, { PATH: "C:\\Windows" });

  const regSample = [
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe",
    '    (默认)    REG_SZ    "D:\\Soft\\Microsoft VS Code\\Code.exe"',
    "",
    "HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Sample",
    "    DisplayName    REG_SZ    Microsoft Visual Studio Code",
    '    DisplayIcon    REG_EXPAND_SZ    "%LOCALAPPDATA%\\Programs\\VS Code\\Code.exe",0',
  ].join("\r\n");

  const blocks = parseRegQueryOutput(regSample);
  assert.equal(blocks.length, 2);
  assert.equal(extractExecutableFromRegValue(blocks[0]?.defaultValue ?? ""), "D:\\Soft\\Microsoft VS Code\\Code.exe");
  assert.equal(
    extractExecutableFromRegValue(blocks[1]?.values.displayicon ?? "", {
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    }),
    "C:\\Users\\u\\AppData\\Local\\Programs\\VS Code\\Code.exe",
  );
});

test("external-ide builds safe launch args, tokenizes custom templates, and validates IDE IPC schemas", () => {
  assert.deepEqual(
    buildIdeLaunchArgs({ kind: "vscode" }, { path: "D:\\proj", file: "D:\\proj\\a.ts", line: 12, column: 4 }),
    ["D:\\proj", "--goto", "D:\\proj\\a.ts:12:4"],
  );
  assert.deepEqual(
    buildIdeLaunchArgs({ kind: "jetbrains" }, { path: "D:\\proj", file: "D:\\proj\\a.ts", line: 8, column: 2 }),
    ["D:\\proj", "--line", "8", "--column", "2", "D:\\proj\\a.ts"],
  );
  assert.deepEqual(buildIdeLaunchArgs({ kind: "vscode" }, { path: "D:\\proj\\a.ts", line: 12, column: 4 }, false), [
    "D:\\proj",
    "--goto",
    "D:\\proj\\a.ts:12:4",
  ]);
  assert.deepEqual(buildIdeLaunchArgs({ kind: "windows-terminal" }, { path: "D:\\proj\\file.ts" }, false), [
    "-d",
    "D:\\proj",
  ]);
  assert.deepEqual(buildIdeLaunchArgs({ kind: "windows-terminal" }, { path: "D:\\proj;new-tab cmd.exe" }, true), [
    "-d",
    ".",
  ]);
  assert.equal(
    parseCustomCommandTemplate("{dir}\\evil.exe --open {file}", {
      dir: "D:\\My Project",
      file: "D:\\My Project\\a.ts",
      line: "1",
      col: "1",
    }),
    null,
  );
  assert.deepEqual(
    parseCustomCommandTemplate("code {dir} {file}", {
      dir: "D:\\literal-{file}-dir",
      file: "D:\\other\\a.ts",
      line: "1",
      col: "1",
    }),
    { executable: "code", args: ["D:\\literal-{file}-dir", "D:\\other\\a.ts"] },
  );

  assert.deepEqual(
    parseCustomCommandTemplate('"D:\\My Tools\\ed.exe" --open "{dir}" "{file}:{line}:{col}"', {
      dir: "D:\\My Project",
      file: "D:\\My Project\\a.ts",
      line: "7",
      col: "3",
    }),
    {
      executable: "D:\\My Tools\\ed.exe",
      args: ["--open", "D:\\My Project", "D:\\My Project\\a.ts:7:3"],
    },
  );
  assert.deepEqual(
    buildIdeLaunchArgs({ kind: "visual-studio" }, { path: "D:\\proj", file: "D:\\proj\\a.cs", line: 42 }),
    ["/Edit", "D:\\proj\\a.cs", "/Command", "Edit.GoTo 42"],
  );
  assert.deepEqual(
    parseCustomCommandTemplate('"D:\\Tools\\editor.exe"', {
      dir: "D:\\My Project",
      file: "",
      line: "1",
      col: "1",
      isDirectory: true,
    }),
    { executable: "D:\\Tools\\editor.exe", args: ["D:\\My Project"] },
  );
  assert.deepEqual(
    parseCustomCommandTemplate("code {dir} --goto {file}:{line}:{col}", {
      dir: "D:\\My Project",
      file: "",
      line: "1",
      col: "1",
      isDirectory: true,
    }),
    { executable: "code", args: ["D:\\My Project"] },
  );
  assert.equal(quoteBatchArg("F:\\"), '"F:\\\\"');
  assert.equal(UNSAFE_BATCH_ARG_RE.test("D:\\50% done\\proj"), true);
  assert.equal(UNSAFE_BATCH_ARG_RE.test("D:\\%PATH%\\proj"), true);
  assert.equal(UNSAFE_BATCH_ARG_RE.test("D:\\!SECRET!\\proj"), true);
  assert.equal(UNSAFE_BATCH_ARG_RE.test("D:\\a&calc\\proj"), true);
  assert.equal(UNSAFE_BATCH_ARG_RE.test("D:\\a|cmd\\proj"), true);
  assert.equal(UNSAFE_BATCH_ARG_RE.test("D:\\My Project\\src\\app.ts"), false);
  assert.equal(parseCustomCommandTemplate('"unclosed quote', { dir: "", file: "", line: "1", col: "1" }), null);

  assert.equal(accepts("sokami:ide:detect"), true);
  assert.equal(accepts("sokami:ide:detect", { refresh: true }), true);
  assert.equal(accepts("sokami:ide:detect", { extra: 1 }), false);
  assert.equal(accepts("sokami:ide:open", { ideId: "vscode", path: ABS_PROJ }), true);
  assert.equal(
    accepts("sokami:ide:open", {
      ideId: "vscode",
      path: ABS_PROJ,
      file: join(ABS_PROJ, "README.md"),
      line: 10,
      column: 2,
    }),
    true,
  );
  assert.equal(accepts("sokami:ide:open", { ideId: "vscode", path: "relative\\path" }), false);
  assert.equal(accepts("sokami:ide:open", { ideId: "", path: ABS_PROJ }), false);
  // Regression guard: `col` is rejected by strict IPC schema; callers must send `column`.
  assert.equal(
    accepts("sokami:ide:open", { ideId: "vscode", path: join(ABS_PROJ, "README.md"), line: 10, col: 2 }),
    false,
  );
});

test("Stage 3 IPC channels validate schemas, lock save-text-file per window, and write saved content", async () => {
  assert.equal(accepts("sokami:window:is-focused"), true);
  assert.equal(accepts("sokami:window:is-focused", true), false);
  assert.equal(accepts("sokami:window:flash-frame", true), true);
  assert.equal(accepts("sokami:window:flash-frame", "yes"), false);
  assert.equal(accepts("sokami:notification:claim", "turn:id:completed", true, false), true);
  assert.equal(accepts("sokami:notification:claim", "x".repeat(161), true, false), false);
  assert.equal(accepts("sokami:notification:claim", "turn:id:completed", 1, false), false);
  assert.equal(
    accepts("sokami:notification:show", { tag: "turn:1", title: "Done", body: "Ready", silent: true }),
    true,
  );
  assert.equal(accepts("sokami:notification:show", { tag: "", title: "Done", body: "" }), false);
  assert.equal(accepts("sokami:notification:show", { tag: "t", title: "a".repeat(201), body: "" }), false);
  assert.equal(accepts("sokami:notification:show", { tag: "t", title: "ok", body: "b".repeat(601) }), false);
  assert.equal(
    accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "chat.md", content: "# hi" }),
    true,
  );
  assert.equal(
    accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "bad\0name.md", content: "# hi" }),
    false,
  );
  assert.equal(
    accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "\\\\evil\\share\\a.md", content: "# hi" }),
    false,
  );
  assert.equal(
    accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "sub/a.md", content: "# hi" }),
    false,
  );
  assert.equal(
    accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "C:a.md", content: "# hi" }),
    false,
  );
  assert.equal(
    accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "CON.md", content: "# hi" }),
    false,
  );
  assert.equal(accepts("sokami:dialog:save-text-file", { title: "导出", defaultPath: "..", content: "# hi" }), false);

  const outFile = join(scratch(), "exported.md");
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const flashes: boolean[] = [];
  let shownNotif: unknown = null;
  let saveDialogOpens = 0;
  let resolveSave!: (value: { canceled: boolean; filePath: string }) => void;

  const fakeWindow = {
    isFocused: () => false,
    flashFrame: (flag: boolean) => {
      flashes.push(flag);
    },
  } as unknown as Electron.BrowserWindow;

  registerIpc({
    documents: { setDirty: () => {}, acknowledge: () => {}, prepare: async () => false },
    ipcMain: {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown);
      },
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: () => {
        saveDialogOpens += 1;
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      },
    },
    shell: {
      openExternal: async () => {},
      showItemInFolder: () => {},
      openPath: async () => "",
    },
    nativeTheme: { shouldUseDarkColors: false },
    notifications: {
      claim: async (window, key, visible, flash) => {
        assert.equal(window, fakeWindow);
        return key === "event" && !visible && flash;
      },
      show: (payload) => {
        shownNotif = payload;
        return true;
      },
    },
    log: silentLog,
    origins: [APP_ORIGIN],
    windowOf: () => fakeWindow,
    desktopPatch: {},
    patchReadable: true,
    host: {
      status: () => ({ state: "running" }),
      restart: async () => {},
      forceRestart: async () => {},
      connect: () => {},
    },
    rememberTheme: () => {},
    listFonts: () => [],
    ide: {
      detect: () => [],
      open: async () => {},
    },
    paths: {
      root: "C:\\Users\\u\\.sokami",
      data: "C:\\Users\\u\\.sokami\\data",
      logs: "C:\\Users\\u\\.sokami\\logs",
      plugins: "C:\\Users\\u\\.sokami\\plugins",
      source: "default",
    },
    storage: {
      inspectTarget: () => ({ ok: true, target: "D:\\Sokami", state: "empty", recommendedMode: "migrate" }),
      changeHome: async () => false,
    },
  });

  const frame = { processId: 1, routingId: 1, url: "sokami://app/index.html" };
  const ev = { senderFrame: frame, sender: { mainFrame: frame } };

  assert.equal(handlers.get("sokami:window:is-focused")?.(ev), false);
  handlers.get("sokami:window:flash-frame")?.(ev, true);
  assert.deepEqual(flashes, [true]);
  assert.equal(await handlers.get("sokami:notification:claim")?.(ev, "event", false, true), true);
  assert.equal(handlers.get("sokami:notification:show")?.(ev, { tag: "t1", title: "Hi", body: "Body" }), true);
  assert.deepEqual(shownNotif, { tag: "t1", title: "Hi", body: "Body" });

  const saveHandler = handlers.get("sokami:dialog:save-text-file");
  const pickFolderHandler = handlers.get("sokami:dialog:pick-folder");
  assert.ok(saveHandler !== undefined && pickFolderHandler !== undefined);
  const p1 = saveHandler(ev, { title: "导出", defaultPath: "a.md", content: "# Hello" }) as Promise<string | null>;
  const p2 = saveHandler(ev, { title: "导出", defaultPath: "b.md", content: "# Second" }) as Promise<string | null>;
  const folderWhileSaving = await (pickFolderHandler(ev, { title: "选文件夹" }) as Promise<string | null>);
  assert.equal(saveDialogOpens, 1, "save-text-file shares the per-window modal dialog lock");
  assert.equal(folderWhileSaving, null);

  resolveSave({ canceled: false, filePath: outFile });
  assert.equal(await p1, outFile);
  assert.equal(await p2, null, "concurrent save dialog call must return null instead of another save's path");
  assert.equal(readFileSync(outFile, "utf8"), "# Hello");
});

test("notification election silences a visible foreground session before any window plays sound", async () => {
  let focused = true;
  let flashes = 0;
  const primary = {
    id: 1,
    isFocused: () => focused,
    isDestroyed: () => false,
    isMinimized: () => false,
    restore() {},
    show() {},
    focus() {},
    flashFrame: () => {
      flashes++;
    },
  };
  const secondary = { ...primary, id: 2, isFocused: () => false };
  const controller = createNotificationController({
    getWindow: () => primary,
    onClicked() {},
    factory: {
      isSupported: () => false,
      create: () => {
        throw new Error("unexpected toast");
      },
    },
  });

  const submit = (key: string, visible: boolean) =>
    Promise.all([controller.claim(secondary, key, false, true), controller.claim(primary, key, visible, true)]);
  assert.deepEqual(await submit("turn:one", true), [false, false]);
  assert.deepEqual(await submit("turn:one", false), [false, false], "late duplicates stay silent");
  assert.deepEqual(await submit("turn:two", false), [false, true], "a hidden tab needs one notice");
  assert.equal(flashes, 0);
  focused = false;
  assert.deepEqual(await submit("approval:one", true), [true, false]);
  assert.equal(flashes, 1);
  focused = true;
  assert.equal(
    await controller.claim(secondary, "plan:one", false, false),
    true,
    "a missing foreground vote cannot stall delivery",
  );
  assert.equal(await controller.claim(primary, "plan:one", false, false), false);
  const pending = controller.claim(secondary, "clarification:one", false, true);
  controller.dispose();
  assert.equal(await pending, false);
  assert.equal(await controller.claim(primary, "turn:three", false, true), false);
});

test("createNotificationController caps active instances, deduplicates by tag, and clears flashFrame on click", () => {
  interface FakeNotif extends NotificationLike {
    readonly title: string;
    closed: boolean;
    shown: boolean;
    emit(event: "click" | "close" | "failed"): void;
  }
  const created: FakeNotif[] = [];
  const clicked: { tag: string; sessionId?: string }[] = [];
  const winActions: string[] = [];

  const controller = createNotificationController({
    maxActive: 2,
    getWindow: () => ({
      id: 1,
      isFocused: () => false,
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: () => void winActions.push("restore"),
      show: () => void winActions.push("show"),
      focus: () => void winActions.push("focus"),
      flashFrame: (flag: boolean) => void winActions.push(`flash:${flag}`),
    }),
    onClicked: (event) => clicked.push(event),
    factory: {
      isSupported: () => true,
      create: ({ title }) => {
        const listeners = new Map<string, () => void>();
        const notif: FakeNotif = {
          title,
          closed: false,
          shown: false,
          on: (event, listener) => void listeners.set(event, listener),
          removeListener: (event, listener) => {
            if (listeners.get(event) === listener) listeners.delete(event);
          },
          show: () => {
            notif.shown = true;
          },
          close: () => {
            notif.closed = true;
          },
          emit: (event) => listeners.get(event)?.(),
        };
        created.push(notif);
        return notif;
      },
    },
  });

  assert.equal(controller.show({ tag: "a", title: "A1", body: "1" }), true);
  assert.equal(controller.show({ tag: "a", title: "A2", body: "2" }), true);
  assert.equal(created[0]?.closed, true, "same tag replaces and closes previous toast");

  assert.equal(controller.show({ tag: "b", title: "B", body: "3" }), true);
  assert.equal(controller.show({ tag: "c", title: "C", body: "4", sessionId: "ses_1" }), true);
  assert.equal(created[1]?.closed, true, "exceeding maxActive evicts and closes oldest toast");

  created[0]?.emit("click");
  created[1]?.emit("click");
  assert.deepEqual(clicked, [], "replaced and evicted toasts cannot navigate");
  created[3]?.emit("click");
  created[3]?.emit("click");
  assert.deepEqual(winActions, ["flash:false", "restore", "show", "focus"]);
  assert.deepEqual(clicked, [{ tag: "c", sessionId: "ses_1" }]);

  controller.dispose();
  assert.equal(created[2]?.closed, true);
  created[2]?.emit("click");
  assert.equal(clicked.length, 1);
});

test("createNotificationController forwards hashed tag and disposes factory on shutdown", () => {
  const seenTags: (string | undefined)[] = [];
  let factoryDisposed = 0;
  const controller = createNotificationController({
    getWindow: () => undefined,
    onClicked: () => {},
    factory: {
      isSupported: () => true,
      create: ({ tag }) => {
        seenTags.push(tag);
        return {
          on() {},
          removeListener() {},
          show() {},
          close() {},
        };
      },
      dispose() {
        factoryDisposed += 1;
      },
    },
  });
  assert.equal(controller.show({ tag: "turn:ses_demo", title: "Done", body: "Ready" }), true);
  assert.equal(seenTags.length, 1);
  assert.match(seenTags[0] ?? "", /^[0-9a-f]{16}$/);
  controller.dispose();
  assert.equal(factoryDisposed, 1);
});

test("win-toast helpers encode GUIDs, sanitize XML control chars and lone surrogates, and bound tags", () => {
  const sampleGuid = "997e2675-059e-4e60-8b06-1760917c8b80";
  const bytes = guidToBytes(sampleGuid);
  assert.equal(bytes.byteLength, 16);
  assert.equal(bytesToGuid(bytes), sampleGuid);
  assert.throws(() => guidToBytes("not-a-guid"));

  assert.equal(
    escapeToastXml(`A & <B> "C" 'D' \x00\x07\x0b\t\n\uD800 🚀`),
    "A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos; \t\n\uFFFD 🚀",
  );
  assert.equal(
    buildToastXml({ title: "Hi <1>", body: "Body & 2", silent: true }),
    '<toast><visual><binding template="ToastGeneric"><text>Hi &lt;1&gt;</text><text>Body &amp; 2</text></binding></visual><audio silent="true"/></toast>',
  );
  assert.equal(
    buildToastXml({ title: "OnlyTitle", body: "", silent: false }),
    '<toast><visual><binding template="ToastGeneric"><text>OnlyTitle</text></binding></visual></toast>',
  );
  assert.equal(normalizeToastTag("", "fallback"), "fallback");
  assert.equal(normalizeToastTag("x".repeat(80), "fallback").length, 64);
});

test("native notification failures drop callbacks and never report synchronous failure as success", () => {
  let clicks = 0;
  let closes = 0;
  const listeners = new Map<string, () => void>();
  const controller = createNotificationController({
    getWindow: () => undefined,
    onClicked: () => {
      clicks++;
    },
    factory: {
      isSupported: () => true,
      create: ({ title }) => ({
        on: (event, fn) => void listeners.set(event, fn),
        removeListener: (event, fn) => {
          if (listeners.get(event) === fn) listeners.delete(event);
        },
        close: () => {
          closes++;
        },
        show() {
          if (title === "throw") throw new Error("show failed");
          if (title === "failed") listeners.get("failed")?.();
        },
      }),
    },
  });
  const show = (title: string) => controller.show({ tag: "same", title, body: "test" });
  assert.throws(() => show("throw"), /show failed/);
  assert.equal(listeners.size, 0);
  assert.equal(closes, 1);
  assert.equal(show("failed"), false);
  assert.equal(listeners.size, 0);
  assert.equal(show("ok"), true);
  const click = listeners.get("click");
  listeners.get("close")?.();
  assert.equal(listeners.size, 0);
  click?.();
  assert.equal(clicks, 0);
  controller.dispose();
});

test("boot-guard tracks consecutive unconfirmed boots, activates one-shot crash_guard, and resets on clear", () => {
  const base = scratch();
  const guardPath = join(base, "boot-guard.json");
  const pluginsDir = join(base, "plugins");

  assert.equal(hasSafeModeFlag(["sokami.exe"]), false);
  assert.equal(hasSafeModeFlag(["sokami.exe", "--safe-mode"]), true);
  assert.equal(hasSafeModeFlag(["sokami.exe", "--disable-plugins"]), true);
  assert.equal(hasEnabledExternalPlugins(pluginsDir), false);

  mkdirSync(pluginsDir, { recursive: true });
  writeFileSync(
    join(pluginsDir, "registry.json"),
    JSON.stringify({ version: 1, plugins: [{ id: "demo", enabled: true }] }),
  );
  assert.equal(hasEnabledExternalPlugins(pluginsDir), true);

  // CLI flag bypasses counter increment.
  const cli = beginGuardedBoot(guardPath, { argv: ["app", "--safe-mode"], hasPlugins: true });
  assert.deepEqual(cli, { disablePlugins: true, safeModeReason: "cli", pendingCrashes: 0 });

  // Unconfirmed boots increment up to threshold, then enter one-shot crash_guard and reset to 0.
  for (let i = 1; i <= BOOT_GUARD_THRESHOLD; i += 1) {
    const step = beginGuardedBoot(guardPath, { argv: ["app"], hasPlugins: true });
    assert.equal(step.disablePlugins, false);
    assert.equal(step.pendingCrashes, i);
  }
  const tripped = beginGuardedBoot(guardPath, { argv: ["app"], hasPlugins: true });
  assert.equal(tripped.disablePlugins, true);
  assert.equal(tripped.safeModeReason, "crash_guard");
  assert.equal(readBootGuard(guardPath).pendingCrashes, 0);

  // Next boot increments to 1, then clearBootGuard resets it to 0.
  assert.equal(beginGuardedBoot(guardPath, { argv: ["app"], hasPlugins: true }).pendingCrashes, 1);
  clearBootGuard(guardPath);
  assert.equal(readBootGuard(guardPath).pendingCrashes, 0);

  // Corrupt JSON degrades safely to 0.
  writeFileSync(guardPath, "{broken-json");
  assert.deepEqual(readBootGuard(guardPath), { pendingCrashes: 0 });
});

test("resolvePluginAsset and serveAsset enforce containment, allowlists, routes.json, and security headers", async () => {
  const base = scratch();
  const renderer = join(base, "renderer");
  const plugins = join(base, "plugins");
  const revDir = join(plugins, ".compiled", "demo-ext", "rev-3");
  const candidateDir = join(plugins, ".compiled", "demo-ext", "rev-4");
  mkdirSync(candidateDir, { recursive: true });
  writeFileSync(join(candidateDir, "desktop.mjs"), "export default () => {};");
  const assetsDir = join(base, "ext-assets");
  mkdirSync(renderer, { recursive: true });
  mkdirSync(revDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(join(revDir, "desktop.mjs"), "export default () => {};");
  writeFileSync(join(revDir, "desktop.css"), ".x { color: red; }");
  writeFileSync(join(revDir, "host.mjs"), "export const secret = 1;");
  writeFileSync(join(revDir, "secret.exe"), "nope");
  writeFileSync(join(assetsDir, "logo.svg"), "<svg/>");
  writeFileSync(join(assetsDir, "evil.js"), "alert(1)");
  writeFileSync(
    join(plugins, ".compiled", "routes.json"),
    JSON.stringify({
      "demo-ext": { activeRev: 3, candidateRev: 4, assetsRoot: assetsDir },
      "bad-rel": { assetsRoot: "." },
    }),
  );

  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-3/desktop.mjs").status, 200);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-4/desktop.mjs").status, 200);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-3/desktop.css").status, 200);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-3/host.mjs").status, 403);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-2/desktop.mjs").status, 404);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-3/secret.exe").status, 403);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/BAD_ID/rev-3/desktop.mjs").status, 403);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/rev-3/..%2F..%2Froutes.json").status, 403);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/assets/logo.svg").status, 200);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/demo-ext/assets/evil.js").status, 403);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/unknown-ext/assets/logo.svg").status, 404);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/bad-rel/assets/package.json").status, 404);
  assert.equal(resolvePluginAsset(plugins, "sokami://app/plugins/toString/assets/logo.svg").status, 403);

  assert.equal(isAllowedNavigation("sokami://app/index.html", [APP_ORIGIN]), true);
  assert.equal(isAllowedNavigation("sokami://app/plugins/demo-ext/assets/logo.svg", [APP_ORIGIN]), false);
  assert.equal(isAllowedNavigation("https://example.com/", [APP_ORIGIN]), false);

  const res = await serveAsset(
    renderer,
    { method: "GET", url: "sokami://app/plugins/demo-ext/rev-3/desktop.mjs?rev=3" },
    async (p) => new Response(readFileSync(p)),
    { pluginsDir: plugins, devOrigin: "http://localhost:5173" },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("Content-Type"), "text/javascript; charset=utf-8");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");

  const svgRes = await serveAsset(
    renderer,
    { method: "GET", url: "sokami://app/plugins/demo-ext/assets/logo.svg" },
    async (p) => new Response(readFileSync(p)),
    { pluginsDir: plugins, devOrigin: "null" },
  );
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox");
  assert.equal(svgRes.headers.get("Access-Control-Allow-Origin"), null);

  const safeBlocked = await serveAsset(
    renderer,
    { method: "GET", url: "sokami://app/plugins/demo-ext/rev-3/desktop.mjs" },
    async (p) => new Response(readFileSync(p)),
    { pluginsDir: plugins, isSafeMode: () => true },
  );
  assert.equal(safeBlocked.status, 403);

  let canceled = false;
  const headRes = await serveAsset(
    renderer,
    { method: "HEAD", url: "sokami://app/plugins/demo-ext/rev-3/desktop.mjs" },
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            canceled = true;
          },
        }),
      ),
    { pluginsDir: plugins },
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body, null);
  assert.equal(canceled, true);

  assert.deepEqual(
    resolveRelaunchOptions({}, undefined, { safeMode: true, argv: ["app.exe", "--foo", "--disable-plugins"] }),
    { args: ["--foo", "--safe-mode"] },
  );
  assert.deepEqual(
    resolveRelaunchOptions({}, undefined, { safeMode: false, argv: ["app.exe", "--foo", "--safe-mode"] }),
    { args: ["--foo"] },
  );
  assert.deepEqual(resolveRelaunchOptions({}, undefined, { argv: ["app.exe", "--foo", "--safe-mode"] }), {
    args: ["--foo"],
  });
  assert.equal(accepts("sokami:shell:open-folder", "plugins"), true);
  assert.equal(accepts("sokami:host:force-restart", { disablePlugins: true }), true);
  assert.equal(accepts("sokami:app:relaunch", { safeMode: true }), true);
});

test("custom IDE command requires native confirmation once per exact template and defaultSession blocks private SSRF + cookies", async () => {
  const { isPrivateOrLocalHostname, isPrivateOrLocalIp, isPureDirectProxyResult } = await import("./browser-url.ts");
  const { installSecurity } = await import("./security.ts");
  assert.equal(isPrivateOrLocalIp("127.0.0.1"), true);
  assert.equal(isPrivateOrLocalIp("10.0.0.5"), true);
  assert.equal(isPrivateOrLocalIp("172.16.0.1"), true);
  assert.equal(isPrivateOrLocalIp("192.168.1.1"), true);
  assert.equal(isPrivateOrLocalIp("100.64.0.1"), true);
  assert.equal(isPrivateOrLocalIp("169.254.169.254"), true);
  assert.equal(isPrivateOrLocalIp("::1"), true);
  assert.equal(isPrivateOrLocalIp("fd12::1"), true);
  assert.equal(isPrivateOrLocalIp("::ffff:192.168.0.1"), true);
  assert.equal(isPrivateOrLocalIp("93.184.216.34"), false);
  assert.equal(isPrivateOrLocalHostname("localhost"), true);
  assert.equal(isPrivateOrLocalHostname("app.local"), true);
  assert.equal(isPrivateOrLocalHostname("metadata.google.internal"), true);
  assert.equal(isPureDirectProxyResult("DIRECT"), true);
  assert.equal(isPureDirectProxyResult("DIRECT; PROXY 127.0.0.1:7890"), false);
  assert.equal(isPureDirectProxyResult("PROXY 127.0.0.1:7890"), false);

  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const fakeWindow = { id: "win-ide" } as unknown as Electron.BrowserWindow;
  const opened: unknown[] = [];
  let promptCount = 0;
  let nextResponse = 0;

  registerIpc({
    documents: { setDirty: () => {}, acknowledge: () => {}, prepare: async () => false },
    ipcMain: {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown);
      },
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBox: (async () => {
        promptCount += 1;
        return { response: nextResponse, checkboxChecked: false };
      }) as Electron.Dialog["showMessageBox"],
    },
    shell: { openExternal: async () => {}, showItemInFolder: () => {}, openPath: async () => "" },
    nativeTheme: { shouldUseDarkColors: false },
    log: silentLog,
    origins: [APP_ORIGIN],
    windowOf: () => fakeWindow,
    desktopPatch: {},
    patchReadable: true,
    host: {
      status: () => ({ state: "running" }),
      restart: async () => {},
      forceRestart: async () => {},
      connect: () => {},
    },
    rememberTheme: () => {},
    listFonts: () => [],
    ide: {
      detect: () => [],
      open: async (req) => {
        opened.push(req);
      },
    },
    paths: {
      root: "C:\\Users\\u\\.sokami",
      data: "C:\\Users\\u\\.sokami\\data",
      logs: "C:\\Users\\u\\.sokami\\logs",
      plugins: "C:\\Users\\u\\.sokami\\plugins",
      source: "default",
    },
    storage: {
      inspectTarget: () => ({ ok: true, target: "D:\\Sokami", state: "empty", recommendedMode: "migrate" }),
      changeHome: async () => false,
    },
  });

  const ideOpen = handlers.get("sokami:ide:open");
  assert.ok(ideOpen !== undefined);
  const frame = { processId: 1, routingId: 1, url: "sokami://app/index.html" };
  const ev = { senderFrame: frame, sender: { mainFrame: frame } };

  nextResponse = 0;
  await ideOpen(ev, { ideId: "custom", path: ABS_PROJ, customCommand: "nvim {dir}" });
  assert.equal(promptCount, 1);
  assert.equal(opened.length, 0);

  nextResponse = 1;
  await ideOpen(ev, { ideId: "custom", path: ABS_PROJ, customCommand: "nvim {dir}" });
  await ideOpen(ev, { ideId: "custom", path: ABS_OTHER, customCommand: "nvim {dir}" });
  assert.equal(promptCount, 2, "approved custom template should be cached for this session");
  assert.equal(opened.length, 2);

  await ideOpen(ev, { ideId: "custom", path: ABS_PROJ, customCommand: "evil.exe {dir}" });
  assert.equal(promptCount, 3, "a different custom command template must prompt again");

  // Verify installSecurity defaultSession handlers
  const sessionEvents = new Map<string, (...args: unknown[]) => void>();
  const appEvents = new Map<string, (...args: unknown[]) => void>();
  let beforeReq!: (details: unknown, cb: (resp: { cancel?: boolean }) => void) => void;
  let beforeSend!: (details: unknown, cb: (resp: { requestHeaders?: Record<string, string> }) => void) => void;
  let headersRecv!: (details: unknown, cb: (resp: { responseHeaders?: Record<string, string[]> }) => void) => void;
  installSecurity({
    app: {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        appEvents.set(event, listener);
      },
    } as unknown as Electron.App,
    protocol: { handle: () => {} } as unknown as Electron.Protocol,
    session: {
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      on: (event: string, listener: (...args: unknown[]) => void) => {
        sessionEvents.set(event, listener);
      },
      webRequest: {
        onBeforeRequest: (fn: typeof beforeReq) => {
          beforeReq = fn;
        },
        onBeforeSendHeaders: (fn: typeof beforeSend) => {
          beforeSend = fn;
        },
        onHeadersReceived: (fn: typeof headersRecv) => {
          headersRecv = fn;
        },
      },
    } as unknown as Electron.Session,
    rendererRoot: scratch(),
    origins: [APP_ORIGIN],
    fetchFile: async () => new Response(null, { status: 404 }),
  });

  assert.equal(sessionEvents.has("select-serial-port"), true);
  assert.equal(sessionEvents.has("select-serial-device"), false);
  let serialCbCalled = false;
  sessionEvents.get("select-serial-port")?.({ preventDefault() {} }, {}, () => {
    serialCbCalled = true;
  });
  assert.equal(serialCbCalled, true);

  let certCbCalled = false;
  appEvents.get("select-client-certificate")?.({ preventDefault() {} }, {}, "https://x", [], () => {
    certCbCalled = true;
  });
  assert.equal(certCbCalled, true);

  const checkReq = (details: Record<string, unknown>) =>
    new Promise<{ cancel?: boolean }>((resolve) => beforeReq(details, resolve));
  assert.equal(
    (
      await checkReq({
        url: "https://127.0.0.1:7420/api",
        webContentsId: 1,
        frame: null,
        referrer: "",
        resourceType: "xhr",
      })
    ).cancel,
    true,
  );
  assert.equal(
    (
      await checkReq({
        url: "https://192.168.1.1/admin",
        webContentsId: 1,
        frame: null,
        referrer: "",
        resourceType: "xhr",
      })
    ).cancel,
    true,
  );
  assert.equal(
    (
      await checkReq({
        url: "http://93.184.216.34/",
        webContentsId: 1,
        frame: null,
        referrer: "",
        resourceType: "image",
      })
    ).cancel,
    true,
  );
  assert.equal(
    (
      await checkReq({
        url: "https://93.184.216.34/",
        webContentsId: 1,
        frame: null,
        referrer: "",
        resourceType: "image",
      })
    ).cancel,
    undefined,
  );
  assert.equal(
    (await checkReq({ url: "https://127.0.0.1:8080/update", referrer: "", resourceType: "other" })).cancel,
    undefined,
    "main-process net.fetch without webContentsId is unaffected",
  );

  let strippedOut: Record<string, string> | undefined;
  beforeSend(
    { url: "https://93.184.216.34/a.js", webContentsId: 1, requestHeaders: { Cookie: "sid=1", Accept: "*/*" } },
    (r) => {
      strippedOut = r.requestHeaders;
    },
  );
  assert.deepEqual(strippedOut, { Accept: "*/*" });

  let strippedIn: Record<string, string[]> | undefined;
  headersRecv(
    {
      url: "https://93.184.216.34/a.js",
      webContentsId: 1,
      responseHeaders: { "Set-Cookie": ["a=1"], "Content-Type": ["text/javascript"] },
    },
    (r) => {
      strippedIn = r.responseHeaders;
    },
  );
  assert.deepEqual(strippedIn, { "Content-Type": ["text/javascript"] });
});
