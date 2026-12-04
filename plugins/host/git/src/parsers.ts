// Pure Git output parsers: porcelain v2 status, unified diff hunks, single-hunk patch extraction, branches, and worktrees.

import { createHash } from "node:crypto";
import type {
  GitBranchInfo,
  GitDiffHunk,
  GitFileEntry,
  GitFileStatusKind,
  GitStatusResult,
  GitWorktreeInfo,
} from "./protocol.ts";

function mapStatusChar(ch: string): GitFileStatusKind {
  switch (ch) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return "modified";
  }
}

/** Parses `git status --porcelain=v2 --branch -z` output into structured staged/unstaged/untracked/conflicted lists. */
export function parsePorcelainV2Status(stdout: string, repoRoot: string): GitStatusResult {
  const tokens = stdout.split("\0");
  let branch = "";
  let detached = false;
  let headSha: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const staged: GitFileEntry[] = [];
  const unstaged: GitFileEntry[] = [];
  const untracked: GitFileEntry[] = [];
  const conflicted: GitFileEntry[] = [];

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || token === "") {
      i += 1;
      continue;
    }

    if (token.startsWith("# branch.oid ")) {
      const oid = token.slice("# branch.oid ".length).trim();
      if (oid !== "(initial)") headSha = oid;
      i += 1;
      continue;
    }
    if (token.startsWith("# branch.head ")) {
      const head = token.slice("# branch.head ".length).trim();
      if (head === "(detached)") {
        detached = true;
        branch = headSha ? headSha.slice(0, 8) : "HEAD";
      } else {
        branch = head;
      }
      i += 1;
      continue;
    }
    if (token.startsWith("# branch.upstream ")) {
      upstream = token.slice("# branch.upstream ".length).trim();
      i += 1;
      continue;
    }
    if (token.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(token);
      if (match !== null) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
      i += 1;
      continue;
    }

    if (token.startsWith("1 ")) {
      // Ordinary changed entry: `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
      const xy = token.slice(2, 4);
      const indexStatus = xy[0] ?? ".";
      const worktreeStatus = xy[1] ?? ".";
      // Find path after the 8th space.
      let spaces = 0;
      let pathStart = -1;
      for (let pos = 0; pos < token.length; pos += 1) {
        if (token[pos] === " ") {
          spaces += 1;
          if (spaces === 8) {
            pathStart = pos + 1;
            break;
          }
        }
      }
      const filePath = pathStart === -1 ? "" : token.slice(pathStart);
      if (filePath !== "") {
        if (indexStatus !== ".") {
          staged.push({
            path: filePath,
            status: mapStatusChar(indexStatus),
            indexStatus,
            worktreeStatus,
          });
        }
        if (worktreeStatus !== ".") {
          unstaged.push({
            path: filePath,
            status: mapStatusChar(worktreeStatus),
            indexStatus,
            worktreeStatus,
          });
        }
      }
      i += 1;
      continue;
    }

    if (token.startsWith("2 ")) {
      // Rename/copy entry: `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>`
      const xy = token.slice(2, 4);
      const indexStatus = xy[0] ?? ".";
      const worktreeStatus = xy[1] ?? ".";
      let spaces = 0;
      let pathStart = -1;
      for (let pos = 0; pos < token.length; pos += 1) {
        if (token[pos] === " ") {
          spaces += 1;
          if (spaces === 9) {
            pathStart = pos + 1;
            break;
          }
        }
      }
      const filePath = pathStart === -1 ? "" : token.slice(pathStart);
      const origPath = tokens[i + 1] ?? "";
      if (filePath !== "") {
        if (indexStatus !== ".") {
          staged.push({
            path: filePath,
            ...(origPath !== "" ? { origPath } : {}),
            status: mapStatusChar(indexStatus),
            indexStatus,
            worktreeStatus,
          });
        }
        if (worktreeStatus !== ".") {
          unstaged.push({
            path: filePath,
            ...(origPath !== "" ? { origPath } : {}),
            status: mapStatusChar(worktreeStatus),
            indexStatus,
            worktreeStatus,
          });
        }
      }
      i += 2;
      continue;
    }

    if (token.startsWith("u ")) {
      // Unmerged entry: `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
      const xy = token.slice(2, 4);
      let spaces = 0;
      let pathStart = -1;
      for (let pos = 0; pos < token.length; pos += 1) {
        if (token[pos] === " ") {
          spaces += 1;
          if (spaces === 10) {
            pathStart = pos + 1;
            break;
          }
        }
      }
      const filePath = pathStart === -1 ? "" : token.slice(pathStart);
      if (filePath !== "") {
        conflicted.push({
          path: filePath,
          status: "conflicted",
          indexStatus: xy[0] ?? "U",
          worktreeStatus: xy[1] ?? "U",
        });
      }
      i += 1;
      continue;
    }

    if (token.startsWith("? ")) {
      const filePath = token.slice(2);
      if (filePath !== "") {
        untracked.push({
          path: filePath,
          status: "untracked",
          indexStatus: "?",
          worktreeStatus: "?",
        });
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return {
    isRepo: true,
    repoRoot,
    branch: branch || "HEAD",
    detached,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(upstream !== undefined ? { upstream } : {}),
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    conflicted,
  };
}

export interface ParsedUnifiedPatch {
  readonly binary: boolean;
  readonly headerLines: readonly string[];
  readonly hunks: readonly {
    readonly hunk: GitDiffHunk;
    readonly header: string;
    readonly rawLines: readonly string[];
  }[];
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function computeHunkHash(header: string, rawLines: readonly string[]): string {
  return createHash("sha256")
    .update(`${header}\n${rawLines.join("\n")}`, "utf8")
    .digest("hex");
}

/** Parses a single-file unified diff output from `git diff` into structured hunks + raw headers for hunk patching. */
export function parseUnifiedPatch(rawDiff: string): ParsedUnifiedPatch {
  if (rawDiff.trim() === "") {
    return { binary: false, headerLines: [], hunks: [] };
  }
  // Split strictly on LF so CRLF content lines retain their trailing `\r` inside `rawLines` for `git apply`.
  const lines = rawDiff.split("\n");
  if (lines.at(-1) === "") lines.pop();

  const headerLines: string[] = [];
  const hunks: { hunk: GitDiffHunk; header: string; rawLines: string[] }[] = [];
  let binary = false;
  let current: {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    header: string;
    rawLines: string[];
    displayLines: string[];
  } | null = null;

  const finalizeCurrent = (): void => {
    if (current === null) return;
    hunks.push({
      hunk: {
        oldStart: current.oldStart,
        oldLines: current.oldLines,
        newStart: current.newStart,
        newLines: current.newLines,
        lines: current.displayLines,
        hash: computeHunkHash(current.header, current.rawLines),
      },
      header: current.header,
      rawLines: current.rawLines,
    });
  };

  for (const line of lines) {
    const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (current === null) {
      if (cleanLine.startsWith("Binary files ") || cleanLine === "GIT binary patch") {
        binary = true;
      }
      const match = HUNK_HEADER_RE.exec(cleanLine);
      if (match !== null) {
        current = {
          oldStart: Number(match[1]),
          oldLines: match[2] === undefined ? 1 : Number(match[2]),
          newStart: Number(match[3]),
          newLines: match[4] === undefined ? 1 : Number(match[4]),
          header: cleanLine,
          rawLines: [],
          displayLines: [],
        };
      } else {
        headerLines.push(cleanLine);
      }
      continue;
    }

    const match = HUNK_HEADER_RE.exec(cleanLine);
    if (match !== null) {
      finalizeCurrent();
      current = {
        oldStart: Number(match[1]),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        header: cleanLine,
        rawLines: [],
        displayLines: [],
      };
      continue;
    }

    current.rawLines.push(line);
    if (!cleanLine.startsWith("\\")) {
      current.displayLines.push(cleanLine);
    }
  }

  finalizeCurrent();

  return { binary, headerLines, hunks };
}

/**
 * Builds a standalone patch containing ONLY `hunkIndex` when its `hash` matches `expectedHash`.
 * Returns `"stale"` when the diff has changed so callers never accidentally stage/unstage another hunk.
 */
export function buildSingleHunkPatch(
  parsed: ParsedUnifiedPatch,
  hunkIndex: number,
  expectedHash: string,
): { readonly ok: true; readonly patch: string } | { readonly ok: false; readonly reason: "stale" } {
  const target = parsed.hunks[hunkIndex];
  if (target === undefined || parsed.headerLines.length === 0 || target.hunk.hash !== expectedHash) {
    return { ok: false, reason: "stale" };
  }
  return {
    ok: true,
    patch: `${[...parsed.headerLines, target.header, ...target.rawLines].join("\n")}\n`,
  };
}

/** Parses `git for-each-ref` branch output using NUL-delimited fields. */
export function parseBranchesOutput(stdout: string): GitBranchInfo[] {
  const out: GitBranchInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.trim() === "") continue;
    const parts = rawLine.split("\t");
    const headMarker = parts[0] ?? "";
    const name = parts[1] ?? "";
    const sha = parts[2] ?? "";
    const upstream = parts[3] ?? "";
    const track = parts[4] ?? "";
    if (name === "") continue;
    let ahead = 0;
    let behind = 0;
    const aheadMatch = /ahead (\d+)/.exec(track);
    const behindMatch = /behind (\d+)/.exec(track);
    if (aheadMatch !== null) ahead = Number(aheadMatch[1]);
    if (behindMatch !== null) behind = Number(behindMatch[1]);
    out.push({
      name,
      current: headMarker === "*",
      sha,
      ...(upstream !== "" ? { upstream } : {}),
      ahead,
      behind,
    });
  }
  return out;
}

/** Parses `git worktree list --porcelain` blocks into structured `GitWorktreeInfo[]`. */
export function parseWorktreeListPorcelain(stdout: string): GitWorktreeInfo[] {
  const blocks = stdout
    .replace(/\r\n/g, "\n")
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block !== "");

  const out: GitWorktreeInfo[] = [];
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx];
    if (block === undefined) continue;
    let wtPath = "";
    let head = "";
    let branch: string | null = null;
    let detached = false;
    let bare = false;
    let locked = false;
    let prunable = false;

    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }

    if (wtPath !== "") {
      out.push({
        path: wtPath,
        head,
        branch,
        detached,
        bare,
        main: idx === 0,
        locked,
        prunable,
      });
    }
  }
  return out;
}
