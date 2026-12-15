// `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md` discovery:
// - Root chain: walks upward from project root to git root or home dir (bounded, strict symlink/junction containment).
// - Nested on-demand: given file paths touched by tools, checks directories strictly between file parent and project root.
// - `AGENTS.override.md` overrides same-directory `AGENTS.md` instead of concatenating both.

import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import type { DiscoveredRuleFile } from "./protocol.ts";

const MAX_UPWARD_DEPTH = 12;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;

function normalizeCompare(p: string): string {
  const cleaned = p.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function isInsideDir(target: string, root: string): boolean {
  const nt = normalizeCompare(target);
  const nr = normalizeCompare(root);
  return nt === nr || nt.startsWith(`${nr}\\`);
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/** Slices a UTF-8 buffer to at most `maxBytes` without splitting a trailing multi-byte sequence. */
function decodeUtf8Bounded(raw: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (raw.byteLength <= maxBytes) {
    return { text: raw.toString("utf8"), truncated: false };
  }
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (`10xxxxxx`).
  while (end > 0 && ((raw[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  // If the leading byte at `end` starts a multi-byte sequence that exceeds `maxBytes`, exclude it too.
  if (end > 0) {
    const prevLead = raw[end - 1] ?? 0;
    const expected = prevLead >= 0xf0 ? 4 : prevLead >= 0xe0 ? 3 : prevLead >= 0xc0 ? 2 : 1;
    if (expected > 1 && end - 1 + expected > maxBytes) {
      end -= 1;
    }
  }
  return { text: raw.subarray(0, end).toString("utf8"), truncated: true };
}

type ReadRuleOutcome =
  | { readonly kind: "missing" }
  | { readonly kind: "seen" }
  | { readonly kind: "empty"; readonly path: string }
  | { readonly kind: "file"; readonly file: DiscoveredRuleFile };

function readRuleFileIfSafe(
  dirPath: string,
  filename: "AGENTS.md" | "AGENTS.override.md" | "CLAUDE.md",
  boundaryRoot: string,
  remainingBytes: number,
  seen: ReadonlySet<string>,
): ReadRuleOutcome {
  if (remainingBytes <= 0) return { kind: "missing" };
  const candidate = join(dirPath, filename);
  if (!existsSync(candidate)) return { kind: "missing" };
  const real = safeRealpath(candidate);
  if (real === null) return { kind: "missing" };
  // Always enforce boundary containment (stops BOTH file symlinks and directory junctions pointing outside the repo!).
  if (!isInsideDir(real, boundaryRoot)) {
    return { kind: "missing" };
  }
  if (seen.has(normalizeCompare(real))) {
    return { kind: "seen" };
  }
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(real, openFlags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: "missing" };
    const limit = Math.min(MAX_FILE_BYTES, remainingBytes);
    // Read up to `limit + 1` bytes so `decodeUtf8Bounded` can inspect the trailing continuation byte
    // and never split a 3-byte CJK or 4-byte emoji code point into U+FFFD!
    const readCap = limit + 1;
    const buf = Buffer.allocUnsafe(readCap);
    let bytesRead = 0;
    while (bytesRead < readCap) {
      const n = readSync(fd, buf, bytesRead, readCap - bytesRead, null);
      if (n <= 0) break;
      bytesRead += n;
    }
    const raw = buf.subarray(0, bytesRead);
    const { text, truncated } = decodeUtf8Bounded(raw, limit);
    const content = text.trim();
    if (content === "") {
      return { kind: "empty", path: real };
    }
    return { kind: "file", file: { path: real, filename, content, truncated } };
  } catch {
    return { kind: "missing" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

/** Reads rules from a single directory, with `AGENTS.override.md` replacing same-directory `AGENTS.md`. */
function collectDirectoryRules(
  dir: string,
  boundaryRoot: string,
  remaining: number,
  seen: Set<string>,
): { files: DiscoveredRuleFile[]; consumedBytes: number } {
  const files: DiscoveredRuleFile[] = [];
  let consumedBytes = 0;

  const tryAdd = (filename: "AGENTS.md" | "AGENTS.override.md" | "CLAUDE.md"): boolean => {
    const outcome = readRuleFileIfSafe(dir, filename, boundaryRoot, remaining - consumedBytes, seen);
    if (outcome.kind === "missing") return false;
    if (outcome.kind === "seen") return true;
    if (outcome.kind === "empty") {
      // Record whitespace-only files in `seen` so huge blank files aren't re-read repeatedly,
      // while keeping `tryAdd` returning `false` so empty `AGENTS.override.md` doesn't suppress `AGENTS.md`.
      seen.add(normalizeCompare(outcome.path));
      return false;
    }
    const key = normalizeCompare(outcome.file.path);
    seen.add(key);
    consumedBytes += Buffer.byteLength(outcome.file.content, "utf8");
    files.push(outcome.file);
    return true;
  };

  // `AGENTS.override.md` takes precedence over same-directory `AGENTS.md` (override, not concatenate).
  const hasOverride = tryAdd("AGENTS.override.md");
  if (!hasOverride) {
    tryAdd("AGENTS.md");
  }
  tryAdd("CLAUDE.md");

  return { files, consumedBytes };
}

/**
 * Discovers root-chain rule files (`AGENTS.override.md` / `AGENTS.md`, `CLAUDE.md`) from `projectRoot`
 * walking upward to the enclosing git root or user home directory, returned in outer-to-inner precedence order.
 */
export function discoverRootRules(projectRoot: string): DiscoveredRuleFile[] {
  const startReal = safeRealpath(resolve(projectRoot));
  if (startReal === null) return [];

  const homeReal = safeRealpath(homedir());
  const probeChain: string[] = [];
  let cursor = startReal;
  let foundGitRoot = false;

  for (let depth = 0; depth < MAX_UPWARD_DEPTH; depth++) {
    probeChain.push(cursor);
    if (existsSync(join(cursor, ".git"))) {
      foundGitRoot = true;
      break;
    }
    if (homeReal !== null && normalizeCompare(cursor) === normalizeCompare(homeReal)) break;
    const parent = dirname(cursor);
    if (parent === cursor || parent === parse(cursor).root) break;
    cursor = parent;
  }

  // Non-Git directories stop strictly at `projectRoot` so unrelated ancestor `AGENTS.md`/`CLAUDE.md` files never leak in.
  const chain = foundGitRoot ? probeChain : [startReal];

  // Outer-to-inner order so project-specific rules override ancestor rules.
  chain.reverse();

  const seen = new Set<string>();
  const files: DiscoveredRuleFile[] = [];
  let remaining = MAX_TOTAL_BYTES;

  for (const dir of chain) {
    // Each directory in the root chain can ONLY load rule files resolving inside that directory itself
    // (defeats malicious repo symlinking `AGENTS.md -> ~/.ssh/id_rsa` or outside secrets!).
    const { files: dirFiles, consumedBytes } = collectDirectoryRules(dir, dir, remaining, seen);
    files.push(...dirFiles);
    remaining -= consumedBytes;
  }
  return files;
}

/**
 * Discovers nested subdirectory `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` files strictly inside `projectRoot`
 * along the directory chain of any `touchedPaths`, skipping anything already present in `alreadyLoadedPaths`.
 */
export function discoverNestedRules(
  projectRoot: string,
  touchedPaths: readonly string[],
  alreadyLoadedPaths: ReadonlySet<string>,
): DiscoveredRuleFile[] {
  const rootReal = safeRealpath(resolve(projectRoot));
  if (rootReal === null || touchedPaths.length === 0) return [];

  const normalizedLoaded = new Set<string>();
  for (const p of alreadyLoadedPaths) normalizedLoaded.add(normalizeCompare(p));

  const candidateDirs: string[] = [];
  const seenDirs = new Set<string>([normalizeCompare(rootReal)]);

  for (const raw of touchedPaths) {
    const absCandidate = isAbsolute(raw) ? raw : resolve(rootReal, raw);
    const targetReal = safeRealpath(absCandidate) ?? resolve(absCandidate);
    if (!isInsideDir(targetReal, rootReal)) continue;
    let isDir = false;
    try {
      isDir = statSync(targetReal).isDirectory();
    } catch {
      isDir = false;
    }
    let cursor = isDir ? targetReal : dirname(targetReal);
    const localChain: string[] = [];
    while (isInsideDir(cursor, rootReal) && normalizeCompare(cursor) !== normalizeCompare(rootReal)) {
      const key = normalizeCompare(cursor);
      if (!seenDirs.has(key)) {
        seenDirs.add(key);
        localChain.push(cursor);
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    localChain.reverse();
    candidateDirs.push(...localChain);
  }

  const out: DiscoveredRuleFile[] = [];
  let remaining = MAX_TOTAL_BYTES;

  for (const dir of candidateDirs) {
    const { files: dirFiles, consumedBytes } = collectDirectoryRules(dir, rootReal, remaining, normalizedLoaded);
    out.push(...dirFiles);
    remaining -= consumedBytes;
  }
  return out;
}

/**
 * Formats discovered rule files into a model-visible context block with clear source headers.
 * When `baseRoot` is supplied, files inside `baseRoot` use POSIX repo-relative paths (e.g. `AGENTS.md`,
 * `docs/AGENTS.md`) so the main checkout and isolated Worktrees produce byte-identical cache prefixes.
 */
export function formatRuleFilesForContext(files: readonly DiscoveredRuleFile[], baseRoot?: string): string {
  const baseReal =
    baseRoot !== undefined && baseRoot !== "" ? (safeRealpath(resolve(baseRoot)) ?? resolve(baseRoot)) : null;
  return files
    .map((file) => {
      let label = file.path;
      if (baseReal !== null && isInsideDir(file.path, baseReal)) {
        const rel = relative(baseReal, file.path).replaceAll("\\", "/");
        if (rel !== "" && !rel.startsWith("..") && !rel.includes(":")) {
          label = rel;
        }
      }
      return `# Instructions from ${label}${file.truncated ? " (truncated)" : ""}\n\n${file.content}`;
    })
    .join("\n\n---\n\n");
}
