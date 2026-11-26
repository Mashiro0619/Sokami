// Bounded 50,000-entry project file/directory walker with generation-guarded stale-while-revalidate cache and fuzzy ranking.

import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ProjectId } from "@sokami/contracts";
import type { FileReferenceEntry } from "./protocol.ts";

export const MAX_INDEXED_ENTRIES = 50_000;
const STALE_AFTER_MS = 10_000;

const IGNORED_DIRS = new Set([
  ".git",
  ".sokami",
  "node_modules",
  "dist",
  "out",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  "release",
  ".idea",
  ".vscode",
]);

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
        if (IGNORED_DIRS.has(ignoreKey)) continue;
        const rel = current.rel === "" ? name : `${current.rel}/${name}`;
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
  const q = query.trim().toLowerCase();
  if (q === "") return 100 - Math.min(90, candidatePath.split("/").length * 5);
  const pathLower = candidatePath.toLowerCase();
  const baseLower = basename(pathLower);

  if (baseLower === q) return 1000;
  if (baseLower.startsWith(q)) return 850 - (baseLower.length - q.length);
  const baseIdx = baseLower.indexOf(q);
  if (baseIdx !== -1) return 700 - baseIdx * 2 - (baseLower.length - q.length);
  const pathIdx = pathLower.indexOf(q);
  if (pathIdx !== -1) return 500 - pathIdx;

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
  return qi === q.length ? score - pathLower.length * 0.2 : -1;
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

/** Generation-guarded stale-while-revalidate project index cache. */
export class ProjectFileIndex {
  private readonly cache = new Map<ProjectId, CachedIndex>();
  private readonly generations = new Map<ProjectId, number>();
  private globalGeneration = 0;

  private generationOf(projectId: ProjectId): number {
    return this.globalGeneration + (this.generations.get(projectId) ?? 0);
  }

  invalidate(projectId?: ProjectId): void {
    if (projectId === undefined) {
      this.globalGeneration += 1;
      this.cache.clear();
    } else {
      this.generations.set(projectId, (this.generations.get(projectId) ?? 0) + 1);
      this.cache.delete(projectId);
    }
  }

  async search(
    projectId: ProjectId,
    rootPath: string,
    options: { query?: string; dirPrefix?: string; limit?: number },
  ): Promise<{ entries: FileReferenceEntry[]; truncated: boolean }> {
    const existing = this.cache.get(projectId);
    const now = Date.now();

    if (existing !== undefined && existing.rootPath === rootPath) {
      if (now - existing.builtAt >= STALE_AFTER_MS && existing.refreshing === undefined) {
        const gen = this.generationOf(projectId);
        existing.refreshing = walkProjectIndex(rootPath)
          .then((fresh) => {
            if (this.generationOf(projectId) !== gen) return;
            this.cache.set(projectId, {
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

    const gen = this.generationOf(projectId);
    const built = await walkProjectIndex(rootPath);
    if (this.generationOf(projectId) === gen) {
      this.cache.set(projectId, {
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
