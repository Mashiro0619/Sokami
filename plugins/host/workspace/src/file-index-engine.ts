// Runs only in the file-index worker. SQLite maps canonical relative names to slots for incremental removals.
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import type { FileIndexQuery, FileIndexResult, IndexedPath } from "./find-files.ts";

/** Decode only complete --null records, even across UTF-8 and path boundaries. */
export class FileNameDecoder {
  private decoder = new StringDecoder("utf8");
  private carry = "";
  *push(chunk: Buffer): Generator<string> {
    const names = this.carry + this.decoder.write(chunk);
    let from = 0;
    for (let end = names.indexOf("\0"); end !== -1; end = names.indexOf("\0", from)) {
      const name = names.slice(from, end);
      from = end + 1;
      if (name) yield process.platform === "win32" ? name.replaceAll("\\", "/") : name;
    }
    this.carry = names.slice(from);
  }
  complete(): boolean {
    return this.carry === "" && !this.decoder.end();
  }
}

const HIDDEN_FROM_MENTIONS =
  /(?:^|\/)(?:\.sokami|dist|out|build|coverage|\.next|\.nuxt|\.turbo|\.cache|\.playwright|\.pytest_cache|target|\.venv|venv|__pycache__|release|\.idea|\.vscode)\//;

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return prev === "/" || prev === "-" || prev === "_" || prev === ".";
}

export function scoreFileMatch(relPath: string, query: string): number {
  const lower = relPath.replaceAll("\\", "/").toLowerCase();
  const slash = lower.lastIndexOf("/");
  return scoreFile(lower, slash + 1, isHidden(lower, slash), query.toLowerCase().replaceAll("\\", "/"));
}

function isHidden(path: string, slash: number): boolean {
  const dot = path.indexOf("/.");
  return slash >= 0 && (path.startsWith(".") || (dot >= 0 && dot < slash));
}

function scoreFile(lower: string, baseStart: number, inHiddenDir: boolean, query: string): number {
  if (!query) return 1;
  const queryTargetsHidden = query.startsWith(".") || query.includes("/.");
  const hiddenPenalty = inHiddenDir && !queryTargetsHidden ? 80 : 0;

  const baseLength = lower.length - baseStart;
  const match = lower.indexOf(query, baseStart);
  if (match === baseStart) return Math.max(1, (query.length === baseLength ? 1000 : 800 - baseLength) - hiddenPenalty);
  if (match !== -1) return Math.max(1, 600 - (match - baseStart) - baseLength * 0.1 - hiddenPenalty);
  const pathIdx = lower.indexOf(query);
  if (pathIdx !== -1) return Math.max(1, 400 - pathIdx - lower.length * 0.05 - hiddenPenalty);

  // Ordered subsequence match is restricted to the filename (unless the query includes `/`)
  // so long queries like `license` never match unrelated paths like `plugins/.../conversation/src/errors.ts`.
  // Try each start position of `query[0]` and exempt jumps onto token boundaries (`-`, `_`, `.`, `/`)
  // so abbreviations such as `cpal` -> `command-palette.tsx` match cleanly while noisy mid-word spans are rejected.
  const hasSlash = query.includes("/");
  const target = hasSlash ? lower : lower.slice(baseStart);
  if (query.length >= target.length) return -1;
  const firstChar = query.charAt(0);
  let best = -1;
  for (let start = target.indexOf(firstChar); start >= 0; start = target.indexOf(firstChar, start + 1)) {
    let qi = 0;
    let score = 100;
    let prevMatch = -1;
    let maxGap = 0;
    let maxInnerGap = 0;
    for (let i = start; i < target.length && qi < query.length; i += 1) {
      if (target[i] !== query[qi]) continue;
      const boundary = isWordBoundary(target, i);
      if (prevMatch === i - 1) {
        score += 12;
      } else if (prevMatch !== -1) {
        const gap = i - prevMatch - 1;
        if (gap > maxGap) maxGap = gap;
        if (!boundary && gap > maxInnerGap) maxInnerGap = gap;
      }
      if (boundary) score += 10;
      prevMatch = i;
      qi += 1;
    }
    if (qi !== query.length) break;
    if (!hasSlash && query.length >= 4 && maxInnerGap > 6) continue;
    const candidate = Math.max(1, score - Math.min(maxGap, 16) * 2 - target.length * 0.1 - hiddenPenalty);
    if (candidate > best) best = candidate;
  }
  return best;
}

function scoreReference(pathLower: string, baseStart: number, inHiddenDir: boolean, q: string): number {
  const queryTargetsHidden = q.startsWith(".") || q.includes("/.");
  const hiddenPenalty = inHiddenDir && !queryTargetsHidden ? 120 : 0;

  const extra = pathLower.length - baseStart - q.length;
  const match = pathLower.indexOf(q, baseStart);
  if (match === baseStart) return Math.max(1, (extra === 0 ? 1000 : 850 - extra) - hiddenPenalty);
  if (match !== -1) return Math.max(1, 700 - (match - baseStart) * 2 - extra - hiddenPenalty);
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

// Every possible match contains every query character, even for an ordered subsequence.
// Keep digits separate because numbered files and paths often share the same stem.
// Hash collisions only let extra paths reach the regular scorer.
function characterMask(text: string): number {
  let mask = 0;
  for (let i = 0; i < text.length; i++) {
    const value = text.charCodeAt(i);
    mask |= 1 << (value >= 48 && value <= 57 ? value - 48 : 10 + (value % 22));
  }
  return mask;
}

// A flat directory can have hundreds of thousands of files. Skip whole groups of
// strings during the mask pass and only materialize result objects for the top K.
const PAGE_SIZE = 4096;
const DIRECTORY = 1;
const HIDDEN = 2;
const EXCLUDED = 4;

class PathPage {
  readonly paths: Array<string | undefined> = [];
  readonly folded: Array<string | undefined> = [];
  readonly masks = new Int32Array(PAGE_SIZE);
  readonly flags = new Uint8Array(PAGE_SIZE);
  readonly basenameStart = new Uint32Array(PAGE_SIZE);
  readonly emptyScore = new Uint8Array(PAGE_SIZE);
}

function emptyReferenceScore(path: string, hidden: boolean): number {
  let penalty = 5;
  for (let i = path.indexOf("/"); i >= 0 && penalty < 90; i = path.indexOf("/", i + 1)) penalty += 5;
  return Math.max(1, 100 - penalty - (hidden ? 40 : 0));
}

interface Match extends IndexedPath {
  score: number;
}

function insert(top: Match[], path: string, kind: IndexedPath["kind"], score: number, limit: number): void {
  const last = top[limit - 1];
  if (last && (last.score > score || (last.score === score && last.path <= path))) return;
  let low = 0,
    high = top.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const other = top[mid];
    if (other && (other.score > score || (other.score === score && other.path < path))) low = mid + 1;
    else high = mid;
  }
  top.splice(low, 0, { path, kind, score });
  if (top.length > limit) top.pop();
}

export class FileCatalog {
  private readonly db = new DatabaseSync(":memory:");
  private readonly pages: PathPage[] = [];
  private slots = 0;
  private readonly dirs = new Set<string>();
  private readonly append;
  private readonly exists;
  private readonly remove;
  private readonly prefix;
  bytes = 0;

  constructor() {
    this.db.exec("CREATE TABLE names(path TEXT PRIMARY KEY, slot INTEGER NOT NULL) WITHOUT ROWID");
    this.append = this.db.prepare("INSERT INTO names(path, slot) VALUES (?, ?)");
    this.exists = this.db.prepare("SELECT 1 FROM names WHERE path = ?");
    this.remove = this.db.prepare("DELETE FROM names WHERE path = ? RETURNING slot");
    this.prefix = this.db.prepare("DELETE FROM names WHERE path >= ? AND path < ? RETURNING slot");
  }

  close(): void {
    this.pages.length = 0;
    this.dirs.clear();
    this.db.close();
  }

  /** Commit a decoded pipe chunk at once. Preview readers run between chunks. */
  addBatch(paths: Iterable<string>, withinBudget: () => boolean, budgetBytes = Infinity): boolean {
    this.db.exec("BEGIN");
    try {
      let count = 0;
      for (const path of paths) {
        this.addFile(path);
        if ((++count % 128 === 0 || this.bytes > budgetBytes) && !withinBudget()) return false;
      }
      return withinBudget();
    } finally {
      this.db.exec("COMMIT");
    }
  }

  // A directory never precedes one of its children in rg output. Derive it exactly once.
  addFile(path: string): void {
    let slash = path.lastIndexOf("/");
    while (slash > 0) {
      const parent = path.slice(0, slash);
      if (this.dirs.has(parent)) break;
      this.dirs.add(parent);
      this.add(parent, "dir");
      slash = parent.lastIndexOf("/");
    }
    this.add(path, "file");
  }

  /** Incrementally inserts a newly watched file path without dropping the entire catalog (F-P1-46). */
  upsertFile(path: string): void {
    const clean = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
    if (clean === "" || this.exists.get(clean) !== undefined) return;
    this.addFile(clean);
  }

  private add(path: string, kind: IndexedPath["kind"]): void {
    const lower = path.toLowerCase();
    const slash = lower.lastIndexOf("/");
    const normalized = process.platform === "win32" ? lower : path;
    const hidden = isHidden(lower, slash);
    const dir = kind === "dir";
    const excluded = HIDDEN_FROM_MENTIONS.test(dir ? `${normalized}/` : normalized);
    this.append.run(path, this.slots);
    const slot = this.slots++;
    const i = slot % PAGE_SIZE;
    const pageIndex = Math.floor(slot / PAGE_SIZE);
    let page = this.pages[pageIndex];
    if (!page) {
      page = new PathPage();
      this.pages.push(page);
    }
    page.paths.push(path);
    page.folded.push(lower);
    page.masks[i] = characterMask(lower);
    page.flags[i] = (dir ? DIRECTORY : 0) | (hidden ? HIDDEN : 0) | (excluded ? EXCLUDED : 0);
    page.basenameStart[i] = slash + 1;
    page.emptyScore[i] = emptyReferenceScore(lower, hidden);
    // Keep the conservative admission budget. Deleting a row does not release a SQLite page.
    this.bytes += 200 + path.length * 7;
  }

  private forget(slot: number) {
    const page = this.pages[Math.floor(slot / PAGE_SIZE)];
    const i = slot % PAGE_SIZE;
    const path = page?.paths[i];
    if (!page || !path) return;
    this.dirs.delete(path);
    page.paths[i] = undefined;
    page.folded[i] = undefined;
  }

  removePath(path: string): void {
    const row = this.remove.get(path);
    if (!row) return;
    const directory = this.dirs.has(path);
    this.forget(Number(row.slot));
    if (directory) {
      for (const child of this.prefix.iterate(`${path}/`, `${path}0`)) this.forget(Number(child.slot));
    }
  }

  search(input: FileIndexQuery, cancelled: Int32Array): FileIndexResult {
    const q = input.query.trim().replaceAll("\\", "/").toLowerCase();
    const dir = input.dirPrefix?.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    const prefix = dir ? `${dir}/` : "";
    const foldedPrefix = prefix.toLowerCase();
    const required = characterMask(q);
    const top: Match[] = [];
    let total = 0;
    for (const page of this.pages) {
      for (let i = 0; i < page.paths.length; i++) {
        if ((i & 511) === 0 && Atomics.load(cancelled, 0)) throw new Error("Query cancelled");
        if (((page.masks[i] ?? 0) & required) !== required) continue;
        const flags = page.flags[i] ?? 0;
        if (flags & (input.kind === "quick" ? DIRECTORY : EXCLUDED)) continue;
        const path = page.paths[i];
        const lower = page.folded[i];
        if (!path || !lower || q.length > lower.length) continue;
        const kind = flags & DIRECTORY ? "dir" : "file";
        const hidden = Boolean(flags & HIDDEN);
        let score: number;
        if (input.kind === "quick") {
          score = scoreFile(lower, page.basenameStart[i] ?? 0, hidden, q);
        } else if (prefix) {
          if (process.platform === "win32" ? !lower.startsWith(foldedPrefix) : !path.startsWith(prefix)) continue;
          const relative = lower.slice(foldedPrefix.length);
          const slash = relative.lastIndexOf("/");
          score = q
            ? scoreReference(relative, slash + 1, isHidden(relative, slash), q)
            : slash !== -1
              ? 100
              : kind === "dir"
                ? 900
                : 800;
          if (score >= 0 && slash === -1) score += 50;
        } else {
          score = q ? scoreReference(lower, page.basenameStart[i] ?? 0, hidden, q) : (page.emptyScore[i] ?? 1);
          if (score >= 0 && kind === "file") score += 5;
        }
        if (score < 0) continue;
        total++;
        insert(top, path, kind, score, input.limit);
      }
    }
    return { entries: top.map(({ kind, path }) => ({ kind, path })), truncated: total > input.limit };
  }
}
