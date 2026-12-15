// On-demand `agent-desktop` binary locator & SHA-256 verified `.tar.gz` downloader into `<dataDir>/computer-use/bin/<version>/`.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { SokamiError } from "@sokami/contracts";
import { findExecutableOnPath } from "@sokami/process-tree";
import tarStream from "tar-stream";
import { type ComputerUseBinarySource, ComputerUseErrorCode, type ComputerUseInstallResult } from "./protocol.ts";

export const RECOMMENDED_AGENT_DESKTOP_VERSION = "1.4.1";
const MAX_EXTRACTED_BYTES = 64 * 1024 * 1024;

export interface ResolvedBinary {
  readonly found: boolean;
  readonly path: string | null;
  readonly source: ComputerUseBinarySource;
}

export function executableFilename(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "agent-desktop.exe" : "agent-desktop";
}

/** Expected executable & colocated helper filenames inside upstream `agent-desktop` CLI release tarballs. */
export function allowedArchiveFiles(platform: NodeJS.Platform = process.platform): ReadonlySet<string> {
  if (platform === "win32") return new Set(["agent-desktop.exe"]);
  if (platform === "darwin") return new Set(["agent-desktop", "agent-desktop-macos-helper"]);
  if (platform === "linux") return new Set(["agent-desktop", "agent-desktop-linux-clipboard-owner"]);
  return new Set([executableFilename(platform)]);
}

export function managedBinaryDir(dataDir: string, version: string): string {
  return join(dataDir, "computer-use", "bin", version);
}

/** Resolves `agent-desktop` in priority order: configured setting -> managed versioned dir -> PATH. */
export async function resolveAgentDesktopBinary(options: {
  readonly configuredPath?: string;
  readonly dataDir: string;
  readonly platform?: NodeJS.Platform;
}): Promise<ResolvedBinary> {
  const platform = options.platform ?? process.platform;
  const exeName = executableFilename(platform);

  const configured = options.configuredPath?.trim();
  if (configured !== undefined && configured !== "") {
    if (existsSync(configured)) {
      return { found: true, path: configured, source: "configured" };
    }
  }

  const binRoot = join(options.dataDir, "computer-use", "bin");
  const recommendedCandidate = join(binRoot, RECOMMENDED_AGENT_DESKTOP_VERSION, exeName);
  if (existsSync(recommendedCandidate)) {
    return { found: true, path: recommendedCandidate, source: "managed" };
  }

  const versions = await readdir(binRoot).catch(() => [] as string[]);
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const ver of versions) {
    const candidate = join(binRoot, ver, exeName);
    if (existsSync(candidate)) {
      return { found: true, path: candidate, source: "managed" };
    }
  }

  const onPath = findExecutableOnPath("agent-desktop");
  if (onPath !== undefined && onPath !== "") {
    return { found: true, path: onPath, source: "path" };
  }

  return { found: false, path: null, source: "missing" };
}

/** Upstream release CLI archive names (`.tar.gz`, matching `vercel-labs/agent-desktop` release workflow). */
export function defaultReleaseAssetName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "win32") {
    if (arch === "x64") return `agent-desktop-v${version}-x86_64-pc-windows-msvc.tar.gz`;
    if (arch === "arm64") return `agent-desktop-v${version}-aarch64-pc-windows-msvc.tar.gz`;
    return null;
  }
  if (platform === "darwin") {
    if (arch === "arm64") return `agent-desktop-v${version}-aarch64-apple-darwin.tar.gz`;
    if (arch === "x64") return `agent-desktop-v${version}-x86_64-apple-darwin.tar.gz`;
    return null;
  }
  if (platform === "linux") {
    if (arch === "x64") return `agent-desktop-v${version}-x86_64-unknown-linux-gnu.tar.gz`;
    if (arch === "arm64") return `agent-desktop-v${version}-aarch64-unknown-linux-gnu.tar.gz`;
    return null;
  }
  return null;
}

function isGzipBytes(bytes: Buffer): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Extracts allowed executable + platform helpers safely from a verified `.tar.gz` buffer. */
async function extractAgentDesktopTarGz(archiveBytes: Buffer, platform: NodeJS.Platform): Promise<Map<string, Buffer>> {
  const allowed = allowedArchiveFiles(platform);
  const files = new Map<string, Buffer>();
  let totalExtracted = 0;

  const extract = tarStream.extract();
  extract.on("entry", (header, stream, next) => {
    const rawName = header.name.replaceAll("\\", "/").replace(/^\.\//, "");
    if (header.type === "directory") {
      stream.resume();
      next();
      return;
    }
    if (header.type !== "file") {
      stream.resume();
      next(new Error(`Refusing non-regular tar entry "${header.name}" (${header.type})`));
      return;
    }
    const normalized = posix.normalize(rawName);
    if (normalized.startsWith("/") || normalized.startsWith("..") || normalized.includes("/../")) {
      stream.resume();
      next(new Error(`Refusing unsafe tar entry path "${header.name}"`));
      return;
    }
    const fileName = basename(normalized);
    if (fileName !== normalized || !allowed.has(fileName)) {
      stream.resume();
      next(new Error(`Unexpected archive entry "${header.name}" for platform ${platform}`));
      return;
    }

    const chunks: Buffer[] = [];
    stream.on("data", (chunk: unknown) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      totalExtracted += buf.byteLength;
      if (totalExtracted > MAX_EXTRACTED_BYTES) {
        stream.destroy(new Error(`Extracted agent-desktop archive exceeds ${MAX_EXTRACTED_BYTES} byte limit`));
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", () => {
      files.set(fileName, Buffer.concat(chunks));
      next();
    });
    stream.on("error", (err) => {
      next(err);
    });
  });

  await pipeline(Readable.from(archiveBytes), createGunzip(), extract);

  const mainExe = executableFilename(platform);
  if (!files.has(mainExe)) {
    throw new Error(`Archive does not contain required executable "${mainExe}"`);
  }
  return files;
}

/**
 * Downloads the native `agent-desktop` release archive (or custom executable) into
 * `<dataDir>/computer-use/bin/<version>/` with MANDATORY fail-closed SHA-256 verification against
 * `expectedSha256` or upstream `checksums.txt`.
 */
export async function installAgentDesktopBinary(options: {
  readonly dataDir: string;
  readonly version?: string;
  readonly downloadUrl?: string;
  readonly expectedSha256?: string;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}): Promise<ComputerUseInstallResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const version = (options.version?.trim() || RECOMMENDED_AGENT_DESKTOP_VERSION).replace(/^v/i, "");
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) {
    throw new SokamiError(ComputerUseErrorCode.invalidArgs, `Invalid agent-desktop version "${version}"`);
  }

  const asset = defaultReleaseAssetName(version, platform, arch);
  const customUrl = options.downloadUrl?.trim();
  if (asset === null && (customUrl === undefined || customUrl === "")) {
    throw new SokamiError(
      ComputerUseErrorCode.installFailed,
      `Unsupported platform/arch for agent-desktop: ${platform}/${arch}`,
    );
  }

  const url =
    customUrl && customUrl !== ""
      ? customUrl
      : `https://github.com/vercel-labs/agent-desktop/releases/download/v${version}/${asset}`;
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost") {
    throw new SokamiError(ComputerUseErrorCode.installFailed, `Refusing non-HTTPS binary download URL: ${url}`);
  }

  const fetchImpl = options.fetchFn ?? fetch;
  let expectedSha = options.expectedSha256?.trim().toLowerCase() ?? "";

  if (expectedSha === "") {
    if (customUrl && customUrl !== "") {
      throw new SokamiError(
        ComputerUseErrorCode.installFailed,
        "Refusing custom agent-desktop downloadUrl without an explicit expectedSha256 checksum.",
      );
    }
    if (asset !== null) {
      const sumsUrl = `https://github.com/vercel-labs/agent-desktop/releases/download/v${version}/checksums.txt`;
      const sumsRes = await fetchImpl(sumsUrl, {
        redirect: "follow",
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }).catch(() => null);
      if (!sumsRes?.ok) {
        throw new SokamiError(
          ComputerUseErrorCode.installFailed,
          `Failed to fetch agent-desktop v${version} checksums.txt (HTTP ${sumsRes?.status ?? "network error"}). Refusing unverified binary installation.`,
        );
      }
      const sumsText = await sumsRes.text();
      for (const line of sumsText.split(/\r?\n/)) {
        const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
        if (match === null) continue;
        const listedName = match[2]?.trim();
        if (listedName === asset || listedName?.endsWith(`/${asset}`)) {
          expectedSha = match[1]?.toLowerCase() ?? "";
          break;
        }
      }
    }
  }

  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new SokamiError(
      ComputerUseErrorCode.installFailed,
      `Unable to resolve a valid SHA-256 checksum for agent-desktop v${version} (${asset ?? url}). Refusing unverified installation.`,
    );
  }

  const res = await fetchImpl(url, {
    redirect: "follow",
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    throw new SokamiError(
      ComputerUseErrorCode.installFailed,
      `Failed to download agent-desktop v${version} (HTTP ${res.status}). You can also install via \`npm install -g agent-desktop\` or set \`computer-use.binaryPath\`.`,
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength < 64) {
    throw new SokamiError(
      ComputerUseErrorCode.installFailed,
      "Downloaded agent-desktop artifact is unexpectedly empty.",
    );
  }

  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== expectedSha) {
    throw new SokamiError(
      ComputerUseErrorCode.installFailed,
      `SHA-256 checksum mismatch for agent-desktop v${version}: expected ${expectedSha}, got ${actualSha}`,
    );
  }

  const isTarGz = parsedUrl.pathname.toLowerCase().endsWith(".tar.gz") || isGzipBytes(bytes);
  let extractedFiles: Map<string, Buffer>;
  if (isTarGz) {
    try {
      extractedFiles = await extractAgentDesktopTarGz(bytes, platform);
    } catch (error) {
      throw new SokamiError(
        ComputerUseErrorCode.installFailed,
        `Failed to extract agent-desktop archive: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    extractedFiles = new Map([[executableFilename(platform), bytes]]);
  }

  const targetDir = managedBinaryDir(options.dataDir, version);
  await mkdir(targetDir, { recursive: true });
  const stageSuffix = `.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const stagedPaths: Array<{ tmp: string; final: string }> = [];

  try {
    for (const [fileName, fileBytes] of extractedFiles) {
      const finalPath = join(targetDir, fileName);
      const tmpPath = `${finalPath}${stageSuffix}`;
      stagedPaths.push({ tmp: tmpPath, final: finalPath });
      await writeFile(tmpPath, fileBytes);
      if (platform !== "win32") {
        await chmod(tmpPath, 0o755);
      }
    }
    for (const pair of stagedPaths) {
      await rename(pair.tmp, pair.final);
    }
    const finalExe = join(targetDir, executableFilename(platform));
    const st = await stat(finalExe);
    if (!st.isFile()) {
      throw new Error("installed executable path is not a regular file");
    }
    return {
      ok: true,
      binaryPath: finalExe,
      version,
      sha256: actualSha,
    };
  } catch (error) {
    for (const pair of stagedPaths) {
      await rm(pair.tmp, { force: true }).catch(() => {});
    }
    throw new SokamiError(
      ComputerUseErrorCode.installFailed,
      `Failed to write managed agent-desktop binary: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
