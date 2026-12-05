// Ripgrep `--files` runner for fast project filename search (ASAR-unpacked safe on packaged Windows builds).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { rgPath } from "@vscode/ripgrep";
import type { WorkspaceFindFileMatch } from "./protocol.ts";

const ASAR_SEGMENT_RE = /([\\/])app\.asar([\\/])/i;

function resolveRipgrepBinary(): string {
  if (ASAR_SEGMENT_RE.test(rgPath)) {
    const unpacked = rgPath.replace(ASAR_SEGMENT_RE, "$1app.asar.unpacked$2");
    if (existsSync(unpacked)) return unpacked;
    return "rg";
  }
  return existsSync(rgPath) ? rgPath : "rg";
}

const FIND_FILES_TIMEOUT_MS = 10_000;

function listProjectFilesRaw(projectRoot: string, maxBytes = 8 * 1024 * 1024): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      resolveRipgrepBinary(),
      [
        "--files",
        "--hidden",
        "--glob",
        "!.git",
        "--glob",
        "!node_modules",
        "--glob",
        "!/.references/",
        "--color",
        "never",
      ],
      {
        cwd: projectRoot,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let capped = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, FIND_FILES_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (capped || timedOut) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        capped = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      const files: string[] = [];
      for (const raw of text.split(/\r?\n/)) {
        const clean = raw.trim().replaceAll("\\", "/");
        if (clean !== "") files.push(clean);
      }
      resolve(files);
    });
  });
}

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return prev === "/" || prev === "-" || prev === "_" || prev === ".";
}

/** Scores how well `relPath` matches a lowercased query (higher is better; `-1` means no match). */
export function scoreFileMatch(relPath: string, queryLower: string): number {
  const query = queryLower.replaceAll("\\", "/").toLowerCase();
  if (query === "") return 1;
  const lower = relPath.replaceAll("\\", "/").toLowerCase();
  const base = basename(lower);
  const inHiddenDir = lower
    .split("/")
    .slice(0, -1)
    .some((seg) => seg.startsWith("."));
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
  const firstChar = query[0];
  let best = -1;
  for (let start = 0; start < target.length; start += 1) {
    if (target[start] !== firstChar) continue;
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

/** Finds and ranks project files matching `query` using `@vscode/ripgrep`. */
export async function findProjectFiles(
  projectRoot: string,
  query: string,
  limit: number,
): Promise<{ readonly files: readonly WorkspaceFindFileMatch[]; readonly truncated: boolean }> {
  const all = await listProjectFilesRaw(projectRoot);
  const q = query.trim().toLowerCase().replaceAll("\\", "/");

  const scored: { relPath: string; score: number }[] = [];
  for (const relPath of all) {
    const score = scoreFileMatch(relPath, q);
    if (score > 0) scored.push({ relPath, score });
  }

  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  const truncated = scored.length > limit;
  const slice = scored.slice(0, limit).map(({ relPath }) => ({
    name: basename(relPath),
    relPath,
    path: join(projectRoot, relPath).replaceAll("\\", "/"),
  }));
  return { files: slice, truncated };
}
