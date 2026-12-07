// Three-target multi-shape updater (`nsis` | `portable` | `zip` | `unpackaged`).
// - `nsis`: fetches `latest.yml`, verifies canonical SHA-512 on `.tmp` download (and re-verifies at install time),
//   atomic rename, opt-in silent install with `--force-run`.
// - `portable` / `zip`: read-only check against `latest.yml` (`canAutoInstall: false`), opens verified HTTPS release URL.
// - Enforces `redirect: "manual"` with same-origin HTTPS checks on every hop, bounded YAML streaming, resettable 60s
//   idle timeout during downloads, strict SemVer without downgrades, and `.exe`-only containment inside `downloadDir`.

import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { InstallMode, UpdateState } from "@sokami/desktop-native/bridge";

const REQUEST_IDLE_TIMEOUT_MS = 60_000;
const BASE_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [10, 20, 40, 60].map((m) => m * 60_000);
const MAX_YAML_BYTES = 128 * 1024;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024; // 1 GiB hard cap
const MAX_REDIRECT_HOPS = 5;
const MAX_URL_LENGTH = 2048;
const SHA512_HEX_RE = /^[0-9a-fA-F]{128}$/u;
const SHA512_B64_RE = /^[A-Za-z0-9+/]{86}==$/u;

export interface ParsedLatestYml {
  readonly version: string;
  readonly path: string;
  readonly sha512: string;
  readonly size?: number;
  readonly releaseNotesUrl?: string;
}

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

// Strict SemVer 2.0.0: no leading zeros on numeric core or numeric prerelease identifiers, no empty segments.
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (m === null) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const preRaw = m[4];
  const prerelease: (number | string)[] = [];
  if (preRaw !== undefined && preRaw !== "") {
    for (const part of preRaw.split(".")) {
      if (/^(?:0|[1-9]\d*)$/u.test(part)) {
        const num = Number(part);
        if (!Number.isSafeInteger(num)) return null;
        prerelease.push(num);
      } else {
        prerelease.push(part);
      }
    }
  }
  return { major, minor, patch, prerelease };
}

/** Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal (returns `null` if either string is invalid SemVer). */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === null || pb === null) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    if (typeof ia === "number" && typeof ib === "number") return ia > ib ? 1 : -1;
    if (typeof ia === "number") return -1;
    if (typeof ib === "number") return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function semverGt(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) === 1;
}

/** Detects Windows distribution shape cleanly from runtime layout. */
export function detectInstallMode(input: {
  readonly packaged: boolean;
  readonly execPath: string;
  readonly resourcesPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fileExists?: (path: string) => boolean;
}): InstallMode {
  if (!input.packaged) return "unpackaged";
  const portable = input.env.PORTABLE_EXECUTABLE_FILE?.trim();
  if (portable !== undefined && portable !== "") return "portable";
  const check = input.fileExists ?? existsSync;
  const installDir = dirname(input.execPath);
  const hasUninstaller = check(join(installDir, "Uninstall Sokami.exe"));
  if (hasUninstaller) return "nsis";
  return "zip";
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isAllowedLoopbackHttp(parsed: URL, allowInsecureHttp: boolean): boolean {
  return (
    allowInsecureHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  );
}

function validateReleaseUrl(raw: string | undefined, allowInsecureHttp = false): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username !== "" || parsed.password !== "") return undefined;
    if (parsed.protocol !== "https:" && !isAllowedLoopbackHttp(parsed, allowInsecureHttp)) return undefined;
    if (parsed.href.length > MAX_URL_LENGTH) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function isSafeRelativeExePath(raw: string): boolean {
  if (raw === "" || raw.length > 512) return false;
  if (raw.startsWith("/") || raw.includes("\\") || raw.includes(":") || raw.includes("?") || raw.includes("#")) {
    return false;
  }
  // Reject ASCII control characters.
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return false;
  }
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === ".." || seg.includes("\\")) return false;
  }
  const last = segments[segments.length - 1] ?? "";
  return last.toLowerCase().endsWith(".exe") && last.length > 4;
}

function isCanonicalSha512(digest: string): boolean {
  const trimmed = digest.trim();
  return SHA512_HEX_RE.test(trimmed) || SHA512_B64_RE.test(trimmed);
}

/**
 * Parses `electron-builder`'s flat `latest.yml` metadata without unsafe YAML anchors or external parsers.
 * Strips UTF-8 BOM, ignores indented block scalars (e.g. `releaseNotes: |`), scopes `- url:` entries strictly
 * to `files:`, matches `size`/`sha512` to the selected artifact path, and enforces relative `.exe` artifact paths.
 */
export function parseLatestYml(content: string): ParsedLatestYml {
  const clean = content.startsWith("\uFEFF") ? content.slice(1) : content;
  let version = "";
  let filePath = "";
  let sha512 = "";
  let releaseNotesUrl: string | undefined;
  let currentTopKey = "";
  let inBlockScalar = false;

  interface FileEntry {
    url: string;
    sha512: string;
    size?: number;
  }
  const files: FileEntry[] = [];
  let currentFile: FileEntry | null = null;

  for (const rawLine of clean.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;

    // Top-level key (column 0, non-comment).
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t") && !rawLine.startsWith("#")) {
      const topMatch = /^([A-Za-z0-9_]+):(.*)$/u.exec(rawLine);
      if (topMatch === null) {
        currentTopKey = "";
        inBlockScalar = false;
        currentFile = null;
        continue;
      }
      const key = topMatch[1] ?? "";
      const rest = (topMatch[2] ?? "").trim();
      currentTopKey = key;
      currentFile = null;
      inBlockScalar = /^[|>][+-]?\d*$/u.test(rest);
      if (inBlockScalar) continue;

      const val = unquoteYamlValue(rest);
      if (key === "version") version = val;
      else if (key === "path") filePath = val;
      else if (key === "sha512") sha512 = val;
      else if (key === "releaseNotesUrl") {
        const safeUrl = validateReleaseUrl(val, false);
        if (safeUrl !== undefined) releaseNotesUrl = safeUrl;
      }
      continue;
    }

    if (inBlockScalar || trimmed.startsWith("#")) continue;

    if (currentTopKey === "files") {
      if (trimmed.startsWith("- ")) {
        currentFile = { url: "", sha512: "" };
        files.push(currentFile);
        const itemRest = trimmed.slice(2).trim();
        if (itemRest.startsWith("url:")) currentFile.url = unquoteYamlValue(itemRest.slice("url:".length));
        else if (itemRest.startsWith("sha512:"))
          currentFile.sha512 = unquoteYamlValue(itemRest.slice("sha512:".length));
        else if (itemRest.startsWith("size:")) {
          const parsed = Number.parseInt(unquoteYamlValue(itemRest.slice("size:".length)), 10);
          if (Number.isSafeInteger(parsed) && parsed > 0) currentFile.size = parsed;
        }
      } else if (currentFile !== null) {
        if (trimmed.startsWith("url:")) currentFile.url = unquoteYamlValue(trimmed.slice("url:".length));
        else if (trimmed.startsWith("sha512:")) currentFile.sha512 = unquoteYamlValue(trimmed.slice("sha512:".length));
        else if (trimmed.startsWith("size:")) {
          const parsed = Number.parseInt(unquoteYamlValue(trimmed.slice("size:".length)), 10);
          if (Number.isSafeInteger(parsed) && parsed > 0) currentFile.size = parsed;
        }
      }
    }
  }

  if (filePath === "" && files.length > 0) {
    filePath = files[0]?.url ?? "";
  }
  const matchedFile = files.find((f) => f.url === filePath);
  if (matchedFile !== undefined && matchedFile.sha512 !== "") {
    if (sha512 === "") sha512 = matchedFile.sha512;
    else if (sha512 !== matchedFile.sha512) {
      throw new Error("latest.yml top-level sha512 disagrees with matched files entry sha512");
    }
  }
  const size = matchedFile?.size;

  if (parseSemver(version) === null) throw new Error("latest.yml missing valid SemVer version");
  if (!isSafeRelativeExePath(filePath)) {
    throw new Error("latest.yml missing valid relative .exe artifact path");
  }
  if (!isCanonicalSha512(sha512)) throw new Error("latest.yml missing valid canonical sha512 digest");

  return {
    version,
    path: filePath,
    sha512: sha512.trim(),
    ...(size !== undefined ? { size } : {}),
    ...(releaseNotesUrl !== undefined ? { releaseNotesUrl } : {}),
  };
}

/** Verifies a downloaded file matches a canonical base64 (`86` chars + `==`) or 128-hex SHA-512 digest in constant time. */
export async function verifyFileSha512(filePath: string, expectedDigest: string): Promise<boolean> {
  const trimmed = expectedDigest.trim();
  let expected: Buffer;
  if (SHA512_HEX_RE.test(trimmed)) {
    expected = Buffer.from(trimmed, "hex");
  } else if (SHA512_B64_RE.test(trimmed)) {
    expected = Buffer.from(trimmed, "base64");
  } else {
    return false;
  }
  const hash = createHash("sha512");
  await pipeline(createReadStream(filePath), hash);
  const actual = hash.digest();
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(actual, expected);
}

function validateFeedUrl(raw: string | undefined, allowInsecureHttp: boolean): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.search !== "" || parsed.hash !== "") return null;
    if (parsed.protocol === "https:" || isAllowedLoopbackHttp(parsed, allowInsecureHttp)) {
      return parsed.href.replace(/\/+$/u, "");
    }
    return null;
  } catch {
    return null;
  }
}

function resolveArtifactUrl(normalizedFeed: string, relativePath: string): URL {
  const baseUrl = new URL(`${normalizedFeed}/`);
  // Encode segment-by-segment from decoded text so already percent-encoded paths are never double-encoded.
  const encodedPath = decodeURIComponent(relativePath)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const artifactUrl = new URL(encodedPath, baseUrl);
  if (artifactUrl.origin !== baseUrl.origin || !artifactUrl.pathname.startsWith(baseUrl.pathname)) {
    throw new Error("refusing cross-origin or out-of-prefix update artifact URL");
  }
  if (artifactUrl.username !== "" || artifactUrl.password !== "") {
    throw new Error("refusing update artifact URL with embedded credentials");
  }
  return artifactUrl;
}

function safeDownloadPath(downloadDir: string, rawPath: string): string {
  const decodedBase = basename(decodeURIComponent(rawPath));
  const cleaned = decodedBase.replace(/[^A-Za-z0-9._ -]+/gu, "_").trim();
  const safeName =
    cleaned === "" || cleaned === "." || cleaned === ".." || !cleaned.toLowerCase().endsWith(".exe")
      ? "Sokami-Setup.exe"
      : cleaned;
  const resolvedRoot = resolve(downloadDir);
  const resolvedTarget = resolve(resolvedRoot, safeName);
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  const normRoot = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  const normTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  if (!normTarget.startsWith(normRoot)) {
    throw new Error("update download path escaped download directory");
  }
  return resolvedTarget;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Default HTTPS redirect hosts permitted for GitHub Releases CDN downloads (P2-22). */
export const GITHUB_RELEASE_REDIRECT_HOSTS: readonly string[] = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

function isTrustedNotesUrl(url: string, feedOrigin: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.origin === feedOrigin) return true;
    return parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "github.com";
  } catch {
    return false;
  }
}

function pruneSupersededInstallers(downloadDir: string, keepFilePath: string | null): void {
  if (!existsSync(downloadDir)) return;
  const keepName = keepFilePath !== null ? basename(keepFilePath).toLowerCase() : null;
  try {
    for (const entry of readdirSync(downloadDir)) {
      if (!entry.toLowerCase().endsWith(".exe")) continue;
      if (keepName !== null && entry.toLowerCase() === keepName) continue;
      try {
        rmSync(join(downloadDir, entry), { force: true });
      } catch {
        // Best-effort cleanup of superseded installer binary.
      }
    }
  } catch {
    // Ignore directory listing errors.
  }
}

export async function fetchUpdateSafe(
  fetchFn: typeof fetch,
  initialUrl: string,
  allowedOrigin: string,
  allowInsecureHttp: boolean,
  options: {
    readonly headers?: Record<string, string>;
    readonly signal: AbortSignal;
    readonly allowedRedirectHosts?: ReadonlySet<string>;
  },
): Promise<Response> {
  const redirectHosts = options.allowedRedirectHosts ?? new Set(GITHUB_RELEASE_REDIRECT_HOSTS);
  let currentUrl = initialUrl;
  let sawHttps = new URL(initialUrl).protocol === "https:";
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const currentOrigin = new URL(currentUrl).origin;
    const sendHeaders = currentOrigin === allowedOrigin ? options.headers : undefined;
    const res = await fetchFn(currentUrl, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      ...(sendHeaders !== undefined ? { headers: sendHeaders } : {}),
      signal: options.signal,
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;

    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => {});
    if (location === null || location.trim() === "") {
      throw new Error(`HTTP ${res.status} redirect missing Location header`);
    }
    if (hop === MAX_REDIRECT_HOPS) {
      throw new Error("too many redirects while fetching update");
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new Error("invalid redirect Location URL");
    }
    if (nextUrl.username !== "" || nextUrl.password !== "") {
      throw new Error("refusing redirect URL with credentials");
    }
    // Strictly forbid HTTPS -> HTTP downgrades even when loopback HTTP is enabled for tests.
    if (sawHttps && nextUrl.protocol !== "https:") {
      throw new Error("refusing insecure redirect protocol downgrade");
    }
    if (nextUrl.protocol !== "https:" && !isAllowedLoopbackHttp(nextUrl, allowInsecureHttp)) {
      throw new Error("refusing insecure redirect protocol");
    }
    const isSameOrigin = nextUrl.origin === allowedOrigin;
    const isAllowedHttpsCdn = nextUrl.protocol === "https:" && redirectHosts.has(nextUrl.hostname.toLowerCase());
    if (!isSameOrigin && !isAllowedHttpsCdn) {
      throw new Error("refusing cross-origin redirect for update request");
    }
    if (nextUrl.protocol === "https:") sawHttps = true;
    currentUrl = nextUrl.href;
  }
  throw new Error("too many redirects while fetching update");
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const contentLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error("latest.yml exceeds maximum allowed size");
  }
  if (res.body === null) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("latest.yml exceeds maximum allowed size");
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("latest.yml exceeds maximum allowed size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export interface UpdateControllerOptions {
  readonly currentVersion: string;
  readonly installMode: InstallMode;
  /** Build-time update feed base URL serving `latest.yml` and release artifacts (omit when unconfigured). */
  readonly feedUrl?: string;
  /** Optional public release page fallback URL for `portable` / `zip` downloads. */
  readonly releasePageUrl?: string;
  /** Optional extra HTTPS hostnames permitted for release asset redirects (merged with GitHub Releases CDN hosts). */
  readonly allowedRedirectHosts?: readonly string[];
  /** Directory under `%LOCALAPPDATA%\Sokami\runtime\<hash>\updates` for staged NSIS downloads. */
  readonly downloadDir: string;
  /** Only for automated local HTTP unit/integration tests. Never true in production builds. */
  readonly allowInsecureHttpForTest?: boolean;
  /** Optional idle timeout override in milliseconds (defaults to 60s). */
  readonly idleTimeoutMs?: number;
  /** Launches verified NSIS installer after quitting app (invoked by `install()`). */
  readonly onLaunchInstaller: (installerPath: string, sha512: string) => Promise<void> | void;
  /** Called whenever `UpdateState` changes. */
  readonly onStateChanged: (state: UpdateState) => void;
  readonly autoCheck?: boolean;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly logWarn?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface UpdateController {
  getState(): UpdateState;
  isDownloading(): boolean;
  check(manual?: boolean): Promise<void>;
  download(expectedRevision: number): Promise<void>;
  cancelDownload(): Promise<void>;
  install(expectedRevision: number): Promise<void>;
  setAutoCheck(enabled: boolean): void;
  dispose(): void;
}

export function createUpdateController(options: UpdateControllerOptions): UpdateController {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? (() => Date.now());
  const allowInsecure = options.allowInsecureHttpForTest === true;
  const idleTimeoutMs = options.idleTimeoutMs ?? REQUEST_IDLE_TIMEOUT_MS;
  const normalizedFeed = validateFeedUrl(options.feedUrl, allowInsecure);
  const feedOrigin = normalizedFeed !== null ? new URL(`${normalizedFeed}/`).origin : null;
  const validatedReleasePage = validateReleaseUrl(options.releasePageUrl, allowInsecure);
  const allowedRedirectHosts = new Set<string>(GITHUB_RELEASE_REDIRECT_HOSTS);
  for (const host of options.allowedRedirectHosts ?? []) {
    const trimmed = host.trim().toLowerCase();
    if (trimmed !== "" && !trimmed.includes("/") && !trimmed.includes(":")) {
      allowedRedirectHosts.add(trimmed);
    }
  }

  let state: UpdateState =
    options.installMode === "unpackaged" && !allowInsecure
      ? { status: "unsupported", reason: "unpackaged", installMode: options.installMode }
      : normalizedFeed === null
        ? { status: "unsupported", reason: "unconfigured", installMode: options.installMode }
        : { status: "idle", installMode: options.installMode };

  let revision = 0;
  let candidate: {
    readonly revision: number;
    readonly parsed: ParsedLatestYml;
    readonly notesUrl: string;
    readonly downloadPageUrl: string;
  } | null = null;
  let readyFile: {
    readonly revision: number;
    readonly path: string;
    readonly version: string;
    readonly sha512: string;
    readonly notesUrl: string;
  } | null = null;
  let inflightCheck: Promise<void> | null = null;
  let checkAbort: AbortController | null = null;
  let inflightCheckManual = false;
  let downloadAbort: AbortController | null = null;
  let inflightDownload: Promise<void> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let failCount = 0;
  let autoCheck = options.autoCheck === true;
  let disposed = false;

  const setState = (next: UpdateState): void => {
    state = next;
    if (!disposed) options.onStateChanged(next);
  };

  const clearPoll = (): void => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const scheduleNextPoll = (delayMs: number): void => {
    clearPoll();
    if (disposed || !autoCheck || normalizedFeed === null || state.status === "unsupported") return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (!disposed && autoCheck) void check(false);
    }, delayMs);
    pollTimer.unref?.();
  };

  const check = async (manual = true): Promise<void> => {
    if (disposed || state.status === "unsupported" || normalizedFeed === null || feedOrigin === null) return;
    if (downloadAbort !== null) return;
    if (inflightCheck !== null) {
      if (manual) inflightCheckManual = true;
      return inflightCheck;
    }

    const prevState = state;
    const thisCheckAbort = new AbortController();
    checkAbort = thisCheckAbort;
    inflightCheckManual = manual;
    // On silent background polls, avoid flashing `checking` over an already-ready verified installer.
    if (manual || prevState.status !== "ready") {
      setState({ status: "checking", installMode: options.installMode, manual });
    }

    inflightCheck = (async () => {
      try {
        const res = await fetchUpdateSafe(fetchFn, `${normalizedFeed}/latest.yml`, feedOrigin, allowInsecure, {
          headers: { "Cache-Control": "no-cache" },
          signal: AbortSignal.any([thisCheckAbort.signal, AbortSignal.timeout(idleTimeoutMs)]),
          allowedRedirectHosts,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status} fetching latest.yml`);
        }
        const text = await readBoundedText(res, MAX_YAML_BYTES);
        if (disposed || downloadAbort !== null || thisCheckAbort.signal.aborted) return;
        const parsed = parseLatestYml(text);
        failCount = 0;

        if (!semverGt(parsed.version, options.currentVersion)) {
          candidate = null;
          if (readyFile !== null) {
            readyFile = null;
            pruneSupersededInstallers(options.downloadDir, null);
          }
          setState({ status: "idle", installMode: options.installMode, checkedAt: now() });
        } else if (
          readyFile !== null &&
          readyFile.version === parsed.version &&
          readyFile.sha512 === parsed.sha512 &&
          existsSync(readyFile.path)
        ) {
          // Preserve already-verified staged installer and its revision across routine checks.
          setState({
            status: "ready",
            installMode: "nsis",
            revision: readyFile.revision,
            version: readyFile.version,
            notesUrl: readyFile.notesUrl,
          });
        } else {
          revision += 1;
          const downloadPageUrl = validatedReleasePage ?? `${normalizedFeed}/`;
          const notesUrl =
            parsed.releaseNotesUrl !== undefined && isTrustedNotesUrl(parsed.releaseNotesUrl, feedOrigin)
              ? parsed.releaseNotesUrl
              : downloadPageUrl;
          candidate = { revision, parsed, notesUrl, downloadPageUrl };
          if (readyFile !== null) {
            readyFile = null;
            pruneSupersededInstallers(options.downloadDir, null);
          }
          setState({
            status: "available",
            installMode: options.installMode,
            revision,
            version: parsed.version,
            notesUrl,
            downloadPageUrl,
            ...(parsed.size !== undefined ? { bytes: parsed.size } : {}),
            canAutoInstall: options.installMode === "nsis",
          });
        }
        const jitter = 0.8 + Math.random() * 0.4;
        scheduleNextPoll(Math.round(BASE_POLL_INTERVAL_MS * jitter));
      } catch (err) {
        if (disposed || downloadAbort !== null || thisCheckAbort.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        options.logWarn?.("update check failed", { manual: inflightCheckManual, error: message });
        const backoff =
          BACKOFF_STEPS_MS[Math.min(failCount, BACKOFF_STEPS_MS.length - 1)] ?? BACKOFF_STEPS_MS[0] ?? 600_000;
        failCount += 1;
        // Preserve an already-verified staged installer on transient manual or background check failures.
        if (prevState.status === "ready" && readyFile !== null && existsSync(readyFile.path)) {
          setState(prevState);
        } else if (inflightCheckManual) {
          setState({ status: "error", installMode: options.installMode, stage: "check", message });
        } else {
          setState(prevState.status === "checking" ? { status: "idle", installMode: options.installMode } : prevState);
        }
        scheduleNextPoll(backoff);
      } finally {
        if (checkAbort === thisCheckAbort) checkAbort = null;
        inflightCheck = null;
        inflightCheckManual = false;
      }
    })();

    return inflightCheck;
  };

  const download = async (expectedRevision: number): Promise<void> => {
    if (disposed || normalizedFeed === null || feedOrigin === null || options.installMode !== "nsis") return;
    if (downloadAbort !== null) {
      await inflightDownload;
      return;
    }
    if (candidate === null || candidate.revision !== expectedRevision) {
      throw new Error("update candidate expired; please check again");
    }

    // Abort any in-flight `check()` so it can never overwrite the active download state.
    checkAbort?.abort();

    const target = candidate;
    const controller = new AbortController();
    downloadAbort = controller;
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("update download timed out"));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    let lastPercent = -1;
    setState({
      status: "downloading",
      installMode: "nsis",
      revision: target.revision,
      version: target.parsed.version,
      percent: 0,
    });

    let fileStream: ReturnType<typeof createWriteStream> | null = null;
    let streamError: Error | null = null;
    let tmpPath: string | null = null;
    const closeStream = async (): Promise<void> => {
      if (fileStream === null) return;
      const stream = fileStream;
      fileStream = null;
      if (stream.closed) return;
      await new Promise<void>((resolveClose) => {
        stream.once("close", resolveClose);
        stream.destroy();
      });
    };

    const runDownload = (async (): Promise<void> => {
      try {
        const artifactUrl = resolveArtifactUrl(normalizedFeed, target.parsed.path);
        mkdirSync(options.downloadDir, { recursive: true });
        const finalPath = safeDownloadPath(options.downloadDir, target.parsed.path);
        tmpPath = `${finalPath}.tmp`;
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
        armIdleTimer();
        const res = await fetchUpdateSafe(fetchFn, artifactUrl.href, feedOrigin, allowInsecure, {
          signal: controller.signal,
          allowedRedirectHosts,
        });
        if (!res.ok || res.body === null) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status} downloading update package`);
        }
        const headerLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
        const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : (target.parsed.size ?? 0);
        if (totalBytes > MAX_INSTALLER_BYTES) {
          await res.body.cancel().catch(() => {});
          throw new Error("update package exceeds size limit");
        }

        const activeStream = createWriteStream(tmpPath);
        fileStream = activeStream;
        activeStream.on("error", (err) => {
          streamError = err instanceof Error ? err : new Error(String(err));
        });

        const reader = res.body.getReader();
        let received = 0;
        try {
          while (true) {
            armIdleTimer();
            const { done, value } = await reader.read();
            if (done) break;
            if (streamError !== null) throw streamError;
            received += value.byteLength;
            if (received > MAX_INSTALLER_BYTES) {
              throw new Error("update package exceeded size limit during download");
            }
            if (!activeStream.write(value)) {
              await new Promise<void>((resolveDrain, rejectDrain) => {
                const onDrain = (): void => {
                  cleanup();
                  resolveDrain();
                };
                const onErr = (err: Error): void => {
                  cleanup();
                  rejectDrain(err);
                };
                const onAbort = (): void => {
                  cleanup();
                  rejectDrain(new Error(timedOut ? "update download timed out" : "update download cancelled"));
                };
                const cleanup = (): void => {
                  activeStream.off("drain", onDrain);
                  activeStream.off("error", onErr);
                  controller.signal.removeEventListener("abort", onAbort);
                };
                activeStream.on("drain", onDrain);
                activeStream.on("error", onErr);
                controller.signal.addEventListener("abort", onAbort, { once: true });
              });
            }
            if (totalBytes > 0) {
              const pct = Math.min(99, Math.floor((received / totalBytes) * 100));
              if (pct !== lastPercent) {
                lastPercent = pct;
                setState({
                  status: "downloading",
                  installMode: "nsis",
                  revision: target.revision,
                  version: target.parsed.version,
                  percent: pct,
                });
              }
            }
          }
          clearIdleTimer();
          if (streamError !== null) throw streamError;
          await new Promise<void>((resolveEnd, rejectEnd) => {
            const onFinish = (): void => {
              cleanup();
              resolveEnd();
            };
            const onErr = (err: Error): void => {
              cleanup();
              rejectEnd(err);
            };
            const cleanup = (): void => {
              activeStream.off("close", onFinish);
              activeStream.off("error", onErr);
            };
            activeStream.on("close", onFinish);
            activeStream.on("error", onErr);
            activeStream.end();
          });
          fileStream = null;
        } catch (err) {
          await reader.cancel().catch(() => {});
          await closeStream();
          throw err;
        } finally {
          reader.releaseLock();
        }

        const valid = await verifyFileSha512(tmpPath, target.parsed.sha512);
        if (!valid) {
          rmSync(tmpPath, { force: true });
          setState({
            status: "error",
            installMode: "nsis",
            stage: "verify",
            version: target.parsed.version,
            message: "SHA-512 checksum mismatch; update package discarded.",
          });
          return;
        }

        // Replace atomically without pre-deleting `finalPath`, then prune any superseded `.exe` files.
        renameSync(tmpPath, finalPath);
        pruneSupersededInstallers(options.downloadDir, finalPath);
        readyFile = {
          revision: target.revision,
          path: finalPath,
          version: target.parsed.version,
          sha512: target.parsed.sha512,
          notesUrl: target.notesUrl,
        };
        setState({
          status: "ready",
          installMode: "nsis",
          revision: target.revision,
          version: target.parsed.version,
          notesUrl: target.notesUrl,
        });
      } catch (err) {
        clearIdleTimer();
        await closeStream();
        try {
          if (tmpPath !== null && existsSync(tmpPath)) rmSync(tmpPath, { force: true });
        } catch {
          // Ignore cleanup errors on locked files.
        }
        if (controller.signal.aborted && !timedOut) {
          if (candidate?.revision === target.revision) {
            setState({
              status: "available",
              installMode: "nsis",
              revision: target.revision,
              version: target.parsed.version,
              notesUrl: target.notesUrl,
              downloadPageUrl: target.downloadPageUrl,
              ...(target.parsed.size !== undefined ? { bytes: target.parsed.size } : {}),
              canAutoInstall: true,
            });
          }
          return;
        }
        setState({
          status: "error",
          installMode: "nsis",
          stage: "download",
          version: target.parsed.version,
          message: timedOut ? "update download timed out" : err instanceof Error ? err.message : String(err),
        });
      } finally {
        clearIdleTimer();
        if (downloadAbort === controller) {
          downloadAbort = null;
          inflightDownload = null;
        }
      }
    })();

    inflightDownload = runDownload;
    return runDownload;
  };

  const cancelDownload = async (): Promise<void> => {
    const active = inflightDownload;
    downloadAbort?.abort();
    if (active !== null) {
      await active.catch(() => {});
    }
  };

  const install = async (expectedRevision: number): Promise<void> => {
    if (options.installMode !== "nsis") {
      throw new Error("in-app update install is only supported on NSIS installations");
    }
    if (readyFile === null || readyFile.revision !== expectedRevision || !existsSync(readyFile.path)) {
      throw new Error("no verified update package ready for this revision");
    }
    // Re-verify SHA-512 immediately before launching installer to prevent post-download TOCTOU tampering.
    const valid = await verifyFileSha512(readyFile.path, readyFile.sha512);
    if (!valid) {
      const tampered = readyFile;
      readyFile = null;
      try {
        rmSync(tampered.path, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      setState({
        status: "error",
        installMode: "nsis",
        stage: "verify",
        version: tampered.version,
        message: "SHA-512 verification failed before install; package discarded.",
      });
      throw new Error("update package failed SHA-512 verification before launch");
    }
    await options.onLaunchInstaller(readyFile.path, readyFile.sha512);
  };

  if (autoCheck && normalizedFeed !== null && state.status !== "unsupported") {
    scheduleNextPoll(30_000);
  }

  return {
    getState: () => state,
    isDownloading: () => downloadAbort !== null,
    check,
    download,
    cancelDownload,
    install,
    setAutoCheck(enabled) {
      autoCheck = enabled;
      if (enabled) scheduleNextPoll(30_000);
      else clearPoll();
    },
    dispose() {
      disposed = true;
      clearPoll();
      checkAbort?.abort();
      checkAbort = null;
      downloadAbort?.abort();
      downloadAbort = null;
    },
  };
}
