// Only NSIS with a pinned manifest key can install. Other distributions use the manual release page.
// - `nsis`: fetches `latest.yml`, verifies canonical SHA-512 on `.tmp` download (and re-verifies at install time),
//   atomic rename, opt-in silent install with `--force-run`.
// - `portable` / `zip`: read-only check against `latest.yml` (`canAutoInstall: false`), opens verified HTTPS release URL.
// - Enforces `redirect: "manual"` with same-origin HTTPS checks on every hop, bounded YAML streaming, resettable 60s
//   idle timeout during downloads, strict SemVer without downgrades, and `.exe`-only containment inside `downloadDir`.

import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, timingSafeEqual, verify } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { InstallMode, UpdateState } from "@sokami/desktop-native/bridge";
import { renameWithRetry } from "@sokami/text-io";
import { isPrivateOrLocalHostname } from "./browser-url.ts";

const REQUEST_IDLE_TIMEOUT_MS = 60_000;
const BASE_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [10, 20, 40, 60].map((m) => m * 60_000);
const MAX_YAML_BYTES = 128 * 1024;
const MAX_SIG_BYTES = 4096;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024; // 1 GiB hard cap
const MAX_REDIRECT_HOPS = 5;
const MAX_URL_LENGTH = 2048;
const SHA512_HEX_RE = /^[0-9a-fA-F]{128}$/u;
const SHA512_B64_RE = /^[A-Za-z0-9+/]{86}==$/u;
const ED25519_HEX_RE = /^[0-9a-fA-F]{128}$/u;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/u;

function normalizePem(raw: string): string {
  return raw.trim().replaceAll("\\n", "\n");
}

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
  readonly platform?: NodeJS.Platform;
  readonly execPath: string;
  readonly resourcesPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fileExists?: (path: string) => boolean;
}): InstallMode {
  if (!input.packaged) return "unpackaged";
  const platform = input.platform ?? process.platform;
  if (platform === "darwin") return "macos";
  if (platform !== "win32") return "linux";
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

/** Signs raw `latest.yml` bytes with an Ed25519 private key (PEM) and returns a canonical base64 signature. */
export function signLatestYmlPayload(payload: Uint8Array | string, privateKeyPem: string): string {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  const key = createPrivateKey(normalizePem(privateKeyPem));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 signing key");
  return sign(null, data, key).toString("base64");
}

/** Verifies a detached Ed25519 signature (base64 or 128-char hex) against exact `latest.yml` bytes. */
export function verifyLatestYmlSignature(
  payload: Uint8Array | string,
  signatureText: string,
  publicKeyPem: string,
): boolean {
  const trimmed = signatureText.trim();
  const normalizedKey = normalizePem(publicKeyPem);
  if (trimmed === "" || normalizedKey === "") return false;
  let sigBytes: Buffer;
  if (ED25519_HEX_RE.test(trimmed)) {
    sigBytes = Buffer.from(trimmed, "hex");
  } else {
    // Reject non-base64 noise before decoding.
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(trimmed)) return false;
    sigBytes = Buffer.from(trimmed, "base64");
  }
  if (sigBytes.byteLength !== 64) return false;
  try {
    const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
    const key = createPublicKey(normalizedKey);
    return key.asymmetricKeyType === "ed25519" && verify(null, data, key, sigBytes);
  } catch {
    return false;
  }
}

export interface AuthenticodeResult {
  readonly trusted: boolean;
  readonly statusCode: number;
  readonly statusHex: string;
  readonly signerSha256?: string;
  readonly reason?: string;
}

export interface VerifyAuthenticodeOptions {
  /** Optional allowlist of lowercase/uppercase 64-hex SHA-256 leaf publisher certificate thumbprints. */
  readonly allowedPublisherThumbprints?: readonly string[];
}

interface WinVerifyTrustBinding {
  readonly fileInfoSize: number;
  readonly dataSize: number;
  readonly call: (hwnd: number, actionGuid: Record<string, unknown>, data: Record<string, unknown>) => number;
  readonly extractLeafSignerSha256: (stateData: unknown) => string | undefined;
}

let cachedWinVerifyTrust: WinVerifyTrustBinding | null = null;

// WINTRUST_ACTION_GENERIC_VERIFY_V2 = {00AAC56B-CD44-11d0-8CC2-00C04FC295EE}
const WINTRUST_ACTION_GENERIC_VERIFY_V2 = {
  Data1: 0x00aac56b,
  Data2: 0xcd44,
  Data3: 0x11d0,
  Data4: [0x8c, 0xc2, 0x00, 0xc0, 0x4f, 0xc2, 0x95, 0xee],
};

async function getWinVerifyTrustBinding(): Promise<WinVerifyTrustBinding> {
  if (cachedWinVerifyTrust !== null) return cachedWinVerifyTrust;
  const koffiMod = (await import("koffi")).default;
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const wintrust = koffiMod.load(join(systemRoot, "System32", "wintrust.dll"));
  const GUID = koffiMod.struct("SOKAMI_WVT_GUID", {
    Data1: "uint32",
    Data2: "uint16",
    Data3: "uint16",
    Data4: koffiMod.array("uint8", 8),
  });
  const WINTRUST_FILE_INFO = koffiMod.struct("SOKAMI_WINTRUST_FILE_INFO", {
    cbStruct: "uint32",
    pcwszFilePath: "str16",
    hFile: "void *",
    pgKnownSubject: "void *",
  });
  const WINTRUST_DATA = koffiMod.struct("SOKAMI_WINTRUST_DATA", {
    cbStruct: "uint32",
    pPolicyCallbackData: "void *",
    pSIPClientData: "void *",
    dwUIChoice: "uint32",
    fdwRevocationChecks: "uint32",
    dwUnionChoice: "uint32",
    pFile: "SOKAMI_WINTRUST_FILE_INFO *",
    dwStateAction: "uint32",
    hWVTStateData: "void *",
    pwszURLReference: "void *",
    dwProvFlags: "uint32",
    dwUIContext: "uint32",
    pSignatureSettings: "void *",
  });
  const CERT_CONTEXT = koffiMod.struct("SOKAMI_WVT_CERT_CONTEXT", {
    dwCertEncodingType: "uint32",
    pbCertEncoded: "uint8 *",
    cbCertEncoded: "uint32",
    pCertInfo: "void *",
    hCertStore: "void *",
  });
  const CRYPT_PROVIDER_CERT = koffiMod.struct("SOKAMI_WVT_PROV_CERT", {
    cbStruct: "uint32",
    pCert: "SOKAMI_WVT_CERT_CONTEXT *",
  });
  const call = wintrust.func("__stdcall", "WinVerifyTrust", "int32", [
    "intptr",
    koffiMod.pointer(GUID),
    koffiMod.inout(koffiMod.pointer(WINTRUST_DATA)),
  ]) as (hwnd: number, actionGuid: Record<string, unknown>, data: Record<string, unknown>) => number;
  const provDataFromState = wintrust.func("__stdcall", "WTHelperProvDataFromStateData", "void *", ["void *"]) as (
    stateData: unknown,
  ) => unknown;
  const provSignerFromChain = wintrust.func("__stdcall", "WTHelperGetProvSignerFromChain", "void *", [
    "void *",
    "uint32",
    "int32",
    "uint32",
  ]) as (provData: unknown, idxSigner: number, counterSigner: number, idxCounterSigner: number) => unknown;
  const provCertFromChain = wintrust.func("__stdcall", "WTHelperGetProvCertFromChain", "void *", [
    "void *",
    "uint32",
  ]) as (provSigner: unknown, idxCert: number) => unknown;
  const extractLeafSignerSha256 = (stateData: unknown): string | undefined => {
    try {
      if (stateData === null || stateData === undefined) return undefined;
      const provData = provDataFromState(stateData);
      if (provData === null || provData === undefined) return undefined;
      const provSigner = provSignerFromChain(provData, 0, 0, 0);
      if (provSigner === null || provSigner === undefined) return undefined;
      const provCertPtr = provCertFromChain(provSigner, 0);
      if (provCertPtr === null || provCertPtr === undefined) return undefined;
      const provCert = koffiMod.decode(provCertPtr, CRYPT_PROVIDER_CERT) as { pCert?: unknown } | null;
      if (provCert?.pCert === null || provCert?.pCert === undefined) return undefined;
      const certCtx = koffiMod.decode(provCert.pCert, CERT_CONTEXT) as {
        pbCertEncoded?: unknown;
        cbCertEncoded?: number;
      } | null;
      if (
        certCtx?.pbCertEncoded === null ||
        certCtx?.pbCertEncoded === undefined ||
        typeof certCtx.cbCertEncoded !== "number" ||
        certCtx.cbCertEncoded <= 0 ||
        certCtx.cbCertEncoded > 1024 * 1024
      ) {
        return undefined;
      }
      const der = koffiMod.decode(certCtx.pbCertEncoded, "uint8", certCtx.cbCertEncoded) as Uint8Array;
      return createHash("sha256").update(Buffer.from(der)).digest("hex");
    } catch {
      return undefined;
    }
  };
  cachedWinVerifyTrust = {
    fileInfoSize: koffiMod.sizeof(WINTRUST_FILE_INFO),
    dataSize: koffiMod.sizeof(WINTRUST_DATA),
    call,
    extractLeafSignerSha256,
  };
  return cachedWinVerifyTrust;
}

/**
 * Verifies an embedded Windows Authenticode PE signature via `wintrust.dll!WinVerifyTrust` (`koffi`)
 * with cached revocation checks (`WTD_REVOKE_WHOLECHAIN | WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT`),
 * optional leaf publisher SHA-256 thumbprint pinning, and `finally`-guarded `WTD_STATEACTION_CLOSE` (clearing `pFile`).
 */
export async function verifyWindowsAuthenticode(
  filePath: string,
  options: VerifyAuthenticodeOptions = {},
): Promise<AuthenticodeResult> {
  if (process.platform !== "win32") {
    return { trusted: false, statusCode: -1, statusHex: "0xffffffff", reason: "WinVerifyTrust requires Windows" };
  }
  if (!existsSync(filePath)) {
    return { trusted: false, statusCode: -1, statusHex: "0xffffffff", reason: "Target file does not exist" };
  }
  const allowedThumbprints = (options.allowedPublisherThumbprints ?? [])
    .map((t) => t.trim().replaceAll(":", "").toLowerCase())
    .filter((t) => t !== "");
  for (const fp of allowedThumbprints) {
    if (!SHA256_HEX_RE.test(fp)) {
      return {
        trusted: false,
        statusCode: -1,
        statusHex: "0xffffffff",
        reason: "Invalid pinned Authenticode publisher SHA-256 thumbprint",
      };
    }
  }
  try {
    const binding = await getWinVerifyTrustBinding();
    const fileInfo = {
      cbStruct: binding.fileInfoSize,
      pcwszFilePath: resolve(filePath),
      hFile: null,
      pgKnownSubject: null,
    };
    const data: Record<string, unknown> = {
      cbStruct: binding.dataSize,
      pPolicyCallbackData: null,
      pSIPClientData: null,
      dwUIChoice: 2, // WTD_UI_NONE
      fdwRevocationChecks: 1, // WTD_REVOKE_WHOLECHAIN
      dwUnionChoice: 1, // WTD_CHOICE_FILE
      pFile: fileInfo,
      dwStateAction: 1, // WTD_STATEACTION_VERIFY
      hWVTStateData: null,
      pwszURLReference: null,
      // WTD_CACHE_ONLY_URL_RETRIEVAL (0x1000) | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT (0x80)
      dwProvFlags: 0x00001080,
      dwUIContext: 0,
      pSignatureSettings: null,
    };
    let status = 0xffffffff;
    let signerSha256: string | undefined;
    try {
      status = binding.call(-1, WINTRUST_ACTION_GENERIC_VERIFY_V2, data) >>> 0;
      if (status === 0 && data.hWVTStateData !== null) {
        signerSha256 = binding.extractLeafSignerSha256(data.hWVTStateData);
      }
    } finally {
      if (data.hWVTStateData !== null) {
        data.dwStateAction = 2; // WTD_STATEACTION_CLOSE
        data.pFile = null; // Avoid passing a freed marshaled pointer on close.
        try {
          binding.call(-1, WINTRUST_ACTION_GENERIC_VERIFY_V2, data);
        } catch {
          // Best-effort trust-state release.
        }
      }
    }
    const statusHex = `0x${status.toString(16).padStart(8, "0")}`;
    if (status !== 0) {
      return {
        trusted: false,
        statusCode: status,
        statusHex,
        reason: `WinVerifyTrust returned ${statusHex}`,
      };
    }
    if (allowedThumbprints.length > 0) {
      if (signerSha256 === undefined || !allowedThumbprints.includes(signerSha256)) {
        return {
          trusted: false,
          statusCode: status,
          statusHex,
          ...(signerSha256 !== undefined ? { signerSha256 } : {}),
          reason: `Authenticode publisher thumbprint mismatch (got ${signerSha256 ?? "none"})`,
        };
      }
    }
    return {
      trusted: true,
      statusCode: status,
      statusHex,
      ...(signerSha256 !== undefined ? { signerSha256 } : {}),
    };
  } catch (error) {
    return {
      trusted: false,
      statusCode: -1,
      statusHex: "0xffffffff",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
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
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

function isTrustedNotesUrl(url: string, feedOrigin: string, releasePageUrl?: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.origin === feedOrigin) return true;
    if (releasePageUrl !== undefined) {
      const releaseParsed = new URL(releasePageUrl);
      if (
        parsed.origin === releaseParsed.origin &&
        parsed.pathname.startsWith(releaseParsed.pathname.replace(/\/releases.*$/u, "/"))
      ) {
        return true;
      }
    }
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "github.com" &&
      /^\/mashiro0619\/sokami(?:\/|$)/iu.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

function pruneSupersededInstallers(downloadDir: string, keepFilePath: string | null): void {
  if (!existsSync(downloadDir)) return;
  const keepName = keepFilePath !== null ? basename(keepFilePath).toLowerCase() : null;
  try {
    for (const entry of readdirSync(downloadDir)) {
      if (!/^Sokami-Setup-[0-9a-z.+-]+\.exe$/iu.test(entry)) continue;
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

function computeAllowedOriginPathPrefix(normalizedFeed: string): string {
  const parsed = new URL(`${normalizedFeed}/`);
  // GitHub Releases `/<owner>/<repo>/releases/latest/download` redirects on-origin to `/<owner>/<repo>/releases/download/<tag>/...`.
  if (parsed.hostname.toLowerCase() === "github.com") {
    const match = /^(\/[^/]+\/[^/]+\/releases)\/latest\/download\/$/u.exec(parsed.pathname);
    if (match !== null) {
      return `${match[1]}/`;
    }
  }
  return parsed.pathname;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  return isPrivateOrLocalHostname(hostname);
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
    readonly allowedOriginPathPrefix?: string;
  },
): Promise<Response> {
  const allowedOriginHost = new URL(allowedOrigin).hostname.toLowerCase();
  const defaultRedirectHosts =
    allowedOriginHost === "github.com" ? new Set(GITHUB_RELEASE_REDIRECT_HOSTS) : new Set<string>();
  const redirectHosts = options.allowedRedirectHosts ?? defaultRedirectHosts;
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
    if (!allowInsecureHttp && isPrivateOrLoopbackHost(nextUrl.hostname)) {
      throw new Error("refusing redirect to private or loopback host");
    }
    const isSameOrigin = nextUrl.origin === allowedOrigin;
    if (
      isSameOrigin &&
      options.allowedOriginPathPrefix !== undefined &&
      !nextUrl.pathname.startsWith(options.allowedOriginPathPrefix)
    ) {
      throw new Error("refusing same-origin redirect outside allowed feed path prefix");
    }
    const isAllowedHttpsCdn =
      nextUrl.protocol === "https:" &&
      (nextUrl.port === "" || nextUrl.port === "443") &&
      redirectHosts.has(nextUrl.hostname.toLowerCase());
    if (!isSameOrigin && !isAllowedHttpsCdn) {
      throw new Error("refusing cross-origin redirect for update request");
    }
    if (nextUrl.protocol === "https:") sawHttps = true;
    currentUrl = nextUrl.href;
  }
  throw new Error("too many redirects while fetching update");
}

async function readBoundedBytes(res: Response, maxBytes: number, label = "latest.yml"): Promise<Buffer> {
  const contentLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${label} exceeds maximum allowed size`);
  }
  if (res.body === null) {
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size`);
    }
    return bytes;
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
        throw new Error(`${label} exceeds maximum allowed size`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readBoundedText(res: Response, maxBytes: number, label = "latest.yml"): Promise<string> {
  return (await readBoundedBytes(res, maxBytes, label)).toString("utf8");
}

export interface UpdateControllerOptions {
  /** The current data directory overlaps the installation. Keep all update actions manual. */
  readonly installBlocked?: boolean;
  readonly currentVersion: string;
  readonly installMode: InstallMode;
  /** Build-time update feed base URL serving `latest.yml` and release artifacts (omit when unconfigured). */
  readonly feedUrl?: string;
  /** Optional public release page fallback URL for `portable` / `zip` downloads. */
  readonly releasePageUrl?: string;
  /** Optional extra HTTPS hostnames permitted for release asset redirects (merged with GitHub Releases CDN hosts). */
  readonly allowedRedirectHosts?: readonly string[];
  /** Optional pinned Ed25519 public key (PEM) requiring a valid detached `latest.yml.sig` before accepting updates. */
  readonly ed25519PublicKeyPem?: string;
  /** When true, require a valid Windows Authenticode signature (`WinVerifyTrust`) on staged NSIS `.exe` binaries. */
  readonly requireAuthenticode?: boolean;
  /** Optional allowlist of 64-hex SHA-256 leaf publisher certificate thumbprints enforced during Authenticode checks. */
  readonly allowedPublisherThumbprints?: readonly string[];
  /** Injectable Authenticode verifier override (defaults to `verifyWindowsAuthenticode`). */
  readonly verifyAuthenticodeFn?: (filePath: string) => Promise<AuthenticodeResult>;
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
  const allowedOriginPathPrefix = normalizedFeed !== null ? computeAllowedOriginPathPrefix(normalizedFeed) : undefined;
  const validatedReleasePage = validateReleaseUrl(options.releasePageUrl, allowInsecure);
  const pinnedPublicKey =
    options.ed25519PublicKeyPem !== undefined ? normalizePem(options.ed25519PublicKeyPem) || undefined : undefined;
  const requireAuthenticode =
    options.requireAuthenticode === true || Boolean(options.allowedPublisherThumbprints?.length);
  const manualPage = validatedReleasePage ?? "https://github.com/Mashiro0619/Sokami/releases/latest";
  const canInstall =
    options.installMode === "nsis" &&
    !options.installBlocked &&
    pinnedPublicKey !== undefined &&
    normalizedFeed !== null;
  const manualOnly =
    (options.installMode === "nsis" && !canInstall) ||
    options.installMode === "macos" ||
    options.installMode === "linux";
  const allowedPublisherThumbprints = options.allowedPublisherThumbprints;
  const verifyAuthenticode =
    options.verifyAuthenticodeFn ??
    ((filePath: string) =>
      verifyWindowsAuthenticode(
        filePath,
        allowedPublisherThumbprints !== undefined ? { allowedPublisherThumbprints } : {},
      ));
  const feedOriginHost = feedOrigin !== null ? new URL(feedOrigin).hostname.toLowerCase() : null;
  const allowedRedirectHosts = new Set<string>(feedOriginHost === "github.com" ? GITHUB_RELEASE_REDIRECT_HOSTS : []);
  for (const host of options.allowedRedirectHosts ?? []) {
    const trimmed = host.trim().toLowerCase();
    if (trimmed !== "" && !trimmed.includes("/") && !trimmed.includes(":")) {
      allowedRedirectHosts.add(trimmed);
    }
  }

  let state: UpdateState =
    options.installMode === "unpackaged" && !allowInsecure
      ? { status: "unsupported", reason: "unpackaged", installMode: options.installMode }
      : manualOnly || normalizedFeed === null
        ? {
            status: "unsupported",
            reason: normalizedFeed === null ? "unconfigured" : "manual",
            installMode: options.installMode,
            downloadPageUrl: manualPage,
            architecture: process.arch,
          }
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
    state = next.status === "error" ? { ...next, downloadPageUrl: manualPage } : next;
    if (!disposed) options.onStateChanged(state);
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

    let verifyingManifest = false;
    inflightCheck = (async () => {
      try {
        const res = await fetchUpdateSafe(fetchFn, `${normalizedFeed}/latest.yml`, feedOrigin, allowInsecure, {
          headers: { "Cache-Control": "no-cache" },
          signal: AbortSignal.any([thisCheckAbort.signal, AbortSignal.timeout(idleTimeoutMs)]),
          allowedRedirectHosts,
          ...(allowedOriginPathPrefix !== undefined ? { allowedOriginPathPrefix } : {}),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status} fetching latest.yml`);
        }
        const rawBytes = await readBoundedBytes(res, MAX_YAML_BYTES, "latest.yml");
        if (disposed || downloadAbort !== null || thisCheckAbort.signal.aborted) return;
        if (pinnedPublicKey !== undefined) {
          verifyingManifest = true;
          const sigRes = await fetchUpdateSafe(fetchFn, `${normalizedFeed}/latest.yml.sig`, feedOrigin, allowInsecure, {
            headers: { "Cache-Control": "no-cache" },
            signal: AbortSignal.any([thisCheckAbort.signal, AbortSignal.timeout(idleTimeoutMs)]),
            allowedRedirectHosts,
            ...(allowedOriginPathPrefix !== undefined ? { allowedOriginPathPrefix } : {}),
          });
          if (!sigRes.ok) {
            await sigRes.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${sigRes.status} fetching required latest.yml.sig`);
          }
          const sigText = await readBoundedText(sigRes, MAX_SIG_BYTES, "latest.yml.sig");
          if (disposed || downloadAbort !== null || thisCheckAbort.signal.aborted) return;
          if (!verifyLatestYmlSignature(rawBytes, sigText, pinnedPublicKey)) {
            throw new Error("latest.yml Ed25519 signature verification failed");
          }
        }
        const text = rawBytes.toString("utf8");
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
          const downloadPageUrl = manualPage;
          const notesUrl =
            pinnedPublicKey !== undefined &&
            parsed.releaseNotesUrl !== undefined &&
            isTrustedNotesUrl(parsed.releaseNotesUrl, feedOrigin, downloadPageUrl)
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
            canAutoInstall: canInstall,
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
        if (verifyingManifest) {
          candidate = null;
          readyFile = null;
          setState({ status: "error", installMode: options.installMode, stage: "verify", message });
        } else if (prevState.status === "ready" && readyFile !== null && existsSync(readyFile.path)) {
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
    if (disposed || !canInstall || normalizedFeed === null || feedOrigin === null)
      throw new Error("A signed NSIS update channel is required");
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
        tmpPath = `${finalPath}.${randomUUID()}.tmp`;
        armIdleTimer();
        const res = await fetchUpdateSafe(fetchFn, artifactUrl.href, feedOrigin, allowInsecure, {
          signal: controller.signal,
          allowedRedirectHosts,
          ...(allowedOriginPathPrefix !== undefined ? { allowedOriginPathPrefix } : {}),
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

        const activeStream = createWriteStream(tmpPath, { flags: "wx" });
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

        controller.signal.throwIfAborted();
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
        if (requireAuthenticode) {
          const sigCheck = await verifyAuthenticode(tmpPath);
          if (!sigCheck.trusted) {
            rmSync(tmpPath, { force: true });
            setState({
              status: "error",
              installMode: "nsis",
              stage: "verify",
              version: target.parsed.version,
              message: `Authenticode signature verification failed (${sigCheck.statusHex}); update package discarded.`,
            });
            return;
          }
        }

        controller.signal.throwIfAborted();
        // Replace atomically without pre-deleting `finalPath`, retrying transient Windows Defender locks (F-P1-87).
        await renameWithRetry(tmpPath, finalPath);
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
    if (disposed || !canInstall || options.installMode !== "nsis") {
      throw new Error("in-app update install is only supported on NSIS installations");
    }
    if (readyFile === null || readyFile.revision !== expectedRevision || !existsSync(readyFile.path)) {
      throw new Error("no verified update package ready for this revision");
    }
    // Re-verify SHA-512 immediately before launching installer to prevent post-download TOCTOU tampering.
    const selected = readyFile;
    const ensureCurrent = () => {
      if (disposed || selected !== readyFile || state.status !== "ready" || state.revision !== expectedRevision)
        throw new Error("The selected update changed during verification");
    };
    const valid = await verifyFileSha512(selected.path, selected.sha512);
    ensureCurrent();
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
    if (requireAuthenticode) {
      const sigCheck = await verifyAuthenticode(selected.path);
      ensureCurrent();
      if (!sigCheck.trusted) {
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
          message: `Authenticode verification failed before install (${sigCheck.statusHex}); package discarded.`,
        });
        throw new Error(`update package failed Authenticode verification before launch (${sigCheck.statusHex})`);
      }
    }
    await options.onLaunchInstaller(selected.path, selected.sha512);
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
