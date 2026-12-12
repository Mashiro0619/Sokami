// Symlink-safe transparent Markdown storage for `<dataDir>/memory/` and `<dataDir>/projects/<projectId>/memory/`.

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, join, parse, relative, resolve } from "node:path";
import { type ProjectId, SokamiError } from "@sokami/contracts";
import {
  isWithinPath as isWithinDir,
  slicePrefixSafe,
  sliceSuffixSafe,
  atomicWriteUtf8Sync as writeFileAtomicSync,
} from "@sokami/text-io";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  type MemoryDocument,
  MemoryErrorCode,
  type MemoryScope,
  type MemorySummary,
  type MemoryType,
} from "./protocol.ts";

export const MEMORY_INDEX_FILENAME = "MEMORY.md";
export const MAX_INDEX_LINES = 160;
export const MAX_INDEX_BYTES = 6 * 1024;
const VALID_TYPES = new Set<MemoryType>(["user", "feedback", "project", "reference"]);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const WINDOWS_RESERVED_SLUG_RE = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9]|lpt[0-9])$/i;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_TOKEN_RE = /[\p{L}\p{N}]+/gu;

export { slicePrefixSafe, sliceSuffixSafe };

/** Normalizes text (lowercase, punctuation stripped, whitespace collapsed) for anti-resurrection matching. */
export function normalizeMemoryForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalizes text & computes a stable SHA-256 hash used by anti-resurrection tombstones. */
export function computeMemoryContentHash(title: string, body: string): string {
  const normalized = `${normalizeMemoryForMatch(title)}\n${normalizeMemoryForMatch(body)}`;
  return createHash("sha256").update(normalized).digest("hex");
}

function tokenizeMemoryForSimilarity(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1 && chars[0] !== undefined) {
      tokens.add(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.add(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  const withoutCjk = lower.replace(CJK_RUN_RE, " ");
  for (const match of withoutCjk.matchAll(WORD_TOKEN_RE)) {
    if (match[0].length >= 2) tokens.add(match[0]);
  }
  return tokens;
}

/** Computes Dice similarity in `[0, 1]` on normalized word/CJK-bigram tokens for rewording detection. */
export function memoryTokenSimilarity(a: string, b: string): number {
  const setA = tokenizeMemoryForSimilarity(a);
  const setB = tokenizeMemoryForSimilarity(b);
  if (setA.size < 3 || setB.size < 3) return 0;
  let overlap = 0;
  for (const token of setA) {
    if (setB.has(token)) overlap += 1;
  }
  return (2 * overlap) / (setA.size + setB.size);
}

/** Validates and normalizes a memory topic slug (rejecting traversal, `MEMORY`, and Windows DOS device names). */
export function normalizeMemorySlug(raw: string): string {
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..") || raw.includes("\0")) {
    throw new SokamiError(MemoryErrorCode.invalidSlug, `Invalid memory slug: "${raw}"`);
  }
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (slug === "" || slug === "memory" || !SLUG_RE.test(slug) || WINDOWS_RESERVED_SLUG_RE.test(slug)) {
    throw new SokamiError(MemoryErrorCode.invalidSlug, `Invalid memory slug: "${raw}"`);
  }
  return slug;
}

export function resolveMemoryRootDir(dataDir: string, scope: MemoryScope, projectId: ProjectId | null): string {
  if (scope === "project") {
    if (projectId === null || projectId === undefined) {
      throw new SokamiError(MemoryErrorCode.notFound, "Project memory scope requires a valid projectId");
    }
    return join(dataDir, "projects", projectId, "memory");
  }
  return join(dataDir, "memory");
}

/** Expands Windows 8.3 short-name segments (e.g. `RUNNER~1` -> `runneradmin`) without dereferencing symlinks/junctions. */
function expandWin83ShortPath(rawPath: string): string {
  const abs = resolve(rawPath);
  if (process.platform !== "win32" || !abs.includes("~")) return abs;
  const { root } = parse(abs);
  const parts = abs
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const candidate = join(cur, part);
    try {
      const lst = lstatSync(candidate);
      if (!lst.isSymbolicLink() && part.includes("~")) {
        const longName = basename(realpathSync.native(candidate));
        cur = join(cur, longName !== "" ? longName : part);
      } else {
        cur = candidate;
      }
    } catch {
      return join(cur, ...parts.slice(i));
    }
  }
  return cur;
}

/** Verifies every existing segment from `dataDir` down to `rootDir` is free of symlinks/junctions. */
function assertNoSymlinkAncestors(dataDir: string, rootDir: string): void {
  const absData = expandWin83ShortPath(dataDir);
  const absRoot = expandWin83ShortPath(rootDir);
  if (!isWithinDir(absRoot, absData)) {
    throw new SokamiError(MemoryErrorCode.unsafePath, `Memory root "${rootDir}" escapes data directory`);
  }
  try {
    const dataLst = lstatSync(absData);
    if (dataLst.isSymbolicLink()) {
      throw new SokamiError(MemoryErrorCode.unsafePath, `Data directory "${absData}" cannot be a symbolic link`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const rel = relative(absData, absRoot);
  if (rel === "" || rel === ".") return;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = absData;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const lst = lstatSync(cursor);
      if (lst.isSymbolicLink()) {
        throw new SokamiError(MemoryErrorCode.unsafePath, `Memory ancestor "${cursor}" cannot be a symbolic link`);
      }
      if (!lst.isDirectory()) {
        throw new SokamiError(MemoryErrorCode.unsafePath, `Memory ancestor "${cursor}" is not a directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw error;
    }
  }
}

function resolveSafeRoot(rootDir: string, create: true, dataDir?: string): string;
function resolveSafeRoot(rootDir: string, create: false, dataDir?: string): string | null;
function resolveSafeRoot(rootDir: string, create: boolean, dataDir?: string): string | null {
  if (dataDir !== undefined) assertNoSymlinkAncestors(dataDir, rootDir);
  if (create) mkdirSync(rootDir, { recursive: true });
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(rootDir);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new SokamiError(
      MemoryErrorCode.unsafePath,
      create
        ? `Memory root "${rootDir}" cannot be a symbolic link`
        : `Memory root "${rootDir}" is not a safe directory`,
    );
  }
  const rootReal = realpathSync.native(rootDir);
  if (dataDir !== undefined && !isWithinDir(rootReal, realpathSync.native(dataDir))) {
    throw new SokamiError(MemoryErrorCode.unsafePath, `Memory root realpath "${rootReal}" escapes data directory`);
  }
  return rootReal;
}

export function ensureSafeRoot(rootDir: string, dataDir?: string): string {
  return resolveSafeRoot(rootDir, true, dataDir);
}

function resolveExistingSafeRoot(rootDir: string, dataDir?: string): string | null {
  return resolveSafeRoot(rootDir, false, dataDir);
}

function assertSafeMemoryFile(rootReal: string, filePath: string): void {
  const resolved = resolve(filePath);
  if (!isWithinDir(resolved, rootReal)) {
    throw new SokamiError(MemoryErrorCode.unsafePath, "Memory path escapes managed memory directory");
  }
  try {
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      throw new SokamiError(MemoryErrorCode.unsafePath, `Refusing to read/write symbolic link "${resolved}"`);
    }
    if (lst.isDirectory()) {
      throw new SokamiError(MemoryErrorCode.unsafePath, `Refusing to read/write directory "${resolved}"`);
    }
    const real = realpathSync.native(resolved);
    if (!isWithinDir(real, rootReal)) {
      throw new SokamiError(MemoryErrorCode.unsafePath, "Memory target realpath escapes managed memory directory");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
}

function parseTopicMarkdown(
  raw: string,
  slug: string,
): { name: string; description: string; type: MemoryType; body: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Empty frontmatter (`---\n---` at EOF or followed by newline)
  const emptyFmMatch = /^---\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (emptyFmMatch !== null) {
    return { name: slug, description: "", type: "project", body: (emptyFmMatch[1] ?? "").trim() };
  }
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (fmMatch !== null) {
    const fmRaw = fmMatch[1] ?? "";
    const body = (fmMatch[2] ?? "").trim();
    try {
      const fm = parseYaml(fmRaw) as Record<string, unknown> | null;
      if (fm !== null && typeof fm === "object") {
        const name = typeof fm.name === "string" && fm.name.trim() !== "" ? fm.name.trim() : slug;
        const description = typeof fm.description === "string" ? fm.description.trim() : "";
        const rawType = typeof fm.type === "string" ? fm.type.trim() : "project";
        const type: MemoryType = VALID_TYPES.has(rawType as MemoryType) ? (rawType as MemoryType) : "project";
        return { name, description, type, body };
      }
    } catch {
      // Fall through to raw body.
    }
  }
  return { name: slug, description: "", type: "project", body: normalized.trim() };
}

function formatTopicMarkdown(doc: {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
  updatedAt: number;
}): string {
  const fm = stringifyYaml({
    name: doc.name,
    description: doc.description,
    type: doc.type,
    updatedAt: new Date(doc.updatedAt).toISOString(),
  }).trimEnd();
  return `---\n${fm}\n---\n\n${doc.body.trim()}\n`;
}

/** Synthesizes concise index markdown from memory summaries without touching disk. */
export function formatMemoryIndexLines(items: readonly MemorySummary[], scope: MemoryScope): string {
  const lines: string[] = [scope === "project" ? "# Project Memory Index" : "# Global Memory Index", ""];
  let bytes = Buffer.byteLength(lines.join("\n"), "utf8");

  for (const item of items) {
    const safeName = slicePrefixSafe(item.name.replace(/\s+/g, " ").replace(/[[\]]/g, "").trim() || item.slug, 120);
    const desc = slicePrefixSafe(item.description.replace(/\s+/g, " ").trim(), 140);
    const line = `- [${safeName}](${item.slug}.md) (${item.type}): ${desc}`;
    const nextBytes = bytes + Buffer.byteLength(`${line}\n`, "utf8");
    if (lines.length >= MAX_INDEX_LINES - 1 || nextBytes > MAX_INDEX_BYTES - 80) {
      lines.push(`- ... (${items.length - (lines.length - 2)} more memories — use memory_list/memory_read)`);
      break;
    }
    lines.push(line);
    bytes = nextBytes;
  }

  return `${lines.join("\n")}\n`;
}

/** Per-service cache. Metadata detects ordinary edits, a digest avoids reparsing unchanged content on touch. */
export type MemorySummaryCache = Map<string, { stamp: string; digest: string; summary: MemorySummary }>;

/** Lists all transparent Markdown topic memories under `rootDir` (skipping symlinks, invalid slugs, and `MEMORY.md`). */
export function listMemoryFiles(
  rootDir: string,
  scope: MemoryScope,
  projectId: ProjectId | null,
  dataDir?: string,
  cache?: MemorySummaryCache,
): { items: MemorySummary[]; indexMarkdown: string } {
  let rootReal: string | null;
  try {
    rootReal = resolveExistingSafeRoot(rootDir, dataDir);
  } catch {
    return { items: [], indexMarkdown: "" };
  }
  if (rootReal === null) return { items: [], indexMarkdown: "" };

  const entries = readdirSync(rootReal, { withFileTypes: true });
  const items: MemorySummary[] = [];
  const seenSlugs = new Set<string>();

  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    if (entry.name.toLowerCase() === MEMORY_INDEX_FILENAME.toLowerCase()) continue;
    const stem = entry.name.slice(0, -3);
    const slug = stem.toLowerCase();
    // Skip non-conforming filenames (spaces, uppercase-only on case-sensitive FS, CJK stems, DOS names) cleanly.
    if (stem !== slug || slug === "memory" || !SLUG_RE.test(slug) || WINDOWS_RESERVED_SLUG_RE.test(slug)) continue;
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);

    const filePath = join(rootReal, entry.name);
    try {
      const lst = lstatSync(filePath, { bigint: true });
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const stamp = `${lst.dev}:${lst.ino}:${lst.size}:${lst.mtimeNs}:${lst.ctimeNs}`;
      const cached = cache?.get(filePath);
      if (cached?.stamp === stamp) {
        items.push(cached.summary);
        continue;
      }
      const real = realpathSync.native(filePath);
      if (!isWithinDir(real, rootReal)) continue;
      const raw = readFileSync(real, "utf8");
      const digest = cache ? createHash("sha256").update(raw).digest("hex") : "";
      const updatedAt = Math.round(Number(lst.mtimeNs) / 1_000_000);
      if (cached?.digest === digest) {
        const summary = { ...cached.summary, updatedAt };
        cache?.set(filePath, { stamp, digest, summary });
        items.push(summary);
        continue;
      }
      const parsed = parseTopicMarkdown(raw, slug);
      const fallbackDesc = slicePrefixSafe(parsed.body.split("\n", 1)[0] ?? "", 120);
      const summary = {
        scope,
        projectId,
        slug,
        name: parsed.name,
        description: parsed.description || fallbackDesc || parsed.name,
        type: parsed.type,
        updatedAt,
        filePath: real,
      };
      items.push(summary);
      if (cache) {
        if (cache.size >= 4096) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(filePath, { stamp, digest, summary });
      }
    } catch {
      // Skip unreadable entries cleanly.
    }
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug));

  const indexPath = join(rootReal, MEMORY_INDEX_FILENAME);
  let indexMarkdown = "";
  try {
    const lst = lstatSync(indexPath);
    if (!lst.isSymbolicLink() && lst.isFile()) {
      const real = realpathSync.native(indexPath);
      if (isWithinDir(real, rootReal)) {
        indexMarkdown = readFileSync(real, "utf8");
      }
    }
  } catch {
    indexMarkdown = "";
  }
  return { items, indexMarkdown };
}

export function readMemoryDocument(
  rootDir: string,
  scope: MemoryScope,
  projectId: ProjectId | null,
  rawSlug: string,
  dataDir?: string,
): MemoryDocument {
  const slug = normalizeMemorySlug(rawSlug);
  const rootReal = resolveExistingSafeRoot(rootDir, dataDir);
  if (rootReal === null) {
    throw new SokamiError(MemoryErrorCode.notFound, `Memory "${slug}" not found`);
  }
  const filePath = join(rootReal, `${slug}.md`);
  assertSafeMemoryFile(rootReal, filePath);
  if (!existsSync(filePath)) {
    throw new SokamiError(MemoryErrorCode.notFound, `Memory "${slug}" not found`);
  }
  const raw = readFileSync(filePath, "utf8");
  const parsed = parseTopicMarkdown(raw, slug);
  const st = statSync(filePath);
  return {
    scope,
    projectId,
    slug,
    name: parsed.name,
    description: parsed.description,
    type: parsed.type,
    updatedAt: Math.round(st.mtimeMs),
    filePath,
    body: parsed.body,
  };
}

/** Rebuilds concise `MEMORY.md` index strictly capped to `MAX_INDEX_LINES` / `MAX_INDEX_BYTES`. */
export function syncMemoryIndexFile(
  rootDir: string,
  scope: MemoryScope,
  projectId: ProjectId | null,
  dataDir?: string,
  summaries?: readonly MemorySummary[],
): string {
  const rootReal = ensureSafeRoot(rootDir, dataDir);
  const items = summaries ?? listMemoryFiles(rootReal, scope, projectId, dataDir).items;
  const content = formatMemoryIndexLines(items, scope);
  const indexPath = join(rootReal, MEMORY_INDEX_FILENAME);
  assertSafeMemoryFile(rootReal, indexPath);
  writeFileAtomicSync(indexPath, content);
  return content;
}

export function writeMemoryDocument(
  rootDir: string,
  input: {
    scope: MemoryScope;
    projectId: ProjectId | null;
    slug: string;
    name: string;
    description: string;
    type: MemoryType;
    body: string;
    now: number;
  },
  dataDir?: string,
): MemoryDocument {
  const slug = normalizeMemorySlug(input.slug);
  const rootReal = ensureSafeRoot(rootDir, dataDir);
  const filePath = join(rootReal, `${slug}.md`);
  assertSafeMemoryFile(rootReal, filePath);
  const content = formatTopicMarkdown({
    name: input.name.trim() || slug,
    description: input.description.trim(),
    type: input.type,
    body: input.body,
    updatedAt: input.now,
  });
  writeFileAtomicSync(filePath, content);
  syncMemoryIndexFile(rootReal, input.scope, input.projectId, dataDir);
  return {
    scope: input.scope,
    projectId: input.projectId,
    slug,
    name: input.name.trim() || slug,
    description: input.description.trim(),
    type: input.type,
    updatedAt: input.now,
    filePath,
    body: input.body.trim(),
  };
}

export function deleteMemoryDocument(
  rootDir: string,
  scope: MemoryScope,
  projectId: ProjectId | null,
  rawSlug: string,
  dataDir?: string,
): MemoryDocument {
  const existing = readMemoryDocument(rootDir, scope, projectId, rawSlug, dataDir);
  const rootReal = resolveExistingSafeRoot(rootDir, dataDir);
  if (rootReal === null) {
    throw new SokamiError(MemoryErrorCode.notFound, `Memory "${rawSlug}" not found`);
  }
  assertSafeMemoryFile(rootReal, existing.filePath);
  unlinkSync(existing.filePath);
  syncMemoryIndexFile(rootReal, scope, projectId, dataDir);
  return existing;
}

/** Caps any arbitrary `MEMORY.md` string to `MAX_INDEX_LINES` / `MAX_INDEX_BYTES` on whole lines, surrogate-safely. */
export function clampMemoryIndexForContext(markdown: string): string {
  const trimmed = markdown.trim();
  if (trimmed === "") return "";
  const allLines = trimmed.split(/\r?\n/);
  const truncatedByLines = allLines.length > MAX_INDEX_LINES;
  const kept = allLines.slice(0, MAX_INDEX_LINES);

  const suffix = "\n- ... (index truncated — use memory_list/memory_read)";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  let droppedAny = truncatedByLines;

  while (
    kept.length > 1 &&
    Buffer.byteLength(kept.join("\n"), "utf8") > MAX_INDEX_BYTES - (droppedAny ? suffixBytes : 0)
  ) {
    kept.pop();
    droppedAny = true;
  }

  let text = kept.join("\n");
  const maxAllowedWithoutSuffix = droppedAny ? Math.max(64, MAX_INDEX_BYTES - suffixBytes) : MAX_INDEX_BYTES;
  if (Buffer.byteLength(text, "utf8") > maxAllowedWithoutSuffix) {
    // Single oversized line: shrink surrogate-safely leaving room for `suffix` within `MAX_INDEX_BYTES`.
    const maxContentBytes = Math.max(64, MAX_INDEX_BYTES - suffixBytes);
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = slicePrefixSafe(text, mid);
      if (Buffer.byteLength(candidate, "utf8") <= maxContentBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    text = slicePrefixSafe(text, lo);
    droppedAny = true;
  }

  const final = droppedAny ? `${text.trimEnd()}${suffix}` : text.trim();
  return final.trim();
}
