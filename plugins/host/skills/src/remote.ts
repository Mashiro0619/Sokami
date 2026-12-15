// Hardened remote skill source validation (SSRF/local-path guard) and scrubbed shallow git clone into `<dataDir>/tmp/`.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdirSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { attachProcessTreeGuard, buildSafePathEnv, findExecutableOnPath, scrubbedChildEnv } from "@sokami/process-tree";
import { type EffectiveProxy, resolveProxyEnvVars } from "@sokami/safe-net";
import { SkillErrorCode } from "./protocol.ts";

const SCRUBBED_REMOTE_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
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

/** Builds a scrubbed environment for untrusted remote skill `git clone`, blocking `GIT_CONFIG_*`/`GIT_SSH_COMMAND` injection. */
export function buildRemoteSkillCloneEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const nullDevice = platform === "win32" ? "NUL" : "/dev/null";
  const env = scrubbedChildEnv(undefined, buildSafePathEnv(baseEnv, platform), platform === "win32");
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      SCRUBBED_REMOTE_GIT_ENV_KEYS.has(upper) ||
      upper.startsWith("GIT_CONFIG_KEY_") ||
      upper.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ALLOW_PROTOCOL = "https";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = nullDevice;
  if (platform === "win32") {
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return env;
}

const GITHUB_SHORTHAND_RE =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?:@([A-Za-z0-9._-]{1,64}))?$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const REMOTE_CLONE_TIMEOUT_MS = 60_000;

export interface ValidatedRemoteSkillSource {
  readonly input: string;
  readonly cloneUrl: string;
  readonly host: string;
  readonly skillFilter?: string;
  readonly refFromUrl?: string;
  readonly subdir?: string;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const a = parts[0] as number;
  const b = parts[1] as number;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 168 && b === 63 && parts[2] === 129 && parts[3] === 16) return true; // Azure WireServer / IMDS
  if (a === 169 && b === 254) return true; // Link-local / Cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/** Returns `true` for loopback, RFC1918, link-local/IMDS, IPv6-mapped IPv4, Teredo, 6to4, ULA, or multicast IPs. */
function expandIpv6Groups(raw: string): number[] | null {
  let addr = raw;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const octets = v4Part.split(".").map((s) => Number(s));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0] as number) << 8) | (octets[1] as number);
    const lo = ((octets[2] as number) << 8) | (octets[3] as number);
    addr = `${addr.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter((s) => s !== "") : [];
  const right = halves[1] ? halves[1].split(":").filter((s) => s !== "") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const full = halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const hex of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(hex)) return null;
    groups.push(Number.parseInt(hex, 16));
  }
  return groups;
}

export function isPrivateOrReservedIp(raw: string): boolean {
  const ip =
    raw
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const ver = isIP(ip);
  if (ver === 4) return isPrivateOrReservedIpv4(ip);
  if (ver !== 6) return true;
  const g = expandIpv6Groups(ip);
  if (g === null) return true;
  const g0 = g[0] as number;
  const g1 = g[1] as number;
  const g2 = g[2] as number;
  const g3 = g[3] as number;
  const g4 = g[4] as number;
  const g5 = g[5] as number;
  const g6 = g[6] as number;
  const g7 = g[7] as number;
  // Unspecified `::` and loopback `::1` (including uncompressed `0:0:0:0:0:0:0:1`)
  if (g.every((v, idx) => (idx === 7 ? v === 0 || v === 1 : v === 0))) return true;
  // IPv4-mapped (`::ffff:w.x.y.z`), IPv4-compatible (`::w.x.y.z`), IPv4-translated (`::ffff:0:w.x.y.z`)
  const isV4Mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isV4Compat = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const isV4Trans = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
  if (isV4Mapped || isV4Compat || isV4Trans) {
    return isPrivateOrReservedIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (covers fd00:: cloud metadata)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true; // link-local / site-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  if (g0 === 0x2001 && g1 === 0x0000) return true; // Teredo
  if (g0 === 0x2002) return true; // 6to4
  if (g0 === 0x0064 && g1 === 0xff9b) return true; // NAT64
  return false;
}

function assertHostnameAllowed(host: string): void {
  const lower = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (
    lower === "" ||
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "metadata.google.internal"
  ) {
    throw new SokamiError(SkillErrorCode.invalidSource, `Refusing local or private remote skill host: "${host}"`);
  }
  if (isIP(lower) !== 0 && isPrivateOrReservedIp(lower)) {
    throw new SokamiError(SkillErrorCode.invalidSource, `Refusing private/loopback IP for remote skill: "${host}"`);
  }
}

/**
 * Strictly validates a remote skill source.
 * Allows ONLY `owner/repo[@skill]` GitHub shorthand or public `https://` repository URLs.
 * Rejects `file://`, local paths, Windows drives/UNC, non-HTTPS schemes, credentials, and private/loopback hosts.
 */
export function parseAndValidateRemoteSkillSource(rawInput: string): ValidatedRemoteSkillSource {
  const input = rawInput.trim();
  if (input === "" || input.includes("\0") || /[\r\n]/.test(input)) {
    throw new SokamiError(SkillErrorCode.invalidSource, "Remote skill source is empty or contains invalid characters.");
  }
  if (input.startsWith("-")) {
    throw new SokamiError(SkillErrorCode.invalidSource, "Remote skill source cannot start with '-'.");
  }
  if (
    input.startsWith("/") ||
    input.startsWith("\\") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    /^[a-zA-Z]:[\\/]/.test(input)
  ) {
    throw new SokamiError(
      SkillErrorCode.invalidSource,
      "Local filesystem paths are not allowed for remote skill installs; use Local Import instead.",
    );
  }

  // Case 1: Explicit URL — strictly HTTPS only!
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) {
    let parsed: URL;
    try {
      parsed = new URL(input);
    } catch {
      throw new SokamiError(SkillErrorCode.invalidSource, `Invalid remote skill URL: "${input}"`);
    }
    if (parsed.protocol !== "https:") {
      throw new SokamiError(
        SkillErrorCode.invalidSource,
        `Only HTTPS remote skill URLs are permitted (got "${parsed.protocol}").`,
      );
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new SokamiError(SkillErrorCode.invalidSource, "Embedded credentials in remote skill URLs are not allowed.");
    }
    assertHostnameAllowed(parsed.hostname);

    const pathSegments = parsed.pathname.split("/").filter((s) => s.length > 0);
    if (pathSegments.length < 2 || pathSegments.some((s) => s === "." || s === "..")) {
      throw new SokamiError(SkillErrorCode.invalidSource, `Remote skill URL must point to a repository: "${input}"`);
    }
    // Support GitHub tree URLs (`https://github.com/owner/repo/tree/branch/path/to/skill`) cleanly.
    if (parsed.hostname.toLowerCase() === "github.com" && pathSegments.length >= 4 && pathSegments[2] === "tree") {
      const owner = pathSegments[0] as string;
      const repo = (pathSegments[1] as string).replace(/\.git$/i, "");
      const refFromUrl = pathSegments[3] as string;
      const subdir = pathSegments.slice(4).join("/");
      return {
        input,
        cloneUrl: `https://github.com/${owner}/${repo}.git`,
        host: "github.com",
        ...(refFromUrl !== "" ? { refFromUrl } : {}),
        ...(subdir !== "" ? { subdir } : {}),
      };
    }

    const cleanUrl = `${parsed.origin}${parsed.pathname}`;
    return {
      input,
      cloneUrl: cleanUrl,
      host: parsed.hostname,
    };
  }

  // Case 2: GitHub `owner/repo` or `owner/repo@skill` shorthand.
  const shorthand = GITHUB_SHORTHAND_RE.exec(input);
  if (shorthand === null) {
    throw new SokamiError(
      SkillErrorCode.invalidSource,
      `Unsupported remote skill source "${input}". Expected "owner/repo", "owner/repo@skill", or a public https:// Git URL.`,
    );
  }
  const owner = shorthand[1] as string;
  const repo = (shorthand[2] as string).replace(/\.git$/i, "");
  const skillFilter = shorthand[3];
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new SokamiError(SkillErrorCode.invalidSource, `Invalid repository shorthand "${input}".`);
  }
  return {
    input,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    host: "github.com",
    ...(skillFilter !== undefined ? { skillFilter } : {}),
  };
}

/** Resolves `host` via DNS and fails closed if any returned address is loopback, private, link-local, or reserved. */
export async function assertPublicRemoteHost(host: string): Promise<void> {
  assertHostnameAllowed(host);
  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bareHost) !== 0) return;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(bareHost, { all: true, verbatim: true });
  } catch (error) {
    throw new SokamiError(
      SkillErrorCode.readFailed,
      `Failed to resolve remote skill host "${host}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (records.length === 0) {
    throw new SokamiError(SkillErrorCode.readFailed, `DNS lookup returned no addresses for "${host}".`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new SokamiError(
        SkillErrorCode.invalidSource,
        `Refusing remote skill host "${host}" resolving to private/loopback address ${rec.address}.`,
      );
    }
  }
}

export function validateRemoteGitRef(ref: string | undefined): string | undefined {
  if (ref === undefined) return undefined;
  const trimmed = ref.trim();
  if (trimmed === "") return undefined;
  if (!SAFE_GIT_REF_RE.test(trimmed) || trimmed.includes("..")) {
    throw new SokamiError(SkillErrorCode.invalidSource, `Invalid remote Git ref "${ref}".`);
  }
  return trimmed;
}

/**
 * Shallow-clones a validated remote skill repository into `<dataDir>/tmp/skills-remote-<uuid>/repo`
 * using scrubbed child env, disabled hooks/fsmonitor/symlinks, and `--no-recurse-submodules`.
 */
export async function cloneRemoteSkillsRepo(options: {
  readonly cloneUrl: string;
  readonly host: string;
  readonly ref?: string;
  readonly dataDir: string;
  readonly proxy?: EffectiveProxy;
  readonly signal?: AbortSignal;
}): Promise<{ readonly stagingDir: string; readonly repoDir: string; readonly cleanup: () => void }> {
  await assertPublicRemoteHost(options.host);
  const safeRef = validateRemoteGitRef(options.ref);

  const gitBin = findExecutableOnPath("git");
  if (gitBin === null || gitBin === "") {
    throw new SokamiError(SkillErrorCode.readFailed, "Git executable not found on PATH; cannot fetch remote skill.");
  }

  const tmpRoot = join(options.dataDir, "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const stagingDir = join(tmpRoot, `skills-remote-${randomUUID().slice(0, 12)}`);
  const repoDir = join(stagingDir, "repo");
  mkdirSync(stagingDir, { recursive: true });

  const cleanup = (): void => {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const args = [
    "-c",
    `core.hooksPath=${nullDevice}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.symlinks=false",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "http.followRedirects=false",
    "-c",
    "submodule.recurse=false",
    "clone",
    "--depth=1",
    "--no-recurse-submodules",
    ...(safeRef !== undefined ? ["--branch", safeRef] : []),
    "--",
    options.cloneUrl,
    repoDir,
  ];

  const env = buildRemoteSkillCloneEnv();
  if (options.proxy !== undefined) {
    const resolvedProxy = await resolveProxyEnvVars(options.proxy, { env });
    if (resolvedProxy.mode === "direct" || resolvedProxy.mode === "custom") {
      for (const key of Object.keys(env)) {
        const upper = key.toUpperCase();
        if (upper === "HTTP_PROXY" || upper === "HTTPS_PROXY" || upper === "ALL_PROXY" || upper === "NO_PROXY") {
          delete env[key];
        }
      }
    }
    const setVar = (name: string, val: string): void => {
      env[name] = val;
      if (process.platform !== "win32") env[name.toLowerCase()] = val;
    };
    if (resolvedProxy.httpProxy !== undefined) setVar("HTTP_PROXY", resolvedProxy.httpProxy);
    if (resolvedProxy.httpsProxy !== undefined) setVar("HTTPS_PROXY", resolvedProxy.httpsProxy);
    if (resolvedProxy.allProxy !== undefined) setVar("ALL_PROXY", resolvedProxy.allProxy);
    if (resolvedProxy.noProxy !== undefined) setVar("NO_PROXY", resolvedProxy.noProxy);
  }

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(gitBin, args, {
        cwd: stagingDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let aborted = false;

      const guard = attachProcessTreeGuard(child.pid, {
        isExited: () => child.exitCode !== null || child.signalCode !== null,
      });

      const onAbort = (): void => {
        aborted = true;
        guard.terminate();
      };
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        guard.terminate();
      }, REMOTE_CLONE_TIMEOUT_MS);
      timer.unref?.();

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrChunks.length < 32) stderrChunks.push(chunk);
      });
      child.stdout.resume();

      const finishCleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        guard.close();
      };

      child.once("error", (err) => {
        finishCleanup();
        rejectPromise(
          new SokamiError(SkillErrorCode.readFailed, `Failed to spawn git: ${err.message}`, { cause: err }),
        );
      });

      child.once("close", (code) => {
        finishCleanup();
        if (aborted) {
          rejectPromise(new SokamiError(SkillErrorCode.readFailed, "Remote skill fetch was cancelled."));
          return;
        }
        if (timedOut) {
          rejectPromise(
            new SokamiError(
              SkillErrorCode.readFailed,
              `Remote skill fetch timed out after ${REMOTE_CLONE_TIMEOUT_MS}ms.`,
            ),
          );
          return;
        }
        if (code !== 0) {
          const stderr = Buffer.concat(stderrChunks).toString("utf8").trim().slice(0, 600);
          rejectPromise(
            new SokamiError(
              SkillErrorCode.readFailed,
              `git clone failed (exit ${String(code ?? "null")}): ${stderr || "unknown error"}`,
            ),
          );
          return;
        }
        resolvePromise();
      });
    });

    return { stagingDir, repoDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
