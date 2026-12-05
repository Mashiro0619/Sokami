// Bounded 50,000-entry project file/directory walker with generation-guarded stale-while-revalidate cache and fuzzy ranking.

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { FileReferenceEntry } from "./protocol.ts";

export const MAX_INDEXED_ENTRIES = 50_000;
const MAX_GITIGNORE_BYTES = 256 * 1024;
const STALE_AFTER_MS = 10_000;

const IGNORED_DIRS = new Set([
  ".git",
  ".sokami",
  ".references",
  "node_modules",
  "dist",
  "out",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".playwright",
  ".pytest_cache",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  "release",
  ".idea",
  ".vscode",
]);

/** Reads simple root `.gitignore` directory entries (e.g. `.references/`, `tmp/`) to keep `@` mentions focused. */
async function readGitignoreDirs(rootPath: string): Promise<{ exactRel: Set<string>; anyName: Set<string> }> {
  const exactRel = new Set<string>();
  const anyName = new Set<string>();
  const gitignorePath = join(rootPath, ".gitignore");
  let content: string;
  try {
    const info = await stat(gitignorePath);
    if (!info.isFile() || info.size > MAX_GITIGNORE_BYTES) return { exactRel, anyName };
    content = await readFile(gitignorePath, "utf8");
  } catch {
    // Missing or unreadable `.gitignore` simply falls back to `IGNORED_DIRS` without aborting file indexing.
    return { exactRel, anyName };
  }
  const normalize = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
  const negatedPrefixes: string[] = [];
  const rawLines = content.split(/\r?\n/);
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line.startsWith("!")) continue;
    const target = normalize(line.slice(1).trim().replace(/^\/+/, "").replace(/\/+$/, ""));
    if (target !== "") negatedPrefixes.push(target);
  }
  const hasNegatedChild = (rel: string): boolean =>
    negatedPrefixes.some((neg) => neg === rel || neg.startsWith(`${rel}/`));

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    if (/[*?[\]]/.test(line)) continue;
    const anchored = line.startsWith("/");
    const trimmed = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (trimmed === "") continue;
    const key = normalize(trimmed);
    if (hasNegatedChild(key)) continue;
    if (anchored || trimmed.includes("/")) {
      exactRel.add(key);
    } else if (line.endsWith("/")) {
      // Skip pruning any directory name that appears as the root of a negated rule.
      if (!negatedPrefixes.some((neg) => neg === key || neg.startsWith(`${key}/`) || neg.includes(`/${key}/`))) {
        anyName.add(key);
      }
    }
  }
  return { exactRel, anyName };
}

interface CachedIndex {
  rootPath: string;
  entries: FileReferenceEntry[];
  truncated: boolean;
  builtAt: number;
  refreshing?: Promise<void> | undefined;
}

/** Walks `rootPath` up to `MAX_INDEXED_ENTRIES`, skipping ignored build/VCS directories with O(1) BFS dequeue. */
export async function walkProjectIndex(
  rootPath: string,
  maxEntries = MAX_INDEXED_ENTRIES,
): Promise<{ entries: FileReferenceEntry[]; truncated: boolean }> {
  const entries: FileReferenceEntry[] = [];
  let truncated = false;
  const gitignore = await readGitignoreDirs(rootPath);
  const queue: Array<{ abs: string; rel: string }> = [{ abs: rootPath, rel: "" }];
  let head = 0;

  while (head < queue.length && entries.length < maxEntries) {
    const current = queue[head];
    head += 1;
    if (current === undefined) break;
    let dirents: Dirent[];
    try {
      dirents = await readdir(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      if (d.isSymbolicLink()) continue;
      const name = String(d.name);
      if (d.isDirectory()) {
        const ignoreKey = process.platform === "win32" ? name.toLowerCase() : name;
        const rel = current.rel === "" ? name : `${current.rel}/${name}`;
        const relKey = process.platform === "win32" ? rel.toLowerCase() : rel;
        if (IGNORED_DIRS.has(ignoreKey) || gitignore.anyName.has(ignoreKey) || gitignore.exactRel.has(relKey)) {
          continue;
        }
        entries.push({ kind: "dir", path: rel, name });
        queue.push({ abs: join(current.abs, name), rel });
      } else if (d.isFile()) {
        const rel = current.rel === "" ? name : `${current.rel}/${name}`;
        entries.push({ kind: "file", path: rel, name });
      }
    }
  }
  if (head < queue.length) truncated = true;
  return { entries, truncated };
}

/** Fuzzy score for file paths (basename exact/prefix/substring + ordered subsequence); returns `-1` if no match. */
export function scoreFuzzyMatch(candidatePath: string, query: string): number {
  const q = query.trim().replaceAll("\\", "/").toLowerCase();
  const pathLower = candidatePath.replaceAll("\\", "/").toLowerCase();
  const inHiddenDir = pathLower
    .split("/")
    .slice(0, -1)
    .some((seg) => seg.startsWith("."));
  const queryTargetsHidden = q.startsWith(".") || q.includes("/.");
  const hiddenPenalty = inHiddenDir && !queryTargetsHidden ? 120 : 0;
  if (q === "") return Math.max(1, 100 - Math.min(90, pathLower.split("/").length * 5) - (inHiddenDir ? 40 : 0));
  const baseLower = basename(pathLower);

  if (baseLower === q) return Math.max(1, 1000 - hiddenPenalty);
  if (baseLower.startsWith(q)) return Math.max(1, 850 - (baseLower.length - q.length) - hiddenPenalty);
  const baseIdx = baseLower.indexOf(q);
  if (baseIdx !== -1) return Math.max(1, 700 - baseIdx * 2 - (baseLower.length - q.length) - hiddenPenalty);
  const pathIdx = pathLower.indexOf(q);
  if (pathIdx !== -1) return Math.max(1, 500 - pathIdx - hiddenPenalty);

  let qi = 0;
  let score = 300;
  let prevMatched = -2;
  for (let pi = 0; pi < pathLower.length && qi < q.length; pi++) {
    if (pathLower[pi] === q[qi]) {
      if (pi === prevMatched + 1) score += 12;
      if (pi === 0 || pathLower[pi - 1] === "/" || pathLower[pi - 1] === "-" || pathLower[pi - 1] === "_") {
        score += 18;
      }
      prevMatched = pi;
      qi += 1;
    }
  }
  return qi === q.length ? Math.max(1, score - pathLower.length * 0.2 - hiddenPenalty) : -1;
}

/** Plain-text fuzzy scorer for session titles (does NOT split on `/` like file `basename()`). */
export function scoreTextMatch(candidateText: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (q === "") return 100;
  const lower = candidateText.toLowerCase();
  if (lower === q) return 1000;
  if (lower.startsWith(q)) return 850 - (lower.length - q.length) * 0.5;
  const idx = lower.indexOf(q);
  if (idx !== -1) return 700 - idx * 2 - (lower.length - q.length) * 0.2;

  let qi = 0;
  let score = 300;
  let prevMatched = -2;
  for (let pi = 0; pi < lower.length && qi < q.length; pi++) {
    if (lower[pi] === q[qi]) {
      if (pi === prevMatched + 1) score += 12;
      if (pi === 0 || /[\s/_-]/.test(lower[pi - 1] ?? "")) score += 15;
      prevMatched = pi;
      qi += 1;
    }
  }
  return qi === q.length ? score - lower.length * 0.2 : -1;
}

/** Filters and ranks `entries` under optional `dirPrefix` and `query`. */
export function queryFileEntries(
  entries: readonly FileReferenceEntry[],
  options: { query?: string; dirPrefix?: string; limit?: number },
): FileReferenceEntry[] {
  const limit = Math.max(1, Math.min(200, options.limit ?? 30));
  const normalizedPrefix = options.dirPrefix?.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") ?? "";
  const prefixWithSlash = normalizedPrefix === "" ? "" : `${normalizedPrefix}/`;
  const q = (options.query ?? "").trim();

  const scored: Array<{ entry: FileReferenceEntry; score: number }> = [];
  for (const entry of entries) {
    if (prefixWithSlash !== "") {
      if (!entry.path.startsWith(prefixWithSlash)) continue;
      const subPath = entry.path.slice(prefixWithSlash.length);
      const isImmediate = !subPath.includes("/");
      const s = q === "" ? (isImmediate ? (entry.kind === "dir" ? 900 : 800) : 100) : scoreFuzzyMatch(subPath, q);
      if (s >= 0) scored.push({ entry, score: s + (isImmediate ? 50 : 0) });
    } else {
      const s = scoreFuzzyMatch(entry.path, q);
      if (s >= 0) scored.push({ entry, score: s + (entry.kind === "file" ? 5 : 0) });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  return scored.slice(0, limit).map((item) => item.entry);
}

/** Generation-guarded stale-while-revalidate workspace index cache (keyed by `ProjectId` or `SessionId`). */
export class ProjectFileIndex {
  private readonly cache = new Map<string, CachedIndex>();
  private readonly generations = new Map<string, number>();
  private globalGeneration = 0;

  private generationOf(key: string): number {
    return this.globalGeneration + (this.generations.get(key) ?? 0);
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.globalGeneration += 1;
      this.cache.clear();
    } else {
      if (this.cache.has(key) || this.generations.has(key)) {
        this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
      }
      this.cache.delete(key);
    }
  }

  /** Removes a permanently deleted project/session scope without retaining unbounded `generations` entries. */
  drop(key: string): void {
    this.cache.delete(key);
    this.generations.delete(key);
  }

  async search(
    key: string,
    rootPath: string,
    options: { query?: string; dirPrefix?: string; limit?: number },
  ): Promise<{ entries: FileReferenceEntry[]; truncated: boolean }> {
    const existing = this.cache.get(key);
    const now = Date.now();

    if (existing !== undefined && existing.rootPath === rootPath) {
      if (now - existing.builtAt >= STALE_AFTER_MS && existing.refreshing === undefined) {
        const gen = this.generationOf(key);
        existing.refreshing = walkProjectIndex(rootPath)
          .then((fresh) => {
            if (this.generationOf(key) !== gen) return;
            this.cache.set(key, {
              rootPath,
              entries: fresh.entries,
              truncated: fresh.truncated,
              builtAt: Date.now(),
            });
          })
          .catch(() => {
            existing.refreshing = undefined;
          });
      }
      return {
        entries: queryFileEntries(existing.entries, options),
        truncated: existing.truncated,
      };
    }

    const gen = this.generationOf(key);
    const built = await walkProjectIndex(rootPath);
    if (this.generationOf(key) === gen) {
      this.cache.set(key, {
        rootPath,
        entries: built.entries,
        truncated: built.truncated,
        builtAt: now,
      });
    }
    return {
      entries: queryFileEntries(built.entries, options),
      truncated: built.truncated,
    };
  }
}
