// On-demand `pnpm`/`npm` dependency installer and Codex-grade Git plugin fetcher with exclusive locks,
// Win32 Job Objects, 18-var GIT_* env scrubbing, proxy inheritance, idle timeout, and size/file caps.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SokamiError } from "@sokami/contracts";
import {
  attachProcessTreeGuard,
  buildSafePathEnv,
  findExecutableOnPath,
  resolveSafeSubprocessLaunch,
  scrubbedChildEnv,
} from "@sokami/process-tree";
import {
  createWindowsProxyReader,
  type EffectiveProxy,
  resolveProxyEnvVars,
  type WindowsProxySettings,
} from "@sokami/safe-net";
import { isWithinPath } from "@sokami/text-io";
import {
  FORBIDDEN_PNPM_CONFIG_KEYS,
  LIFECYCLE_SCRIPT_KEYS,
  parsePnpmIgnoredBuildScripts,
  scanNpmLifecycleScripts,
  validateBuildPackageKey,
  validatePendingBuildApprovals,
  writePnpmAllowBuilds,
} from "./build-approval.ts";
import { stripAnsi } from "./compiler.ts";
import { scanPluginBinaries } from "./manifest.ts";
import { PluginErrorCode } from "./protocol.ts";
import { copyPluginTreeSafe } from "./registry.ts";
import type { DependencyInstallResult, ExternalInstallDriver, GitFetchResult } from "./service.ts";

/** Subprocess idle timeout (10 minutes without stdout/stderr activity). */
export const INSTALL_IDLE_TIMEOUT_MS = 600_000;
/** Hard wall-clock ceiling for a single install/fetch subprocess (20 minutes). */
export const INSTALL_WALL_TIMEOUT_MS = 1_200_000;
/** Git remote connectivity check timeout (`git ls-remote`, 5 seconds). */
export const GIT_CONNECTIVITY_TIMEOUT_MS = 5_000;
/** Post-install disk cap per external plugin (500 MiB). */
export const MAX_INSTALLED_PLUGIN_BYTES = 500 * 1024 * 1024;
/** Post-install file count cap per external plugin (20,000 files). */
export const MAX_INSTALLED_PLUGIN_FILES = 20_000;

/** 25+ `GIT_*` / `SSH_*` environment variables stripped to prevent repo/config/hook hijacking (Codex policy). */
export const SCRUBBED_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TEMPLATE_DIR",
  "GIT_EXEC_PATH",
  "GIT_ASKPASS",
  "GIT_CREDENTIAL_HELPER",
  "GIT_EXTERNAL_DIFF",
  "GIT_PROXY_COMMAND",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_SSL_NO_VERIFY",
  "GIT_UPLOAD_PACK",
  "GIT_EDITOR",
  "GIT_PAGER",
  "GIT_SEQUENCE_EDITOR",
  "GIT_ALLOW_PROTOCOL",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
]);

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
/** Rejects hostnames starting with `-` (e.g. `user@-oProxyCommand=...:repo.git`). */
const SAFE_SSH_SHORTHAND_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9][a-zA-Z0-9.-]*:[a-zA-Z0-9._/@-]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters inside Git URLs and refs.
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars and whitespace in git refs.
const BAD_GIT_REF_RE = /[\s\x00-\x1f\x7f~^:?*[\\]/;
const PROXY_ENV_KEYS_UPPER = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NPM_CONFIG_PROXY",
  "NPM_CONFIG_HTTPS_PROXY",
]);
const UNTRUSTED_PM_FILES = [".pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.js", ".npmrc"] as const;

export interface ProxyConfig {
  readonly mode: "system" | "direct" | "custom";
  readonly url?: string | undefined;
  readonly noProxy?: string | undefined;
}

export interface InstallerOptions {
  readonly pluginsDir: string;
  readonly getProxy?: () => ProxyConfig;
  readonly logger?: { warn(msg: string, fields?: Record<string, unknown>): void };
  /** Optional connectivity check timeout override for tests. */
  readonly gitProbeTimeoutMs?: number;
  /** Optional idle timeout override for tests. */
  readonly idleTimeoutMs?: number;
}

/** Validates a Git remote URL: blocks `ext::`, credentials in HTTP(S)/SSH URLs, NUL, and leading `-` option injection. */
export function validateGitUrl(rawUrl: string): string {
  const url = rawUrl.trim();
  if (url === "" || url.length > 2048 || CONTROL_CHAR_RE.test(url) || url.startsWith("-")) {
    throw new SokamiError(PluginErrorCode.invalidSource, `invalid Git repository URL: "${rawUrl}"`);
  }
  if (/^ext::/i.test(url)) {
    throw new SokamiError(PluginErrorCode.invalidSource, "Git ext:: transport protocol is forbidden");
  }
  if (SAFE_SSH_SHORTHAND_RE.test(url)) {
    return url;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SokamiError(PluginErrorCode.invalidSource, `invalid Git repository URL: "${rawUrl}"`);
  }
  const allowedProtocols = new Set(["https:", "http:", "ssh:", "file:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new SokamiError(
      PluginErrorCode.invalidSource,
      `unsupported Git protocol "${parsed.protocol}" (allowed: https, http, ssh, file)`,
    );
  }
  if (parsed.protocol === "ssh:" && parsed.hostname.startsWith("-")) {
    throw new SokamiError(PluginErrorCode.invalidSource, `invalid SSH hostname in Git URL: "${rawUrl}"`);
  }
  if (parsed.protocol === "ssh:" && parsed.username !== "") {
    let decodedUser: string;
    try {
      decodedUser = decodeURIComponent(parsed.username);
    } catch {
      throw new SokamiError(PluginErrorCode.invalidSource, `invalid SSH username in Git URL: "${rawUrl}"`);
    }
    if (parsed.username.includes("%") || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(decodedUser)) {
      throw new SokamiError(PluginErrorCode.invalidSource, `invalid SSH username in Git URL: "${rawUrl}"`);
    }
  }
  if (
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    (parsed.username !== "" || parsed.password !== "")
  ) {
    throw new SokamiError(PluginErrorCode.invalidSource, "Git HTTP(S) URL must not carry embedded credentials");
  }
  if (parsed.protocol === "ssh:" && parsed.password !== "") {
    throw new SokamiError(PluginErrorCode.invalidSource, "Git SSH URL must not carry an embedded password");
  }
  return parsed.href;
}

/** Validates an optional Git branch/tag/SHA ref (rejects leading `-` option injection and whitespace/control chars). */
export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed === "" || trimmed.startsWith("-") || BAD_GIT_REF_RE.test(trimmed) || trimmed.includes("..")) {
    throw new SokamiError(PluginErrorCode.invalidSource, `invalid Git ref: "${ref}"`);
  }
  return trimmed;
}

function deleteEnvCaseInsensitive(env: Record<string, string>, keysUpper: ReadonlySet<string>): void {
  for (const key of Object.keys(env)) {
    if (keysUpper.has(key.toUpperCase())) delete env[key];
  }
}

function setProxyVar(env: Record<string, string>, upperName: string, value: string): void {
  env[upperName] = value;
  if (process.platform !== "win32") {
    env[upperName.toLowerCase()] = value;
  }
}

function applyProxyEnv(env: Record<string, string>, proxy: ProxyConfig | undefined): void {
  if (proxy === undefined) return;
  if (proxy.mode === "direct") {
    deleteEnvCaseInsensitive(env, PROXY_ENV_KEYS_UPPER);
    return;
  }
  const noProxy = proxy.noProxy?.trim() ?? "";
  if (proxy.mode === "system") {
    if (noProxy !== "") {
      const existing = (env.NO_PROXY ?? env.no_proxy ?? "").trim();
      const merged = [existing, noProxy].filter((s) => s !== "").join(",");
      setProxyVar(env, "NO_PROXY", merged);
    }
    return;
  }
  deleteEnvCaseInsensitive(env, PROXY_ENV_KEYS_UPPER);
  if (proxy.mode === "custom") {
    const url = proxy.url?.trim() ?? "";
    if (url === "") return;
    setProxyVar(env, "HTTP_PROXY", url);
    setProxyVar(env, "HTTPS_PROXY", url);
    setProxyVar(env, "ALL_PROXY", url);
    if (noProxy !== "") setProxyVar(env, "NO_PROXY", noProxy);
  }
}

function toEffectiveProxy(proxy: ProxyConfig | undefined): EffectiveProxy | undefined {
  if (proxy === undefined) return undefined;
  if (proxy.mode === "direct") return { mode: "direct" };
  if (proxy.mode === "custom") {
    const url = proxy.url?.trim() ?? "";
    if (url === "") return { mode: "direct" };
    return proxy.noProxy ? { mode: "custom", url, noProxy: proxy.noProxy } : { mode: "custom", url };
  }
  return proxy.noProxy ? { mode: "system", noProxy: proxy.noProxy } : { mode: "system" };
}

async function applyResolvedProxyEnvAsync(
  env: Record<string, string>,
  proxy: ProxyConfig | undefined,
  readWindowsProxy: () => Promise<WindowsProxySettings>,
): Promise<void> {
  if (proxy === undefined) return;
  const resolved = await resolveProxyEnvVars(toEffectiveProxy(proxy), { env, readWindowsProxy });
  if (resolved.mode === "direct") {
    deleteEnvCaseInsensitive(env, PROXY_ENV_KEYS_UPPER);
    return;
  }
  if (resolved.mode === "custom") {
    deleteEnvCaseInsensitive(env, PROXY_ENV_KEYS_UPPER);
  }
  if (resolved.httpProxy !== undefined) setProxyVar(env, "HTTP_PROXY", resolved.httpProxy);
  if (resolved.httpsProxy !== undefined) setProxyVar(env, "HTTPS_PROXY", resolved.httpsProxy);
  if (resolved.allProxy !== undefined) setProxyVar(env, "ALL_PROXY", resolved.allProxy);
  if (resolved.noProxy !== undefined) setProxyVar(env, "NO_PROXY", resolved.noProxy);
}

function stripGitEnvVars(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      SCRUBBED_GIT_ENV_KEYS.has(upper) ||
      upper.startsWith("GIT_CONFIG_KEY_") ||
      upper.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete env[key];
    }
  }
}

/** Builds a clean, Codex-hardened environment for `git` subprocesses. */
export function buildGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  proxy?: ProxyConfig,
  options?: { readonly knownHostsFile?: string },
): Record<string, string> {
  const safeBase = buildSafePathEnv(baseEnv);
  const env = scrubbedChildEnv(undefined, safeBase);
  stripGitEnvVars(env);
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ALLOW_PROTOCOL = "https:http:ssh:file";
  let knownHostsArg = "";
  if (options?.knownHostsFile !== undefined) {
    if (/[\0\r\n"]/u.test(options.knownHostsFile)) {
      throw new SokamiError(PluginErrorCode.invalidSource, "invalid knownHostsFile path");
    }
    // Single-quote the entire `-o` arg for `/bin/sh -c` and wrap the path in inner double quotes so OpenSSH's
    // `UserKnownHostsFile` parser does not split Windows profile paths containing spaces (e.g. `C:\Users\John Doe\...`).
    const shSafe = `UserKnownHostsFile="${options.knownHostsFile}"`.replaceAll("'", "'\\''");
    knownHostsArg = ` -o '${shSafe}'`;
  }
  env.GIT_SSH_COMMAND = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new${knownHostsArg}`;
  env.LC_ALL = "C";
  applyProxyEnv(env, proxy);
  return env;
}

/** Returns mandatory Git `-c` hardening arguments blocking hooks, `ext::`, fsmonitor, submodules, and symlink checkout. */
export function gitHardeningArgs(platform: NodeJS.Platform = process.platform): string[] {
  const nullHooks = platform === "win32" ? "NUL" : "/dev/null";
  return [
    "-c",
    `core.hooksPath=${nullHooks}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "protocol.file.allow=user",
    "-c",
    "submodule.recurse=false",
    "-c",
    "fetch.fsckObjects=true",
    "-c",
    "core.symlinks=false",
  ];
}

/**
 * Blocks pre-approval code execution vectors inside a plugin directory before invoking `pnpm`/`npm`:
 * - `.pnpmfile.cjs` / `.pnpmfile.mjs` / `pnpmfile.js` / `.npmrc`
 * - `package.json` `pnpm.*` build-approval/hook overrides
 * - Root `package.json` lifecycle scripts (`preinstall`/`install`/`postinstall`/`prepare`/...)
 */
export function assertSafePluginPackageForInstall(pluginDir: string): void {
  for (const filename of UNTRUSTED_PM_FILES) {
    const full = join(pluginDir, filename);
    try {
      lstatSync(full);
      throw new SokamiError(
        PluginErrorCode.invalidBuildApproval,
        `refusing to run package manager while untrusted config file "${filename}" is present in plugin directory`,
      );
    } catch (error) {
      if (error instanceof SokamiError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const pkgPath = join(pluginDir, "package.json");
  if (!existsSync(pkgPath)) return;
  let parsed: { pnpm?: unknown; scripts?: unknown };
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { pnpm?: unknown; scripts?: unknown };
  } catch {
    return;
  }
  if (typeof parsed.pnpm === "object" && parsed.pnpm !== null) {
    for (const key of Object.keys(parsed.pnpm as Record<string, unknown>)) {
      if (key === "allowBuilds" || FORBIDDEN_PNPM_CONFIG_KEYS.has(key)) {
        throw new SokamiError(
          PluginErrorCode.invalidBuildApproval,
          `plugin package.json must not declare "pnpm.${key}" override`,
        );
      }
    }
  }
  if (typeof parsed.scripts === "object" && parsed.scripts !== null) {
    const scripts = parsed.scripts as Record<string, unknown>;
    for (const key of LIFECYCLE_SCRIPT_KEYS) {
      const val = scripts[key];
      if (typeof val === "string" && val.trim() !== "") {
        throw new SokamiError(
          PluginErrorCode.invalidBuildApproval,
          `plugin root package.json must not declare lifecycle script "scripts.${key}"`,
        );
      }
    }
  }
}

/** Checks post-install total files & bytes inside `pluginDir`. Throws `dep_install_failed` if exceeded. */
export function checkInstalledSizeCaps(
  pluginDir: string,
  limits?: { readonly maxFiles?: number; readonly maxBytes?: number },
): { readonly fileCount: number; readonly totalBytes: number } {
  const maxFiles = limits?.maxFiles ?? MAX_INSTALLED_PLUGIN_FILES;
  const maxBytes = limits?.maxBytes ?? MAX_INSTALLED_PLUGIN_BYTES;
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!st.isFile()) continue;
      fileCount += 1;
      totalBytes += st.size;
      if (fileCount > maxFiles) {
        throw new SokamiError(
          PluginErrorCode.depInstallFailed,
          `installed plugin exceeds maximum file count (${maxFiles})`,
        );
      }
      if (totalBytes > maxBytes) {
        throw new SokamiError(
          PluginErrorCode.depInstallFailed,
          `installed plugin exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MiB)`,
        );
      }
    }
  };

  walk(pluginDir);
  return { fileCount, totalBytes };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Acquires an exclusive `.lock` file using atomic `wx` creation + owner-token verification.
 * Never `SIGKILL`s bare recycled PIDs on stale reclaim (Win32 Job Object `KILL_ON_JOB_CLOSE` tears down child trees).
 */
function acquireInstallLock(lockDir: string, label: string): { release(): void; recordChildPid(pid: number): void } {
  mkdirSync(lockDir, { recursive: true });
  const lockFile = join(lockDir, `${label}.lock`);
  const runFile = join(lockDir, `${label}.run.json`);
  const ownerToken = randomUUID();

  const tryCreate = (): boolean => {
    try {
      writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.pid, token: ownerToken, startedAt: new Date().toISOString() }),
        { flag: "wx" },
      );
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };

  if (!tryCreate()) {
    let stale = false;
    try {
      const raw = readFileSync(lockFile, "utf8");
      const prev = JSON.parse(raw) as { pid?: number; token?: string };
      if (typeof prev.pid === "number" && isPidAlive(prev.pid)) {
        throw new SokamiError(PluginErrorCode.busy, `另一个插件安装任务正在进行中（PID ${prev.pid}）`);
      }
      // Also check `runFile`: if a child process recorded by the same lock token is still alive, do not reclaim yet.
      if (existsSync(runFile)) {
        try {
          const runRaw = readFileSync(runFile, "utf8");
          const runMeta = JSON.parse(runRaw) as { token?: string; childPid?: number };
          if (
            (prev.token === undefined || runMeta.token === prev.token) &&
            typeof runMeta.childPid === "number" &&
            isPidAlive(runMeta.childPid)
          ) {
            throw new SokamiError(PluginErrorCode.busy, `另一个插件安装子进程仍在运行中（PID ${runMeta.childPid}）`);
          }
        } catch (runErr) {
          if (runErr instanceof SokamiError) throw runErr;
        }
      }
      stale = true;
    } catch (error) {
      if (error instanceof SokamiError) throw error;
      // Treat freshly created (<5s) unreadable/partially-written lock files as busy rather than racing another process.
      try {
        const ageMs = Date.now() - statSync(lockFile).mtimeMs;
        if (ageMs < 5_000) {
          throw new SokamiError(PluginErrorCode.busy, "另一个插件安装任务正在初始化中，请稍后重试");
        }
        stale = true;
      } catch (statErr) {
        if (statErr instanceof SokamiError) throw statErr;
        stale = (statErr as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
    if (stale) {
      // Atomically claim the stale lock via rename before deleting so concurrent reclaimers never delete a live lock.
      const claimed = `${lockFile}.stale-${process.pid}-${ownerToken.slice(0, 8)}`;
      try {
        renameSync(lockFile, claimed);
        rmSync(claimed, { force: true });
        rmSync(runFile, { force: true });
      } catch {
        // Another process already reclaimed or released the lock.
      }
    }
    if (!tryCreate()) {
      throw new SokamiError(PluginErrorCode.busy, "另一个插件安装任务正在进行中，请稍后重试");
    }
  }

  return {
    recordChildPid(pid: number) {
      try {
        writeFileSync(
          runFile,
          JSON.stringify({ hostPid: process.pid, token: ownerToken, childPid: pid, at: new Date().toISOString() }),
        );
      } catch {
        // Non-fatal metadata write.
      }
    },
    release() {
      try {
        const current = JSON.parse(readFileSync(lockFile, "utf8")) as { token?: string };
        if (current.token !== ownerToken) return;
      } catch {
        return;
      }
      try {
        rmSync(runFile, { force: true });
      } catch {
        // Ignore.
      }
      try {
        rmSync(lockFile, { force: true });
      } catch {
        // Ignore.
      }
    },
  };
}

interface SubprocessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly combined: string;
  readonly timedOut: boolean;
  readonly canceled: boolean;
}

const MAX_CAPTURE_CHARS = 256 * 1024;

async function runGuardedProcess(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly signal: AbortSignal;
  readonly idleTimeoutMs: number;
  readonly onLine?: (line: string) => void;
  readonly onSpawn?: (pid: number) => void;
  readonly warn?: (msg: string, fields: Record<string, unknown>) => void;
}): Promise<SubprocessResult> {
  if (options.signal.aborted) {
    throw new SokamiError(PluginErrorCode.canceled, "操作已取消");
  }
  const launch = resolveSafeSubprocessLaunch(options.command, [...options.args]);
  if ("error" in launch) {
    throw new SokamiError(PluginErrorCode.depInstallFailed, launch.error);
  }
  const childEnv: Record<string, string> = { ...options.env };
  if (typeof launch.env.NODE_PATH === "string" && launch.env.NODE_PATH !== "") {
    const existingKey = Object.keys(childEnv).find((k) => k.toUpperCase() === "NODE_PATH");
    const delim = process.platform === "win32" ? ";" : ":";
    if (existingKey === undefined) {
      childEnv.NODE_PATH = launch.env.NODE_PATH;
    } else if (!childEnv[existingKey]?.split(delim).includes(launch.env.NODE_PATH)) {
      childEnv[existingKey] = `${launch.env.NODE_PATH}${delim}${childEnv[existingKey]}`;
    }
  }
  return new Promise<SubprocessResult>((resolveRun, rejectRun) => {
    let stdout = "";
    let stderr = "";
    let combined = "";
    let exited = false;
    let timedOut = false;
    let canceled = false;
    let lineBuf = "";

    const child = spawn(launch.command, [...launch.args], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(launch.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    });

    const guard = attachProcessTreeGuard(child.pid, {
      ...(options.warn !== undefined ? { warn: options.warn } : {}),
      isExited: () => exited,
    });
    if (child.pid !== undefined) options.onSpawn?.(child.pid);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const wallTimer = setTimeout(
      () => {
        if (exited) return;
        timedOut = true;
        guard.terminate();
      },
      Math.max(options.idleTimeoutMs, INSTALL_WALL_TIMEOUT_MS),
    );
    const armTimer = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (exited) return;
        timedOut = true;
        guard.terminate();
      }, options.idleTimeoutMs);
    };
    armTimer();

    const onAbort = (): void => {
      if (exited) return;
      canceled = true;
      guard.terminate();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const appendText = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      armTimer();
      const text = stripAnsi(chunk.toString("utf8"));
      if (target === "stdout") stdout = (stdout + text).slice(-MAX_CAPTURE_CHARS);
      else stderr = (stderr + text).slice(-MAX_CAPTURE_CHARS);
      combined = (combined + text).slice(-MAX_CAPTURE_CHARS);
      if (options.onLine !== undefined) {
        lineBuf += text.replace(/\r\n/g, "\n");
        let nl = lineBuf.indexOf("\n");
        while (nl !== -1) {
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (line !== "") options.onLine(line.slice(0, 400));
          nl = lineBuf.indexOf("\n");
        }
      }
    };

    child.stdout?.on("data", (c: Buffer) => appendText(c, "stdout"));
    child.stderr?.on("data", (c: Buffer) => appendText(c, "stderr"));

    child.once("exit", () => {
      exited = true;
      guard.close();
    });

    child.once("error", (error) => {
      exited = true;
      clearTimeout(timer);
      clearTimeout(wallTimer);
      options.signal.removeEventListener("abort", onAbort);
      guard.close();
      rejectRun(
        new SokamiError(
          PluginErrorCode.depInstallFailed,
          `failed to spawn "${options.command}": ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        ),
      );
    });

    child.once("close", (code) => {
      exited = true;
      clearTimeout(timer);
      clearTimeout(wallTimer);
      options.signal.removeEventListener("abort", onAbort);
      guard.close();
      if (options.onLine !== undefined && lineBuf.trim() !== "") {
        options.onLine(lineBuf.trim().slice(0, 400));
      }
      resolveRun({ code, stdout, stderr, combined, timedOut, canceled });
    });
  });
}

/** Resolves `pnpm` (unwrapping Windows shim `.mjs` when available to avoid broken auto-switchers) or falls back to `npm`. */
function resolvePackageManager(): {
  readonly kind: "pnpm" | "npm";
  readonly command: string;
  readonly prefixArgs: string[];
} {
  const pnpmBin = findExecutableOnPath("pnpm");
  if (pnpmBin !== null) {
    // Prefer running `pnpm.mjs` / `pnpm.cjs` directly with Node when alongside the Windows shim or in pnpm tools cache.
    const directCandidates = [
      join(dirname(pnpmBin), "node_modules", "pnpm", "bin", "pnpm.mjs"),
      join(dirname(pnpmBin), "node_modules", "pnpm", "bin", "pnpm.cjs"),
    ];
    for (const candidate of directCandidates) {
      if (existsSync(candidate)) {
        // Never fall back to Electron's `process.execPath` (`electronFuses.runAsNode` is disabled in packaged builds).
        const nodeBin = findExecutableOnPath("node") ?? ("electron" in process.versions ? null : process.execPath);
        if (nodeBin !== null) {
          return { kind: "pnpm", command: nodeBin, prefixArgs: [candidate] };
        }
      }
    }
    return { kind: "pnpm", command: pnpmBin, prefixArgs: [] };
  }
  const npmBin = findExecutableOnPath("npm");
  if (npmBin !== null) {
    return { kind: "npm", command: npmBin, prefixArgs: [] };
  }
  throw new SokamiError(
    PluginErrorCode.toolUnavailable,
    "未在 PATH 中检测到 pnpm 或 npm，无法安装该插件声明的依赖。请先安装 Node.js / pnpm。",
  );
}

function resolveGitBinary(): string {
  const gitBin = findExecutableOnPath("git");
  if (gitBin === null) {
    throw new SokamiError(PluginErrorCode.toolUnavailable, "未在 PATH 中检测到 git，无法从 Git 仓库安装插件。");
  }
  return gitBin;
}

/** Creates the production `ExternalInstallDriver` wired into `PluginManagerService`. */
export function createExternalInstallDriver(options: InstallerOptions): ExternalInstallDriver {
  const lockDir = join(options.pluginsDir, ".locks");
  const gitProbeTimeoutMs = options.gitProbeTimeoutMs ?? GIT_CONNECTIVITY_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? INSTALL_IDLE_TIMEOUT_MS;
  const readWindowsProxy = createWindowsProxyReader();
  const warn = options.logger
    ? (msg: string, fields: Record<string, unknown>) => options.logger?.warn(msg, fields)
    : undefined;

  return {
    async fetchGit({ url, ref, subdir, stagingDir, signal, emit }): Promise<GitFetchResult> {
      const safeUrl = validateGitUrl(url);
      const safeRef = ref !== undefined ? validateGitRef(ref) : undefined;
      const gitBin = resolveGitBinary();
      const baseArgs = gitHardeningArgs();

      mkdirSync(stagingDir, { recursive: true });
      const repoDir = join(stagingDir, "repo");
      const proxy = options.getProxy?.();
      const env = buildGitEnv(process.env, proxy, {
        knownHostsFile: join(stagingDir, ".known_hosts"),
      });
      await applyResolvedProxyEnvAsync(env, proxy, readWindowsProxy);

      // 1. 5s connectivity & ref existence preflight via `git ls-remote`.
      emit({ phase: "fetching", message: "正在检查 Git 仓库连通性…", percent: 12 });
      const probeArgs = [
        ...baseArgs,
        "ls-remote",
        "--exit-code",
        "--",
        safeUrl,
        ...(safeRef !== undefined && !FULL_SHA_RE.test(safeRef) ? [safeRef] : ["HEAD"]),
      ];
      const probe = await runGuardedProcess({
        command: gitBin,
        args: probeArgs,
        cwd: stagingDir,
        env,
        signal,
        idleTimeoutMs: gitProbeTimeoutMs,
        ...(warn !== undefined ? { warn } : {}),
      });
      if (probe.canceled) throw new SokamiError(PluginErrorCode.canceled, "已取消 Git 拉取");
      if (probe.timedOut) {
        throw new SokamiError(PluginErrorCode.gitFailed, `连接 Git 仓库超时（>${gitProbeTimeoutMs} ms）：${safeUrl}`);
      }
      if (probe.code !== 0) {
        throw new SokamiError(
          PluginErrorCode.gitFailed,
          `无法访问 Git 仓库或指定分支不存在：${probe.stderr.trim() || probe.stdout.trim() || `exit ${probe.code}`}`,
        );
      }

      // 2. Shallow clone / pinned commit fetch with hooks disabled and symlinks off.
      emit({ phase: "fetching", message: "正在克隆 Git 仓库…", percent: 22 });
      if (safeRef !== undefined && FULL_SHA_RE.test(safeRef)) {
        mkdirSync(repoDir, { recursive: true });
        for (const stepArgs of [
          [...baseArgs, "init", "--quiet"],
          [...baseArgs, "remote", "add", "origin", "--", safeUrl],
          [...baseArgs, "fetch", "--depth", "1", "--no-tags", "origin", safeRef],
          [...baseArgs, "checkout", "--quiet", "FETCH_HEAD"],
        ]) {
          const step = await runGuardedProcess({
            command: gitBin,
            args: stepArgs,
            cwd: repoDir,
            env,
            signal,
            idleTimeoutMs,
            onLine: (line) => emit({ phase: "fetching", message: "正在拉取 Git 提交…", logLine: line }),
            ...(warn !== undefined ? { warn } : {}),
          });
          if (step.canceled) throw new SokamiError(PluginErrorCode.canceled, "已取消 Git 拉取");
          if (step.timedOut) throw new SokamiError(PluginErrorCode.gitFailed, "Git 拉取空闲超时");
          if (step.code !== 0) {
            throw new SokamiError(
              PluginErrorCode.gitFailed,
              `Git 拉取失败：${step.stderr.trim() || step.stdout.trim() || `exit ${step.code}`}`,
            );
          }
        }
      } else {
        const cloneArgs = [
          ...baseArgs,
          "clone",
          "--depth",
          "1",
          "--no-tags",
          "--single-branch",
          ...(safeRef !== undefined ? ["--branch", safeRef] : []),
          "--",
          safeUrl,
          repoDir,
        ];
        const cloned = await runGuardedProcess({
          command: gitBin,
          args: cloneArgs,
          cwd: stagingDir,
          env,
          signal,
          idleTimeoutMs,
          onLine: (line) => emit({ phase: "fetching", message: "正在克隆 Git 仓库…", logLine: line }),
          ...(warn !== undefined ? { warn } : {}),
        });
        if (cloned.canceled) throw new SokamiError(PluginErrorCode.canceled, "已取消 Git 拉取");
        if (cloned.timedOut) throw new SokamiError(PluginErrorCode.gitFailed, "Git 克隆空闲超时");
        if (cloned.code !== 0) {
          throw new SokamiError(
            PluginErrorCode.gitFailed,
            `Git 克隆失败：${cloned.stderr.trim() || cloned.stdout.trim() || `exit ${cloned.code}`}`,
          );
        }
      }

      // 3. Resolve pinned 40-char commit SHA.
      const revRes = await runGuardedProcess({
        command: gitBin,
        args: [...baseArgs, "rev-parse", "HEAD"],
        cwd: repoDir,
        env,
        signal,
        idleTimeoutMs: gitProbeTimeoutMs,
        ...(warn !== undefined ? { warn } : {}),
      });
      const commit = revRes.stdout.trim().toLowerCase();
      if (revRes.code !== 0 || !FULL_SHA_RE.test(commit)) {
        throw new SokamiError(PluginErrorCode.gitFailed, `无法解析 Git HEAD 提交 SHA：${revRes.stderr.trim()}`);
      }

      // 4. Copy clean plugin tree (no `.git`, no symlinks) honoring optional `subdir`.
      const repoReal = realpathSync.native(repoDir);
      let sourceDir = repoReal;
      if (subdir !== undefined) {
        const candidate = resolve(repoReal, subdir);
        if (!existsSync(candidate) || !isWithinPath(candidate, repoReal, { strict: true, canonicalize: true })) {
          throw new SokamiError(PluginErrorCode.invalidSource, `Git subdir "${subdir}" does not exist inside repo`);
        }
        if (!statSync(candidate).isDirectory()) {
          throw new SokamiError(PluginErrorCode.invalidSource, `Git subdir "${subdir}" is not a directory`);
        }
        sourceDir = realpathSync.native(candidate);
      }

      const cleanDir = join(stagingDir, "clean");
      copyPluginTreeSafe(sourceDir, cleanDir, { skipNodeModules: true, forbidBinaries: false });
      return {
        pluginRootDir: cleanDir,
        commit,
        ...(safeRef !== undefined ? { ref: safeRef } : {}),
      };
    },

    async checkGitUpdate({ url, ref, currentCommit, signal }): Promise<{
      readonly hasUpdate: boolean;
      readonly latestCommit?: string;
    }> {
      const safeUrl = validateGitUrl(url);
      const safeRef = ref !== undefined ? validateGitRef(ref) : undefined;
      if (safeRef !== undefined && FULL_SHA_RE.test(safeRef)) {
        return {
          hasUpdate: safeRef.toLowerCase() !== currentCommit.toLowerCase(),
          latestCommit: safeRef.toLowerCase(),
        };
      }
      const gitBin = resolveGitBinary();
      const proxy = options.getProxy?.();
      const env = buildGitEnv(process.env, proxy);
      await applyResolvedProxyEnvAsync(env, proxy, readWindowsProxy);
      const res = await runGuardedProcess({
        command: gitBin,
        args: [...gitHardeningArgs(), "ls-remote", "--exit-code", "--", safeUrl, safeRef ?? "HEAD"],
        cwd: options.pluginsDir,
        env,
        signal,
        idleTimeoutMs: gitProbeTimeoutMs,
        ...(warn !== undefined ? { warn } : {}),
      });
      if (res.canceled) throw new SokamiError(PluginErrorCode.canceled, "已取消更新检查");
      if (res.timedOut) throw new SokamiError(PluginErrorCode.gitFailed, "检查 Git 更新超时");
      if (res.code !== 0) {
        throw new SokamiError(PluginErrorCode.gitFailed, `检查 Git 更新失败：${res.stderr.trim()}`);
      }
      const lines = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");
      // Prefer dereferenced annotated tag (`refs/tags/<ref>^{}`) over tag object SHA so `rev-parse HEAD` matches cleanly.
      let resolvedSha = "";
      for (const line of lines) {
        const [sha, refName] = line.split(/\s+/);
        if (sha === undefined || !FULL_SHA_RE.test(sha)) continue;
        if (resolvedSha === "") resolvedSha = sha.toLowerCase();
        if (refName?.endsWith("^{}")) {
          resolvedSha = sha.toLowerCase();
          break;
        }
      }
      if (resolvedSha === "") return { hasUpdate: false };
      return { hasUpdate: resolvedSha !== currentCommit.toLowerCase(), latestCommit: resolvedSha };
    },

    async installDependencies({
      pluginDir,
      allowBuilds,
      blockedBuilds,
      frozenLockfile,
      signal,
      emit,
    }): Promise<DependencyInstallResult> {
      assertSafePluginPackageForInstall(pluginDir);
      // Validate every approval key upfront across both pnpm and npm code paths.
      const approved = [...new Set(allowBuilds.map((pkg) => validateBuildPackageKey(pkg)))].sort();
      const blocked = [...new Set((blockedBuilds ?? []).map((pkg) => validateBuildPackageKey(pkg)))].filter(
        (pkg) => !approved.includes(pkg),
      );
      const lock = acquireInstallLock(lockDir, "dep-install");
      try {
        const pm = resolvePackageManager();
        const safeBase = buildSafePathEnv(process.env);
        const env = scrubbedChildEnv(undefined, safeBase);
        // Strip GIT_*, NODE_OPTIONS, PNPM_CONFIG_*, and npm_config_* overrides before applying our strict defaults.
        stripGitEnvVars(env);
        for (const key of Object.keys(env)) {
          const upper = key.toUpperCase();
          if (upper === "NODE_OPTIONS" || upper.startsWith("PNPM_CONFIG_") || upper.startsWith("NPM_CONFIG_")) {
            delete env[key];
          }
        }
        env.GIT_TERMINAL_PROMPT = "0";
        env.npm_config_manage_package_manager_versions = "false";
        env.npm_config_auto_install_peers = "false";
        env.npm_config_strict_peer_dependencies = "false";
        env.npm_config_ignore_pnpmfile = "true";
        env.npm_config_dangerously_allow_all_builds = "false";
        env.npm_config_audit = "false";
        env.npm_config_fund = "false";
        env.CI = "true";
        const proxy = options.getProxy?.();
        applyProxyEnv(env, proxy);
        await applyResolvedProxyEnvAsync(env, proxy, readWindowsProxy);

        let pendingBuilds: string[] = [];

        if (pm.kind === "pnpm") {
          const workspaceYamlPath = join(pluginDir, "pnpm-workspace.yaml");
          const hadPrevYaml = existsSync(workspaceYamlPath);
          const prevYamlContent = hadPrevYaml ? readFileSync(workspaceYamlPath, "utf8") : undefined;
          const restoreWorkspaceYaml = (): void => {
            try {
              if (hadPrevYaml && prevYamlContent !== undefined) {
                writeFileSync(workspaceYamlPath, prevYamlContent, "utf8");
              } else {
                rmSync(workspaceYamlPath, { force: true });
              }
            } catch {
              // Ignore rollback write failure.
            }
          };

          // Write a clean minimal `pnpm-workspace.yaml` (`packages: ["."]` + `allowBuilds`) WITHOUT `--ignore-workspace`
          // so pnpm anchors at `pluginDir` (no ancestor walk) AND actually enforces `allowBuilds`!
          writePnpmAllowBuilds(pluginDir, approved, blocked, { replaceUntrusted: true });
          const useFrozen = frozenLockfile === true && existsSync(join(pluginDir, "pnpm-lock.yaml"));
          const args = [
            ...pm.prefixArgs,
            "install",
            "--prod",
            ...(useFrozen ? ["--frozen-lockfile"] : []),
            "--config.ignore-pnpmfile=true",
            "--config.dangerously-allow-all-builds=false",
            "--config.auto-install-peers=false",
            "--config.strict-peer-dependencies=false",
            "--config.manage-package-manager-versions=false",
            "--config.node-linker=hoisted",
          ];
          emit({ phase: "installing_deps", message: "正在通过 pnpm 安装生产依赖…", percent: 55 });
          let res: SubprocessResult;
          try {
            res = await runGuardedProcess({
              command: pm.command,
              args,
              cwd: pluginDir,
              env,
              signal,
              idleTimeoutMs,
              onSpawn: (pid) => lock.recordChildPid(pid),
              onLine: (line) => emit({ phase: "installing_deps", message: "正在安装依赖…", logLine: line }),
              ...(warn !== undefined ? { warn } : {}),
            });
          } catch (error) {
            restoreWorkspaceYaml();
            throw error;
          }
          if (res.canceled) {
            restoreWorkspaceYaml();
            throw new SokamiError(PluginErrorCode.canceled, "已取消依赖安装");
          }
          if (res.timedOut) {
            restoreWorkspaceYaml();
            throw new SokamiError(PluginErrorCode.depInstallFailed, "pnpm 安装依赖空闲超时");
          }
          const ignored = parsePnpmIgnoredBuildScripts(res.combined, pluginDir);
          if (res.code !== 0) {
            if (res.combined.includes("ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED") && ignored.length > 0) {
              pendingBuilds = ignored.filter((pkg) => !approved.includes(pkg));
            } else {
              restoreWorkspaceYaml();
              throw new SokamiError(
                PluginErrorCode.depInstallFailed,
                `pnpm 安装依赖失败（退出码 ${res.code}）：${res.stderr.trim() || res.stdout.trim().slice(-600)}`,
              );
            }
          } else {
            pendingBuilds = ignored.filter((pkg) => !approved.includes(pkg));
          }
          const mergedBlocked = [...new Set([...blocked, ...pendingBuilds])].filter((pkg) => !approved.includes(pkg));
          if (mergedBlocked.length > 0) {
            writePnpmAllowBuilds(pluginDir, approved, mergedBlocked, { replaceUntrusted: true });
          }
        } else {
          // Fallback to `npm --ignore-scripts --omit=peer --legacy-peer-deps`, then scan manifests & rebuild approved only.
          const args = [
            ...pm.prefixArgs,
            "install",
            "--omit=dev",
            "--omit=peer",
            "--legacy-peer-deps",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
          ];
          emit({ phase: "installing_deps", message: "正在通过 npm 安装生产依赖（默认禁用构建脚本）…", percent: 55 });
          const res = await runGuardedProcess({
            command: pm.command,
            args,
            cwd: pluginDir,
            env,
            signal,
            idleTimeoutMs,
            onSpawn: (pid) => lock.recordChildPid(pid),
            onLine: (line) => emit({ phase: "installing_deps", message: "正在安装依赖…", logLine: line }),
            ...(warn !== undefined ? { warn } : {}),
          });
          if (res.canceled) throw new SokamiError(PluginErrorCode.canceled, "已取消依赖安装");
          if (res.timedOut) throw new SokamiError(PluginErrorCode.depInstallFailed, "npm 安装依赖空闲超时");
          if (res.code !== 0) {
            throw new SokamiError(
              PluginErrorCode.depInstallFailed,
              `npm 安装依赖失败（退出码 ${res.code}）：${res.stderr.trim() || res.stdout.trim().slice(-600)}`,
            );
          }

          const withScripts = scanNpmLifecycleScripts(pluginDir);
          const approvedSet = new Set(approved);
          const toRebuild = withScripts.filter((pkg) => approvedSet.has(pkg));
          pendingBuilds = withScripts.filter((pkg) => !approvedSet.has(pkg));

          if (toRebuild.length > 0) {
            emit({
              phase: "installing_deps",
              message: `正在执行已批准的构建脚本（${toRebuild.join(", ")}）…`,
              percent: 70,
            });
            const rebuild = await runGuardedProcess({
              command: pm.command,
              args: [...pm.prefixArgs, "rebuild", "--", ...toRebuild],
              cwd: pluginDir,
              env,
              signal,
              idleTimeoutMs,
              onSpawn: (pid) => lock.recordChildPid(pid),
              onLine: (line) => emit({ phase: "installing_deps", message: "正在构建已批准依赖…", logLine: line }),
              ...(warn !== undefined ? { warn } : {}),
            });
            if (rebuild.canceled) throw new SokamiError(PluginErrorCode.canceled, "已取消依赖构建");
            if (rebuild.timedOut) throw new SokamiError(PluginErrorCode.depInstallFailed, "npm rebuild 空闲超时");
            if (rebuild.code !== 0) {
              throw new SokamiError(
                PluginErrorCode.depInstallFailed,
                `npm rebuild 失败（退出码 ${rebuild.code}）：${rebuild.stderr.trim() || rebuild.stdout.trim().slice(-600)}`,
              );
            }
          }
        }

        checkInstalledSizeCaps(pluginDir);
        const hasNativeAddon = scanPluginBinaries(pluginDir, { onlyNativeAddons: true }).length > 0;
        return {
          pendingBuilds: [...new Set(pendingBuilds)].sort(),
          approvedBuilds: approved,
          hasNativeAddon,
        };
      } finally {
        lock.release();
      }
    },

    validateBuildApprovals(params) {
      return validatePendingBuildApprovals(params);
    },
  };
}
