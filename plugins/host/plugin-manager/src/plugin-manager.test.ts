// Unit & lifecycle integration tests for `@sokami/host-plugin-manager`.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { crc32, gzipSync } from "node:zlib";
import { Context, Service } from "@deepseek-ai/cordis";
import { isSokamiError, SokamiError } from "@sokami/contracts";
import type { ConnectionId } from "@sokami/host-rpc";
import { computeArchiveSha256, extractPluginArchive, parseTarEntries, parseZipEntries } from "./archive.ts";
import {
  buildPluginSources,
  compileDesktopPlugin,
  compileHostPlugin,
  precheckPlugin,
  scopeCssModule,
  stripAnsi,
} from "./compiler.ts";
import { DesktopDeployments } from "./desktop-deployments.ts";
import {
  checkPluginCompatibility,
  diffPermissions,
  isSafeSvg,
  readPluginManifest,
  scanPluginBinaries,
} from "./manifest.ts";
import { type PluginDesktopBundle, PluginErrorCode } from "./protocol.ts";
import { PluginManagerService } from "./service.ts";

function makeTempDir(prefix = "sokami-pm-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Builds a valid stored-mode ZIP buffer for testing archive validation guards. */
function buildZip(
  entries: readonly { name: string; content: Buffer | string; unixMode?: number; badCrc?: boolean }[],
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const data = typeof item.content === "string" ? Buffer.from(item.content, "utf8") : item.content;
    const rawCrc = crc32(data) >>> 0;
    const entryCrc = item.badCrc === true ? (rawCrc ^ 0xdeadbeef) >>> 0 : rawCrc;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(entryCrc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix host OS
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(entryCrc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((item.unixMode ?? 0o100644) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/** Builds a valid USTAR TAR buffer for testing `.tgz` extraction & link/checksum guards. */
function buildTar(
  entries: readonly { name: string; content?: string; typeFlag?: string; linkName?: string }[],
): Buffer {
  const chunks: Buffer[] = [];
  for (const item of entries) {
    const data = Buffer.from(item.content ?? "", "utf8");
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(item.name, "utf8").copy(hdr, 0, 0, 100);
    Buffer.from("0000644\0", "ascii").copy(hdr, 100);
    Buffer.from("0000000\0", "ascii").copy(hdr, 108);
    Buffer.from("0000000\0", "ascii").copy(hdr, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(hdr, 124);
    Buffer.from("00000000000\0", "ascii").copy(hdr, 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = (item.typeFlag ?? "0").charCodeAt(0);
    if (item.linkName !== undefined) {
      Buffer.from(item.linkName, "utf8").copy(hdr, 157, 0, 100);
    }
    Buffer.from("ustar\0", "ascii").copy(hdr, 257);
    Buffer.from("00", "ascii").copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i] ?? 0;
    Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(hdr, 148);
    chunks.push(hdr);
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function writeSamplePlugin(
  dir: string,
  options: {
    id: string;
    version: string;
    helperValue?: string;
    enginesSokami?: string;
    throwOnApply?: boolean;
    syntaxError?: boolean;
    withDesktop?: boolean;
  },
): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: `test-${options.id}`,
        version: options.version,
        type: "module",
        ...(options.enginesSokami !== undefined ? { engines: { sokami: options.enginesSokami } } : {}),
        sokami: {
          manifestVersion: 1,
          id: options.id,
          displayName: `Test ${options.id}`,
          host: "./src/host.ts",
          ...(options.withDesktop === true
            ? { desktop: { entry: "./src/desktop.tsx", styles: ["./src/style.css"] } }
            : {}),
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "src", "helper.ts"),
    options.syntaxError === true
      ? "export const broken = ((("
      : `export enum Mode { Fast = "fast" }\nexport const VALUE = ${JSON.stringify(options.helperValue ?? "v1")};\n`,
  );
  writeFileSync(
    join(dir, "src", "host.ts"),
    `import { Service, type Context } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import { Mode, VALUE } from "./helper";

class DemoService extends Service {
  constructor(ctx: Context) {
    super(ctx, "demoExt");
  }
  getInfo() {
    return {
      value: VALUE,
      mode: Mode.Fast,
      pluginDir: __SOKAMI_PLUGIN_DIR__,
      err: new SokamiError("ext.demo", "sample"),
    };
  }
}

export function apply(ctx: Context): void {
  ${options.throwOnApply === true ? 'throw new Error("apply exploded");' : "new DemoService(ctx);"}
}
`,
  );
  if (options.withDesktop === true) {
    writeFileSync(join(dir, "src", "style.css"), ".global-badge { color: green; }\n");
    writeFileSync(join(dir, "src", "card.module.css"), ".title { font-weight: 600; }\n");
    writeFileSync(
      join(dir, "src", "desktop.tsx"),
      `import styles from "./card.module.css";
export function apply(): void {
  const el = <div className={styles.title}>Hello</div>;
  void el;
}
`,
    );
  }
}

test("manifest validation supports optional permissions, SVG safety, reserved ids, and prerelease SemVer", (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeSamplePlugin(dir, { id: "alpha-ext", version: "1.2.0", enginesSokami: ">=0.1.0" });
  writeFileSync(join(dir, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>');
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { sokami: Record<string, unknown> };
  pkg.sokami.icon = "./icon.svg";
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));

  const parsed = readPluginManifest(dir);
  assert.equal(parsed.id, "alpha-ext");
  assert.deepEqual(parsed.permissions, []);
  assert.ok(parsed.iconDataUrl?.startsWith("data:image/svg+xml;base64,"));
  // In SemVer, `0.2.0-rc.1` satisfies `>=0.1.0` only when `includePrerelease: true` is passed (`0.1.0-rc.1` < `0.1.0`).
  assert.equal(checkPluginCompatibility(parsed, "0.2.0-rc.1").compatible, true);
  assert.equal(checkPluginCompatibility(parsed, "0.1.0-rc.1").compatible, false);
  assert.equal(checkPluginCompatibility({ enginesSokami: ">=2.0.0" }, "0.1.0").compatible, false);
  assert.equal(checkPluginCompatibility({ platforms: ["darwin"] }, "0.1.0", "win32").compatible, false);
  assert.deepEqual(diffPermissions(["ui"], ["ui", "shell", "network"]), ["shell", "network"]);

  // Unsafe SVG icon rejected.
  assert.equal(isSafeSvg("<svg><script>alert(1)</script></svg>"), false);
  assert.equal(isSafeSvg('<svg onload="alert(1)"/>'), false);
  writeFileSync(join(dir, "icon.svg"), "<svg><script>alert(1)</script></svg>");
  assert.throws(
    () => readPluginManifest(dir),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidManifest,
  );

  // Reserved builtin id rejected.
  writeFileSync(join(dir, "icon.svg"), "<svg/>");
  pkg.sokami.id = "sessions";
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  assert.throws(
    () => readPluginManifest(dir),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.reservedId,
  );

  // Binary scanner finds .node/.dll/.exe.
  writeFileSync(join(dir, "bad.node"), "bin");
  assert.deepEqual(scanPluginBinaries(dir, { skipNodeModules: true }), ["bad.node"]);
});

test("archive extractor unpacks .zip and .tgz (with wrapper dir) and blocks traversal, links, bad CRC, and binaries", async (t) => {
  const base = makeTempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const validTar = buildTar([
    { name: "package/package.json", content: '{"name":"x","version":"1.0.0"}' },
    { name: "package/src/host.ts", content: "export function apply() {}" },
  ]);
  const tgzPath = join(base, "demo.tgz");
  writeFileSync(tgzPath, gzipSync(validTar));
  const outTgz = await extractPluginArchive(tgzPath, join(base, "out-tgz"));
  assert.equal(outTgz.fileCount, 2);
  assert.ok(existsSync(join(outTgz.rootDir, "package.json")));

  const validZip = buildZip([
    { name: "repo-main/package.json", content: '{"name":"z","version":"1.0.0"}' },
    { name: "repo-main/src/host.ts", content: "export function apply() {}" },
  ]);
  const zipPath = join(base, "demo.zip");
  writeFileSync(zipPath, validZip);
  const outZip = await extractPluginArchive(zipPath, join(base, "out-zip"));
  assert.equal(outZip.fileCount, 2);
  assert.ok(existsSync(join(outZip.rootDir, "package.json")));

  // Traversal, symlink, hardlink, bad CRC, and pre-bundled binary rejections.
  await assert.rejects(
    () => parseTarEntries(buildTar([{ name: "../escape.txt", content: "x" }])),
    /unsafe path segment/,
  );
  await assert.rejects(
    () => parseTarEntries(buildTar([{ name: "link", typeFlag: "2", linkName: "/etc/passwd" }])),
    /link entry/,
  );
  await assert.rejects(() => parseTarEntries(buildTar([{ name: "hard", typeFlag: "1", linkName: "a" }])), /link entry/);
  await assert.rejects(
    () => parseTarEntries(buildTar([{ name: "native.node", content: "x" }])),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.unsafeBinary,
  );
  await assert.rejects(
    () => parseZipEntries(buildZip([{ name: "../bad.txt", content: "x" }])),
    (err) =>
      isSokamiError(err) &&
      err.code === PluginErrorCode.invalidArchive &&
      /unsafe path segment|invalid relative path/.test(err.message),
  );
  await assert.rejects(
    () => parseZipEntries(buildZip([{ name: "sym", content: "target", unixMode: 0o120777 }])),
    /symbolic link/,
  );
  await assert.rejects(() => parseZipEntries(buildZip([{ name: "a.txt", content: "hi", badCrc: true }])), /CRC-32/);
  await assert.rejects(
    () => parseZipEntries(buildZip([{ name: "evil.dll", content: "mz" }])),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.unsafeBinary,
  );
  await assert.rejects(() => parseZipEntries(buildZip([{ name: "CON.txt", content: "x" }])), /invalid filename/);

  // PostCSS AST CSS Modules scoping: preserves `content: ".foo"`, `url(a.png)`, and `@keyframes` while scoping `.card`.
  const scoped = scopeCssModule(
    `.card { content: ".raw"; background: url(icon.png); }\n@keyframes spin { from { opacity: 0.5; } to { opacity: 1; } }`,
    "demo-ui",
    "card.module.css",
  );
  assert.ok(scoped.classes.card?.startsWith("ext_demo_ui_"));
  assert.ok(scoped.css.includes('content: ".raw"'), "CSS string property must not be corrupted");
  assert.ok(scoped.css.includes("url(icon.png)"), "url() property must not be corrupted");
  assert.ok(scoped.css.includes("@keyframes spin"), "@keyframes must not be corrupted");
});

test("compiler bundles TS enum + TSX + scoped .module.css and reports ANSI-free diagnostics", async (t) => {
  const base = makeTempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const srcDir = join(base, "src-plugin");
  const pluginsDir = join(base, "plugins");
  writeSamplePlugin(srcDir, { id: "ui-demo", version: "0.1.0", withDesktop: true });

  const manifest = readPluginManifest(srcDir);
  // Deliberate type mismatch. Rolldown strips types, so an OK result must not imply type safety.
  writeFileSync(join(srcDir, "src", "host.ts"), "\nexport const sampleDiagnostic: string = 7;\n", { flag: "a" });
  const check = await precheckPlugin(manifest);
  assert.equal(check.ok, true);
  assert.equal(check.typeChecked, false);
  assert.equal(check.mounted, false);

  const hostOut = await compileHostPlugin(pluginsDir, manifest, 1);
  assert.ok(existsSync(hostOut.entryPath));
  assert.ok(readFileSync(hostOut.entryPath, "utf8").includes("__SOKAMI_PLUGIN_DIR__"));

  const deskOut = await compileDesktopPlugin(pluginsDir, manifest, 1);
  assert.ok(deskOut.entryUrl === "sokami://app/plugins/ui-demo/rev-1/desktop.mjs");
  assert.ok(deskOut.cssUrl === "sokami://app/plugins/ui-demo/rev-1/desktop.css");
  const deskJs = readFileSync(deskOut.entryPath, "utf8");
  assert.ok(deskJs.includes("export default function __sokamiPluginFactory(require, module, exports)"));
  const deskCss = readFileSync(deskOut.cssPath as string, "utf8");
  assert.ok(deskCss.includes(".global-badge"));
  assert.match(deskCss, /\.ext_ui_demo_[0-9a-f]{6}_title/);

  // Relative import escaping plugin dir fails precheck cleanly.
  writeFileSync(join(base, "outside.ts"), "export const secret = 1;\n");
  writeFileSync(
    join(srcDir, "src", "host.ts"),
    'import { secret } from "../../outside.ts"; export const apply = () => secret;',
  );
  const bad = await precheckPlugin(readPluginManifest(srcDir));
  assert.equal(bad.ok, false);
  assert.equal(stripAnsi("\x1b[31merr\x1b[0m"), "err");
});

test("PluginManagerService handles singletons, transitive HMR reload, syntax rejection, runtime rollback, update/revert, safe mode, and full data wipe", async (t) => {
  const base = makeTempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const pluginsDir = join(base, "plugins");
  const linkSource = join(base, "dev-plugin");
  const localSource = join(base, "local-plugin");
  writeSamplePlugin(linkSource, { id: "hmr-demo", version: "1.0.0", helperValue: "alpha", withDesktop: true });
  writeSamplePlugin(localSource, { id: "ver-demo", version: "1.0.0", helperValue: "one" });

  // Mini real SQLite + fake settings/credentials trackers for uninstall wipe verification.
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE storage_migration (plugin TEXT PRIMARY KEY, version INTEGER NOT NULL, applied_at INTEGER NOT NULL);
    CREATE TABLE ext_ver_demo_parent (id TEXT PRIMARY KEY);
    CREATE TABLE ext_ver_demo_child (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES ext_ver_demo_parent(id));
    INSERT INTO storage_migration VALUES ('ext.ver-demo', 1, 100);
    INSERT INTO storage_migration VALUES ('sessions', 6, 100);
  `);
  const purgedPrefixes: string[] = [];
  const purgedOwners: string[] = [];
  let bootStableCalls = 0;

  const ctx = new Context();
  const pm = new PluginManagerService(ctx, {
    rootCtx: ctx,
    logger: ctx.logger("plugin-manager"),
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: false,
    notifyChanged: () => {},
    notifyProgress: () => {},
    notifyDesktopSync: () => {},
    notifyBootStable: () => {
      bootStableCalls += 1;
    },
    purgeData: {
      purgeStorage: (pluginId) => {
        const prefix = `ext_${pluginId.replaceAll("-", "_")}_`;
        const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
        let dropped = 0;
        for (const r of rows.filter((x) => x.name.startsWith(prefix)).reverse()) {
          db.exec(`DROP TABLE IF EXISTS "${r.name}"`);
          dropped += 1;
        }
        const del = db.prepare("DELETE FROM storage_migration WHERE plugin = ?").run(`ext.${pluginId}`);
        return { droppedObjects: dropped, removedMigration: Number(del.changes) > 0 };
      },
      deleteSettingsByPrefix: (prefix) => {
        purgedPrefixes.push(prefix);
        return 1;
      },
      purgeCredentialsOwner: async (owner) => {
        purgedOwners.push(owner);
      },
    },
  });
  t.after(async () => {
    await pm.disposeExternalPlugins();
  });

  await pm.bootExternalPlugins();
  assert.equal(bootStableCalls, 1);

  // 1. Install dev-link plugin & verify live singleton identity (`instanceof Service` & `instanceof SokamiError`).
  const installed = await pm.install({ source: { kind: "link", path: linkSource } });
  assert.equal(installed.plugin.state, "active");
  assert.equal(installed.plugin.hostLoaded, true);
  assert.equal(installed.plugin.desktopRev, 1);
  const svc1 = (ctx as unknown as { get(k: string): { getInfo(): { value: string; err: unknown } } }).get("demoExt");
  assert.ok(svc1 instanceof Service, "external Service must share Host Cordis singleton");
  assert.equal(svc1.getInfo().value, "alpha");
  assert.ok(svc1.getInfo().err instanceof SokamiError, "external SokamiError must share Host contracts singleton");

  // 2. Edit transitive helper file & HMR reload -> fresh value without restart.
  writeSamplePlugin(linkSource, { id: "hmr-demo", version: "1.0.1", helperValue: "beta", withDesktop: true });
  const reloaded = await pm.reload("hmr-demo");
  assert.equal(reloaded.hostReloaded, true);
  assert.equal(reloaded.restartRequired, false);
  const svc2 = (ctx as unknown as { get(k: string): { getInfo(): { value: string } } }).get("demoExt");
  assert.equal(svc2.getInfo().value, "beta");

  // 3. Syntax error -> precheck rejects without unloading working `beta` fiber.
  writeSamplePlugin(linkSource, { id: "hmr-demo", version: "1.0.2", syntaxError: true });
  await assert.rejects(
    () => pm.reload("hmr-demo"),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.compileFailed,
  );
  assert.equal(
    (ctx as unknown as { get(k: string): { getInfo(): { value: string } } }).get("demoExt").getInfo().value,
    "beta",
  );

  // 4. Runtime throw inside `apply()` -> fails AND rolls back to `beta` with clean `active` state & v1.0.1 metadata!
  writeSamplePlugin(linkSource, { id: "hmr-demo", version: "1.0.3", throwOnApply: true });
  await assert.rejects(
    () => pm.reload("hmr-demo"),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.loadFailed,
  );
  assert.equal(
    (ctx as unknown as { get(k: string): { getInfo(): { value: string } } }).get("demoExt").getInfo().value,
    "beta",
  );
  const afterRollback = pm.getSummary("hmr-demo");
  assert.equal(afterRollback?.state, "active");
  assert.equal(afterRollback?.version, "1.0.1");

  // Path-traversal `jobId` is rejected before creating any staging directory.
  await assert.rejects(
    () => pm.install({ source: { kind: "link", path: linkSource }, overwrite: true, jobId: "../escape" }),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidSource,
  );

  // 5. Uninstalling dev-link keeps original source folder completely intact.
  await pm.uninstall("hmr-demo");
  assert.equal(existsSync(join(linkSource, "package.json")), true);

  // 6. Managed local plugin: install -> update -> revert -> uninstall with deleteData: true.
  await pm.install({ source: { kind: "local", path: localSource } });
  writeSamplePlugin(localSource, { id: "ver-demo", version: "1.1.0", helperValue: "two" });
  const checkUp = await pm.checkUpdate("ver-demo");
  assert.equal(checkUp.hasUpdate, true);
  assert.equal(checkUp.latestVersion, "1.1.0");
  const updated = await pm.update({ id: "ver-demo" });
  assert.equal(updated.plugin.version, "1.1.0");
  assert.equal(updated.plugin.previousVersion, "1.0.0");

  const reverted = await pm.revert("ver-demo");
  assert.equal(reverted.plugin.version, "1.0.0");

  const wiped = await pm.uninstall("ver-demo", { deleteData: true });
  assert.equal(wiped.deletedData, true);
  assert.deepEqual(purgedPrefixes, ["ext.ver-demo.", "view.ext.ver-demo."]);
  assert.deepEqual(purgedOwners, ["ext.ver-demo"]);
  const remainingMigrations = (db.prepare("SELECT plugin FROM storage_migration").all() as { plugin: string }[]).map(
    (r) => r.plugin,
  );
  assert.deepEqual(remainingMigrations, ["sessions"]);

  // 7. Incompatible plugin blocked unless exempted with `acceptRisk: true`.
  const incompatDir = join(base, "incompat");
  writeSamplePlugin(incompatDir, { id: "future-ext", version: "2.0.0", enginesSokami: ">=9.0.0" });
  await assert.rejects(
    () => pm.install({ source: { kind: "local", path: incompatDir } }),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.incompatible,
  );
  const exemptInstall = await pm.install({ source: { kind: "local", path: incompatDir }, acceptRisk: true });
  assert.equal(exemptInstall.plugin.compatibilityExempt, true);
  assert.equal(exemptInstall.plugin.state, "active");

  // 8. Safe-mode boot keeps enabled plugins unloaded and reports `state: "safe_mode"`.
  const safeCtx = new Context();
  const safePm = new PluginManagerService(safeCtx, {
    rootCtx: safeCtx,
    logger: safeCtx.logger("pm-safe"),
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: true,
    safeModeReason: "crash_guard",
    notifyChanged: () => {},
    notifyProgress: () => {},
    notifyDesktopSync: () => {},
    notifyBootStable: () => {},
    purgeData: {
      purgeStorage: () => ({ droppedObjects: 0, removedMigration: false }),
      deleteSettingsByPrefix: () => 0,
      purgeCredentialsOwner: async () => {},
    },
  });
  await safePm.bootExternalPlugins();
  const safeList = safePm.list();
  assert.equal(safeList.safeMode, true);
  assert.equal(safeList.safeModeReason, "crash_guard");
  assert.equal(safeList.plugins[0]?.state, "safe_mode");
  assert.equal(safeList.plugins[0]?.hostLoaded, false);
  await safePm.disposeExternalPlugins();
});

test("watcher ignores only paths relative to plugin root & cross-side desktop HMR failure rolls back cleanly", async (t) => {
  const { shouldIgnorePluginWatchPath } = await import("./watcher.ts");
  // Ancestor `/dist/` or `/out/` directory MUST NOT suppress watching a linked plugin inside it!
  assert.equal(shouldIgnorePluginWatchPath("D:/dist/my-plugin", "D:/dist/my-plugin/src/host.ts"), false);
  assert.equal(shouldIgnorePluginWatchPath("D:/dist/my-plugin", "D:/dist/my-plugin/dist/out.js"), true);
  assert.equal(shouldIgnorePluginWatchPath("D:/out/my-plugin", "D:/out/my-plugin/node_modules/pkg/index.js"), true);

  // One window succeeds and one fails. The replacement deployment carries the old code at a higher epoch.
  const base = mkdtempSync(join(tmpdir(), "sokami-pm-rollback-"));
  const pluginsDir = join(base, "plugins");
  const linkSource = join(base, "rollback-plugin");
  t.after(() => rmSync(base, { recursive: true, force: true }));

  writeSamplePlugin(linkSource, { id: "rb-demo", version: "1.0.0", helperValue: "v1", withDesktop: true });
  const ctx = new Context();
  let loaded = Promise.withResolvers<PluginDesktopBundle>();
  let audience: readonly ConnectionId[] | undefined;

  const pm = new PluginManagerService(ctx, {
    rootCtx: ctx,
    logger: ctx.logger("pm-rb"),
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: false,
    notifyChanged: () => {},
    notifyProgress: () => {},
    notifyDesktopSync: (ev, windows) => {
      if (ev.action === "load") {
        audience = windows;
        loaded.resolve(ev.bundle);
      }
    },
    notifyBootStable: () => {},
    purgeData: {
      purgeStorage: () => ({ droppedObjects: 0, removedMigration: false }),
      deleteSettingsByPrefix: () => 0,
      purgeCredentialsOwner: async () => {},
    },
  });
  t.after(async () => {
    await pm.disposeExternalPlugins();
  });

  await pm.bootExternalPlugins();
  const installed = await pm.install({ source: { kind: "local", path: linkSource } });
  const id = "rb-demo";
  const first = "first" as ConnectionId,
    second = "second" as ConnectionId,
    late = "late" as ConnectionId;
  const initial = pm.getDesktopManifest(first).bundles[0];
  assert.ok(initial);
  pm.getDesktopManifest(second);
  const acknowledge = (connection: ConnectionId, bundle: PluginDesktopBundle, ok = true) => {
    pm.reportDesktop(connection, {
      id,
      rev: bundle.rev,
      deployment: bundle.deployment,
      ok,
      ...(!ok ? { error: "Renderer blew up" } : {}),
    });
  };
  acknowledge(first, initial);
  assert.equal(pm.getSummary(id)?.desktopLoaded, false);
  assert.equal(pm.getSummary(id)?.state, "deploying");
  acknowledge(second, initial);
  assert.equal(pm.getSummary(id)?.desktopLoaded, true);
  const rev1 = initial.rev;
  writeSamplePlugin(installed.plugin.installDir, { id, version: "2.0.0", helperValue: "v2", withDesktop: true });
  loaded = Promise.withResolvers<PluginDesktopBundle>();
  const failed = assert.rejects(pm.reload(id), /Renderer blew up/);
  const candidate = await loaded.promise;
  assert.deepEqual(audience, [first, second]);
  assert.ok(candidate.rev > initial.rev);
  acknowledge(first, candidate);
  assert.equal(pm.getSummary(id)?.pendingDeployment?.confirmed, 1);
  assert.equal(pm.getSummary(id)?.version, "1.0.0");
  assert.equal(pm.getDesktopManifest(late).bundles[0]?.rev, initial.rev);
  acknowledge(late, candidate);
  assert.equal(pm.getSummary(id)?.pendingDeployment?.confirmed, 1);
  loaded = Promise.withResolvers<PluginDesktopBundle>();
  acknowledge(second, candidate, false);
  const rollback = await loaded.promise;
  assert.equal(rollback.rev, initial.rev);
  assert.ok(rollback.deployment > candidate.deployment);
  acknowledge(first, rollback);
  acknowledge(second, rollback);
  acknowledge(late, rollback);
  await failed;
  acknowledge(first, candidate, false);
  const restored = pm.getSummary("rb-demo");
  assert.equal(restored?.version, "1.0.0");
  assert.equal(restored?.desktopRev, rev1);
  assert.equal(restored?.desktopLoaded, true);
  assert.equal(restored?.state, "active");
  assert.equal(
    (ctx as unknown as { get(k: string): { getInfo(): { value: string } } }).get("demoExt").getInfo().value,
    "v1",
  );
  assert.equal(restored?.desktopConfirmed, 3);
  loaded = Promise.withResolvers<PluginDesktopBundle>();
  const next = pm.reload(id);
  const accepted = await loaded.promise;
  acknowledge(first, accepted);
  acknowledge(second, accepted);
  assert.equal(pm.getDesktopManifest().bundles[0]?.rev, initial.rev);
  acknowledge(late, accepted);
  const updated = await next;
  assert.equal(updated.plugin.version, "2.0.0");
  assert.equal(updated.plugin.desktopConfirmed, 3);
  assert.equal(updated.plugin.desktopLoaded, true);
});

test("desktop deployment rejects missing and disconnected participants", async () => {
  const desktop = new DesktopDeployments();
  const window = "A" as ConnectionId;
  desktop.join(window);
  await assert.rejects(
    desktop.confirm("x", 1, desktop.next(), desktop.capture(), () => {}, 5),
    /timed out/,
  );
  await assert.rejects(
    desktop.confirm("x", 2, desktop.next(), desktop.capture(), () => desktop.leave(window)),
    /disconnected/,
  );
  assert.equal(desktop.capture().size, 0);
});

test("F-P1-01: routes.json is atomically published before desktopBundles exposes a plugin on cold boot", async (t) => {
  const root = makeTempDir("sokami-pm-f-p1-01-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pluginsDir = join(root, "plugins");
  const srcRoot = join(root, "sources");
  mkdirSync(pluginsDir, { recursive: true });
  const p1Dir = join(srcRoot, "alpha-demo");
  const p2Dir = join(srcRoot, "beta-demo");
  writeSamplePlugin(p1Dir, { id: "alpha-demo", version: "1.0.0", helperValue: "a", withDesktop: true });
  writeSamplePlugin(p2Dir, { id: "beta-demo", version: "1.0.0", helperValue: "b", withDesktop: true });

  const noopPurge = {
    purgeStorage: () => ({ droppedObjects: 0, removedMigration: false }),
    deleteSettingsByPrefix: () => 0,
    purgeCredentialsOwner: async () => {},
  };

  const ctx1 = new Context();
  const pm1 = new PluginManagerService(ctx1, {
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: false,
    rootCtx: ctx1,
    logger: ctx1.logger,
    notifyChanged: () => {},
    notifyProgress: () => {},
    notifyDesktopSync: () => {},
    notifyBootStable: () => {},
    purgeData: noopPurge,
  });
  await pm1.bootExternalPlugins();
  await pm1.install({ source: { kind: "link", path: p1Dir } });
  await pm1.install({ source: { kind: "link", path: p2Dir } });
  await pm1.disposeExternalPlugins();

  // Delete routes.json to simulate cold start before boot loop finishes.
  const routesPath = join(pluginsDir, ".compiled", "routes.json");
  rmSync(routesPath, { force: true });

  const ctx2 = new Context();
  let pm2: PluginManagerService | undefined;
  let checkedDuringSecondPlugin = false;
  pm2 = new PluginManagerService(ctx2, {
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: false,
    rootCtx: ctx2,
    logger: ctx2.logger,
    compile: async ({ directory }) => {
      const manifest = readPluginManifest(directory);
      if (manifest.id === "beta-demo" && pm2 !== undefined) {
        const alphaBundle = pm2.getDesktopManifest().bundles.find((b) => b.id === "alpha-demo");
        assert.ok(alphaBundle !== undefined, "alpha-demo bundle should already be present in manifest");
        assert.equal(existsSync(routesPath), true, "routes.json MUST already exist before boot loop completes");
        const routes = JSON.parse(readFileSync(routesPath, "utf8")) as Record<string, { activeRev?: number }>;
        assert.equal(
          routes["alpha-demo"]?.activeRev,
          alphaBundle.rev,
          "routes.json activeRev must match desktopBundles before bundle is exposed",
        );
        checkedDuringSecondPlugin = true;
      }
      return buildPluginSources(manifest);
    },
    notifyChanged: () => {},
    notifyProgress: () => {},
    notifyDesktopSync: () => {},
    notifyBootStable: () => {},
    purgeData: noopPurge,
  });
  await pm2.bootExternalPlugins();
  assert.equal(checkedDuringSecondPlugin, true);
  await pm2.disposeExternalPlugins();
});

test("F-P1-56: extractPluginArchive verifies expectedSha256 in constant time and rejects tampered archives", async (t) => {
  const base = makeTempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const zipPath = join(base, "demo.zip");
  writeFileSync(
    zipPath,
    buildZip([{ name: "package.json", content: JSON.stringify({ name: "demo", version: "1.0.0" }) }]),
  );
  const actualSha = await computeArchiveSha256(zipPath);
  assert.match(actualSha, /^[0-9a-f]{64}$/);

  const ok = await extractPluginArchive(zipPath, join(base, "ok"), { expectedSha256: actualSha });
  assert.equal(ok.sha256, actualSha);

  await assert.rejects(
    () => extractPluginArchive(zipPath, join(base, "bad"), { expectedSha256: "0".repeat(64) }),
    /SHA-256 checksum mismatch/,
  );
});
