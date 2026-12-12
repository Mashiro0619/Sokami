// Tests for DSH-grade `allowBuilds` YAML validation, Codex-hardened Git cloning/pinning/update, and Agent self-authoring tools.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import { isSokamiError, newId } from "@sokami/contracts";
import { findExecutableOnPath } from "@sokami/process-tree";
import { buildPluginAgentTools } from "./agent-tools.ts";
import {
  parsePnpmIgnoredBuildScripts,
  readSafeAllowBuilds,
  scanNpmLifecycleScripts,
  validateBuildPackageKey,
  validatePendingBuildApprovals,
  writePnpmAllowBuilds,
} from "./build-approval.ts";
import {
  assertSafePluginPackageForInstall,
  buildGitEnv,
  checkInstalledSizeCaps,
  createExternalInstallDriver,
  gitHardeningArgs,
  SCRUBBED_GIT_ENV_KEYS,
  validateGitRef,
  validateGitUrl,
} from "./installer.ts";
import { PluginErrorCode } from "./protocol.ts";
import { PluginManagerService } from "./service.ts";

function tempDir(prefix = "sokami-m12-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("build-approval rejects YAML anchors, aliases, wildcards, credentialed Git URLs, and stale approvals", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Valid keys
  assert.equal(validateBuildPackageKey("esbuild"), "esbuild");
  assert.equal(validateBuildPackageKey("@scope/native@1.2.3"), "@scope/native@1.2.3");

  // Wildcards, control chars, whitespace, credentialed URLs rejected
  for (const bad of [
    "*",
    "es*",
    "foo?",
    " esbuild",
    "bad\0key",
    "https://user:pass@github.com/a/b",
    "pkg@git+https://tok@github.com/a/b",
  ]) {
    assert.throws(
      () => validateBuildPackageKey(bad),
      (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidBuildApproval,
      bad,
    );
  }

  // YAML anchors & aliases rejected
  assert.throws(
    () => readSafeAllowBuilds("base: &a\n  esbuild: true\nallowBuilds: *a\n"),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidBuildApproval,
  );
  assert.throws(
    () => readSafeAllowBuilds("allowBuilds:\n  esbuild: 'yes'\n"),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidBuildApproval,
  );
  assert.throws(
    () => readSafeAllowBuilds("allowBuilds:\n  'es*': true\n"),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidBuildApproval,
  );

  // Disallowed sibling keys, YAML `<<` merge keys, and explicit tags are strictly rejected.
  for (const badYaml of [
    "dangerouslyAllowAllBuilds: true\n",
    "<<: { dangerouslyAllowAllBuilds: true }\n",
    "saveExact: true\n",
    "packages:\n  - '../..'\n",
    "allowBuilds: !custom\n  esbuild: true\n",
  ]) {
    assert.throws(
      () => readSafeAllowBuilds(badYaml),
      (err) => isSokamiError(err) && err.code === PluginErrorCode.invalidBuildApproval,
      badYaml,
    );
  }

  // `replaceUntrusted: true` replaces untrusted YAML with minimal anchored `packages: ["."]` + sorted `allowBuilds`.
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "dangerouslyAllowAllBuilds: true\n");
  writePnpmAllowBuilds(dir, ["sharp"], ["esbuild", "@scope/native"], { replaceUntrusted: true });
  const text = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8");
  assert.ok(!text.includes("dangerouslyAllowAllBuilds"));
  assert.deepEqual(
    { ...readSafeAllowBuilds(text) },
    {
      "@scope/native": false,
      esbuild: false,
      sharp: true,
    },
  );

  // `assertSafePluginPackageForInstall` blocks `.pnpmfile.cjs`, `.npmrc`, `package.json#pnpm`, and root lifecycle scripts.
  const pkgCheckDir = join(dir, "unsafe-pkg");
  mkdirSync(pkgCheckDir, { recursive: true });
  writeFileSync(join(pkgCheckDir, "package.json"), JSON.stringify({ name: "ok", version: "1.0.0" }));
  assertSafePluginPackageForInstall(pkgCheckDir);
  writeFileSync(join(pkgCheckDir, ".npmrc"), "script-shell=evil\n");
  assert.throws(() => assertSafePluginPackageForInstall(pkgCheckDir), /\.npmrc/);
  rmSync(join(pkgCheckDir, ".npmrc"));
  writeFileSync(join(pkgCheckDir, ".pnpmfile.cjs"), "module.exports = {};\n");
  assert.throws(() => assertSafePluginPackageForInstall(pkgCheckDir), /\.pnpmfile\.cjs/);
  rmSync(join(pkgCheckDir, ".pnpmfile.cjs"));
  writeFileSync(
    join(pkgCheckDir, "package.json"),
    JSON.stringify({ name: "bad", version: "1.0.0", scripts: { postinstall: "calc.exe" } }),
  );
  assert.throws(() => assertSafePluginPackageForInstall(pkgCheckDir), /scripts\.postinstall/);
  writeFileSync(
    join(pkgCheckDir, "package.json"),
    JSON.stringify({ name: "bad", version: "1.0.0", pnpm: { dangerouslyAllowAllBuilds: true } }),
  );
  assert.throws(() => assertSafePluginPackageForInstall(pkgCheckDir), /pnpm\.dangerouslyAllowAllBuilds/);

  // Output parsing for pnpm v10/v12 single-line, boxen-boxed, wrapped, bullet, and `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`.
  const sampleOut = [
    "│   Ignored build scripts: esbuild, @scope/pkg@1.0.0.   │",
    'WARN  Ignored build scripts: better-sqlite3. Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.',
    'ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED The git-hosted package "git-pkg@2.0.0" needs to execute build scripts but is not in the "onlyBuiltDependencies" allowlist.',
    "Warning: Ignored build scripts:",
    "  - sharp",
  ].join("\n");
  assert.deepEqual(parsePnpmIgnoredBuildScripts(sampleOut), [
    "@scope/pkg@1.0.0",
    "better-sqlite3",
    "esbuild",
    "git-pkg@2.0.0",
    "sharp",
  ]);

  // External tampering of `pnpm-workspace.yaml` (`sharp: true` unrecorded in `approvedBuilds`) is rejected.
  assert.throws(
    () =>
      validatePendingBuildApprovals({
        pluginDir: dir,
        pendingBuilds: ["esbuild"],
        approvedBuilds: ["node-pty"],
        requestedPackages: ["esbuild"],
      }),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.staleApproval,
  );
  // Stale approval (requesting a package not in pendingBuilds) rejected
  assert.throws(
    () =>
      validatePendingBuildApprovals({
        pluginDir: dir,
        pendingBuilds: ["esbuild"],
        approvedBuilds: ["sharp"],
        requestedPackages: ["other-pkg"],
      }),
    (err) => isSokamiError(err) && err.code === PluginErrorCode.staleApproval,
  );
  assert.deepEqual(
    validatePendingBuildApprovals({
      pluginDir: dir,
      pendingBuilds: ["esbuild", "other-pkg"],
      approvedBuilds: ["node-pty", "sharp"],
      requestedPackages: ["esbuild"],
    }),
    ["esbuild", "node-pty", "sharp"],
  );

  // npm lifecycle script scanner finds top-level, scoped, and nested scripts
  mkdirSync(join(dir, "node_modules", "plain"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "has-post"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "@org", "native-pkg"), { recursive: true });
  writeFileSync(
    join(dir, "node_modules", "plain", "package.json"),
    JSON.stringify({ name: "plain", scripts: { test: "echo" } }),
  );
  writeFileSync(
    join(dir, "node_modules", "has-post", "package.json"),
    JSON.stringify({ name: "has-post", scripts: { postinstall: "node x.js" } }),
  );
  writeFileSync(
    join(dir, "node_modules", "@org", "native-pkg", "package.json"),
    JSON.stringify({ name: "@org/native-pkg", scripts: { install: "prebuild" } }),
  );
  assert.deepEqual(scanNpmLifecycleScripts(dir), ["@org/native-pkg", "has-post"]);
});

test("Git URL/ref validation, 18-var GIT_* env scrub, proxy application, and size caps enforce Codex policy", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(validateGitUrl("https://github.com/org/repo.git"), "https://github.com/org/repo.git");
  assert.equal(validateGitUrl("git@github.com:org/repo.git"), "git@github.com:org/repo.git");
  assert.equal(validateGitUrl("ssh://git@github.com/org/repo.git"), "ssh://git@github.com/org/repo.git");
  assert.equal(validateGitUrl("file:///D:/repos/demo.git"), "file:///D:/repos/demo.git");
  for (const bad of [
    "ext::sh -c calc",
    "--upload-pack=evil",
    "https://user:pass@github.com/org/repo.git",
    "http://user@example.com/repo.git",
    "ssh://user:secret@example.com/repo.git",
    "ssh://user@-oProxyCommand=evil/repo.git",
    "user@-oProxyCommand=evil:repo.git",
    "https://example.com/\r\nrepo.git",
    "ftp://example.com/repo.git",
  ]) {
    assert.throws(() => validateGitUrl(bad), bad);
  }
  assert.equal(validateGitRef("main"), "main");
  assert.equal(validateGitRef("v1.2.3"), "v1.2.3");
  for (const bad of ["-evil", "a..b", "foo bar", "feat/*", "bad~1"]) {
    assert.throws(() => validateGitRef(bad), bad);
  }

  // All 25+ GIT_* / SSH_* vars + GIT_CONFIG_KEY_0 must be stripped (GIT_SSH_COMMAND & GIT_ALLOW_PROTOCOL overwritten safely).
  assert.ok(SCRUBBED_GIT_ENV_KEYS.size >= 25);
  const polluted: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HTTP_PROXY: "http://old-proxy:8080",
    GIT_CONFIG_KEY_0: "core.sshCommand",
    GIT_CONFIG_VALUE_0: "evil",
  };
  for (const key of SCRUBBED_GIT_ENV_KEYS) polluted[key] = "polluted";

  const directEnv = buildGitEnv(polluted, { mode: "direct" });
  for (const key of SCRUBBED_GIT_ENV_KEYS) {
    assert.notEqual(directEnv[key], "polluted", `${key} must not leak polluted value`);
  }
  assert.equal(directEnv.GIT_CONFIG_KEY_0, undefined);
  assert.equal(directEnv.GIT_TERMINAL_PROMPT, "0");
  assert.equal(directEnv.GIT_ALLOW_PROTOCOL, "https:http:ssh:file");
  assert.ok(directEnv.GIT_SSH_COMMAND?.includes("BatchMode=yes"));
  assert.equal(directEnv.HTTP_PROXY, undefined);

  const customEnv = buildGitEnv(polluted, { mode: "custom", url: "http://127.0.0.1:7890" });
  assert.equal(customEnv.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(customEnv.ALL_PROXY, "http://127.0.0.1:7890");

  assert.ok(gitHardeningArgs("win32").includes("core.hooksPath=NUL"));
  assert.ok(gitHardeningArgs("linux").includes("core.hooksPath=/dev/null"));
  assert.ok(gitHardeningArgs("win32").includes("protocol.ext.allow=never"));

  writeFileSync(join(dir, "a.bin"), Buffer.alloc(128));
  writeFileSync(join(dir, "b.bin"), Buffer.alloc(128));
  assert.throws(() => checkInstalledSizeCaps(dir, { maxFiles: 1 }), /file count/);
  assert.throws(() => checkInstalledSizeCaps(dir, { maxBytes: 200 }), /maximum size/);
});

test("Git plugin install pins 40-char commit SHA, supports subdir, checks updates, updates, and reverts", async (t) => {
  const gitBin = findExecutableOnPath("git");
  if (gitBin === null) {
    t.skip("git not installed on PATH");
    return;
  }
  const base = tempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const bareRepo = join(base, "remote.git");
  const workRepo = join(base, "work");
  const pluginsDir = join(base, "plugins");
  mkdirSync(bareRepo, { recursive: true });
  mkdirSync(workRepo, { recursive: true });

  const git = (cwd: string, args: string[]): string =>
    execFileSync(gitBin, args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();

  git(bareRepo, ["init", "--bare", "--initial-branch=main"]);
  git(workRepo, ["init", "--initial-branch=main"]);
  git(workRepo, ["remote", "add", "origin", bareRepo]);

  const writeCommit = (version: string, reply: string): string => {
    const sub = join(workRepo, "ext", "git-hello");
    mkdirSync(join(sub, "src"), { recursive: true });
    writeFileSync(
      join(sub, "package.json"),
      JSON.stringify({
        name: "git-hello",
        version,
        type: "module",
        sokami: { manifestVersion: 1, id: "git-hello", displayName: "Git Hello", host: "./src/host.ts" },
      }),
    );
    writeFileSync(
      join(sub, "src", "host.ts"),
      `import { Service, type Context } from "@deepseek-ai/cordis";
class S extends Service { constructor(ctx: Context) { super(ctx, "gitHello"); } value() { return ${JSON.stringify(reply)}; } }
export function apply(ctx: Context) { new S(ctx); }`,
    );
    git(workRepo, ["add", "."]);
    git(workRepo, ["commit", "-m", `release ${version}`]);
    git(workRepo, ["push", "origin", "main"]);
    return git(workRepo, ["rev-parse", "HEAD"]);
  };

  const sha1 = writeCommit("1.0.0", "first");
  const remoteUrl = pathToFileURL(bareRepo).href;

  const ctx = new Context();
  const driver = createExternalInstallDriver({ pluginsDir, gitProbeTimeoutMs: 10_000 });
  const pm = new PluginManagerService(ctx, {
    rootCtx: ctx,
    logger: ctx.logger("pm"),
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: false,
    notifyChanged: () => {},
    notifyProgress: () => {},
    notifyDesktopSync: () => {},
    notifyBootStable: () => {},
    purgeData: {
      purgeStorage: () => ({ droppedObjects: 0, removedMigration: false }),
      deleteSettingsByPrefix: () => 0,
      purgeCredentialsOwner: async () => {},
    },
    installDriver: driver,
  });
  t.after(async () => {
    await pm.disposeExternalPlugins();
  });

  await pm.bootExternalPlugins();
  const installed = await pm.install({
    source: { kind: "git", url: remoteUrl, ref: "main", subdir: "ext/git-hello" },
  });
  assert.equal(installed.plugin.source.kind, "git");
  assert.equal(installed.plugin.source.commit, sha1);
  assert.equal((ctx as unknown as { get(k: string): { value(): string } }).get("gitHello").value(), "first");

  // Push commit v2 -> checkUpdate detects new 40-char SHA -> update hot-reloads -> revert restores v1.
  const sha2 = writeCommit("1.1.0", "second");
  const check = await pm.checkUpdate("git-hello");
  assert.equal(check.hasUpdate, true);
  assert.equal(check.latestCommit, sha2);

  const updated = await pm.update({ id: "git-hello" });
  assert.equal(updated.plugin.version, "1.1.0");
  assert.equal(updated.plugin.source.kind === "git" ? updated.plugin.source.commit : "", sha2);
  assert.equal((ctx as unknown as { get(k: string): { value(): string } }).get("gitHello").value(), "second");

  const reverted = await pm.revert("git-hello");
  assert.equal(reverted.plugin.version, "1.0.0");
  assert.equal((ctx as unknown as { get(k: string): { value(): string } }).get("gitHello").value(), "first");
});

test("Agent self-authoring tools enforce forceAsk on every mutating action and run precheck cleanly", async (t) => {
  const base = tempDir();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const pluginsDir = join(base, "plugins");
  const ctx = new Context();
  const pm = new PluginManagerService(ctx, {
    rootCtx: ctx,
    logger: ctx.logger("pm"),
    pluginsDir,
    appVersion: "0.1.0",
    safeMode: false,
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
  t.after(async () => {
    await pm.disposeExternalPlugins();
  });
  await pm.bootExternalPlugins();

  const tools = new Map(buildPluginAgentTools(pm).map((tool) => [tool.name, tool]));
  assert.equal(tools.size, 2);

  // Read-only `plugin_inspect` actions (`list`, `inspect` local, `precheck`) must NOT forceAsk; remote `git` inspect MUST forceAsk.
  assert.equal(tools.get("plugin_inspect")?.describeTarget?.({ action: "list" }, base).forceAsk, undefined);
  assert.equal(
    tools.get("plugin_inspect")?.describeTarget?.({ action: "inspect", kind: "local", path: base }, base).forceAsk,
    undefined,
  );
  assert.equal(
    tools.get("plugin_inspect")?.describeTarget?.({ action: "precheck", id: "my-tool" }, base).forceAsk,
    undefined,
  );
  assert.equal(
    tools
      .get("plugin_inspect")
      ?.describeTarget?.({ action: "inspect", kind: "git", url: "https://github.com/a/b" }, base).forceAsk,
    true,
  );

  // Every mutating `plugin_manage` action MUST declare `category: "write"` and `forceAsk: true`.
  const manageDef = tools.get("plugin_manage");
  assert.ok(manageDef !== undefined);
  assert.equal(manageDef.category, "write");
  const mutatingCases: Array<{ action: string; [key: string]: string | boolean | string[] }> = [
    { action: "scaffold", id: "my-tool", displayName: "My Tool" },
    { action: "reload", id: "my-tool", changeSummary: "fix greeting" },
    { action: "set_enabled", id: "my-tool", enabled: false },
    { action: "install", kind: "link", path: base },
    { action: "uninstall", id: "my-tool", deleteData: true },
    { action: "approve_builds", id: "my-tool", packages: ["esbuild"] },
    { action: "sync_types" },
  ];
  for (const args of mutatingCases) {
    const described: { kind: string; forceAsk?: boolean; forceAskReason?: string } | undefined =
      manageDef.describeTarget?.(args, base);
    assert.equal(described?.kind, "meta", args.action);
    assert.equal(described?.forceAsk, true, `${args.action} must set forceAsk: true`);
    assert.ok((described?.forceAskReason?.length ?? 0) > 0, `${args.action} must explain risk in forceAskReason`);
  }

  const fakeExecCtx = {
    sessionId: newId("ses"),
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "c1",
    cwd: base,
    workspaceRoot: base,
    sokamiDataRoot: base,
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };

  // Scaffold host-only plugin without linking, then link via plugin_manage -> precheck -> break syntax -> verify nextStep.
  const scaffRes = await manageDef.execute(
    { action: "scaffold", id: "ai-helper", displayName: "AI Helper", target: "host", template: "tool" },
    fakeExecCtx,
  );
  assert.equal(scaffRes?.isError, false);
  const scaffDir = join(pluginsDir, "workspace", "ai-helper");
  const scaffHostSrc = readFileSync(join(scaffDir, "src", "host.ts"), "utf8");
  assert.ok(scaffHostSrc.includes("@sokami/plugin-sdk/host"), "scaffold must use official @sokami/plugin-sdk/host");
  // Simplify scaffold host.ts so it doesn't require ctx.rpc in this minimal unit test context.
  writeFileSync(join(scaffDir, "src", "host.ts"), "export function apply() {}\n");

  const instRes = await manageDef.execute({ action: "install", kind: "link", path: scaffDir }, fakeExecCtx);
  assert.equal(instRes?.isError, false);

  const preOk = await tools.get("plugin_inspect")?.execute({ action: "precheck", id: "ai-helper" }, fakeExecCtx);
  assert.equal(preOk?.isError, false);

  writeFileSync(join(scaffDir, "src", "host.ts"), "export const nope = (((");
  const preFail = await manageDef.execute({ action: "reload", id: "ai-helper" }, fakeExecCtx);
  assert.ok(preFail !== undefined);
  assert.equal(preFail.isError, true);
  const body = JSON.parse((preFail.content[0] as { text: string }).text) as { code: string; nextStep: string };
  assert.equal(body.code, PluginErrorCode.compileFailed);
  assert.ok(body.nextStep.includes("precheck"));
});
