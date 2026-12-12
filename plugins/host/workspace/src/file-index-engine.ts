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
  return scoreFile(lower, lower.slice(slash + 1), isHidden(lower, slash), query.toLowerCase().replaceAll("\\", "/"));
}

function isHidden(path: string, slash: number): boolean {
  const dot = path.indexOf("/.");
  return slash >= 0 && (path.startsWith(".") || (dot >= 0 && dot < slash));
}

function scoreFile(lower: string, base: string, inHiddenDir: boolean, query: string): number {
  if (!query) return 1;
  const queryTargetsHidden = query.startsWith(".") || query.includes("/.");
  const hiddenPenalty = inHiddenDir && !queryTargetsHidden ? 80 : 0;

  if (base === query) return Math.max(1, 1000 - hiddenPenalty);
  if (base.startsWith(query)) return Math.max(1, 800 - base.length - hiddenPenalty);
  const baseIdx = base.indexOf(query);
  if (baseIdx !== -1) return Math.max(1, 600 - baseIdx - base.length * 0.1 - hiddenPenalty);
  const pathIdx = lower.indexOf(query);
  if (pathIdx !== -1) return Math.max(1, 400 - pathIdx - lower.length * 0.05 - hiddenPenalty);

  // Ordered subsequence match is restricted to the filename (unless the query includes `/`)
  // so long queries like `license` never match unrelated paths like `plugins/.../conversation/src/errors.ts`.
  // Try each start position of `query[0]` and exempt jumps onto token boundaries (`-`, `_`, `.`, `/`)
  // so abbreviations such as `cpal` -> `command-palette.tsx` match cleanly while noisy mid-word spans are rejected.
  const hasSlash = query.includes("/");
  const target = hasSlash ? lower : base;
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

function scoreReference(pathLower: string, baseLower: string, inHiddenDir: boolean, q: string): number {
  const queryTargetsHidden = q.startsWith(".") || q.includes("/.");
  const hiddenPenalty = inHiddenDir && !queryTargetsHidden ? 120 : 0;
  if (q === "") return Math.max(1, 100 - Math.min(90, pathLower.split("/").length * 5) - (inHiddenDir ? 40 : 0));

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

interface Row extends IndexedPath {
  mask: number;
  lower: string;
  base: string;
  hidden: boolean;
  mentionable: boolean;
}

interface Match {
  row: Row;
  score: number;
}

// Keep only the first K, with a deterministic tie-break independent of rg's thread order.
function insert(top: Match[], row: Row, score: number, limit: number): void {
  const last = top[limit - 1];
  if (last && (last.score > score || (last.score === score && last.row.path <= row.path))) return;
  let low = 0,
    high = top.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const other = top[mid];
    if (other && (other.score > score || (other.score === score && other.row.path < row.path))) low = mid + 1;
    else high = mid;
  }
  top.splice(low, 0, { row, score });
  if (top.length > limit) top.pop();
}

export class FileCatalog {
  private readonly db = new DatabaseSync(":memory:");
  private readonly rows: Array<Row | undefined> = [];
  private readonly dirs = new Set<string>();
  private readonly append;
  private readonly remove;
  private readonly prefix;
  bytes = 0;

  constructor() {
    this.db.exec("CREATE TABLE names(path TEXT PRIMARY KEY, slot INTEGER NOT NULL) WITHOUT ROWID");
    this.append = this.db.prepare("INSERT INTO names(path, slot) VALUES (?, ?)");
    this.remove = this.db.prepare("DELETE FROM names WHERE path = ? RETURNING slot");
    this.prefix = this.db.prepare("DELETE FROM names WHERE path >= ? AND path < ? RETURNING slot");
  }

  close(): void {
    this.rows.length = 0;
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

  private add(path: string, kind: Row["kind"]): void {
    const lower = path.toLowerCase();
    const slash = lower.lastIndexOf("/");
    const normalized = process.platform === "win32" ? lower : path;
    this.append.run(path, this.rows.length);
    this.rows.push({
      kind,
      path,
      lower,
      mask: characterMask(lower),
      base: lower.slice(slash + 1),
      hidden: isHidden(lower, slash),
      mentionable: !HIDDEN_FROM_MENTIONS.test(kind === "dir" ? `${normalized}/` : normalized),
    });
    // Account for SQLite's path, the original and folded strings, slots, object and directory-set overhead.
    this.bytes += 200 + path.length * 7;
  }

  removePath(path: string): void {
    const row = this.remove.get(path);
    if (!row) return;
    this.rows[Number(row.slot)] = undefined;
    if (!this.dirs.delete(path)) return;
    for (const child of this.prefix.iterate(`${path}/`, `${path}0`)) {
      const entry = this.rows[Number(child.slot)];
      if (entry?.kind === "dir") this.dirs.delete(entry.path);
      this.rows[Number(child.slot)] = undefined;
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
    for (let i = 0; i < this.rows.length; i++) {
      if ((i & 511) === 0 && Atomics.load(cancelled, 0)) throw new Error("Query cancelled");
      const row = this.rows[i];
      if (!row || (row.mask & required) !== required || q.length > row.lower.length) continue;
      let score: number;
      if (input.kind === "quick") {
        if (row.kind !== "file") continue;
        score = scoreFile(row.lower, row.base, row.hidden, q);
      } else {
        if (!row.mentionable) continue;
        if (prefix) {
          if (!row.path.startsWith(prefix)) continue;
          const relative = row.lower.slice(foldedPrefix.length);
          const slash = relative.lastIndexOf("/");
          score =
            q === ""
              ? slash !== -1
                ? 100
                : row.kind === "dir"
                  ? 900
                  : 800
              : scoreReference(relative, row.base, isHidden(relative, slash), q);
          if (score >= 0 && slash === -1) score += 50;
        } else {
          score = scoreReference(row.lower, row.base, row.hidden, q);
          if (score >= 0 && row.kind === "file") score += 5;
        }
      }
      if (score < 0) continue;
      total++;
      insert(top, row, score, input.limit);
    }
    return { entries: top.map(({ row }) => ({ kind: row.kind, path: row.path })), truncated: total > input.limit };
  }
}
