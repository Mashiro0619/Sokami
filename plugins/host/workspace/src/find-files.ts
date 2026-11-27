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
      ["--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules", "--color", "never"],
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

/** Scores how well `relPath` matches a lowercased query (higher is better; `-1` means no match). */
export function scoreFileMatch(relPath: string, queryLower: string): number {
  if (queryLower === "") return 1;
  const lower = relPath.toLowerCase();
  const base = basename(lower);

  if (base === queryLower) return 1000;
  if (base.startsWith(queryLower)) return 800 - base.length;
  const baseIdx = base.indexOf(queryLower);
  if (baseIdx !== -1) return 600 - baseIdx - base.length * 0.1;
  const pathIdx = lower.indexOf(queryLower);
  if (pathIdx !== -1) return 400 - pathIdx - lower.length * 0.05;

  // Ordered subsequence match across the path.
  let qi = 0;
  let score = 100;
  let prevMatch = -1;
  for (let i = 0; i < lower.length && qi < queryLower.length; i += 1) {
    if (lower[i] === queryLower[qi]) {
      if (prevMatch === i - 1) score += 8;
      if (i === 0 || lower[i - 1] === "/" || lower[i - 1] === "-" || lower[i - 1] === "_" || lower[i - 1] === ".") {
        score += 10;
      }
      prevMatch = i;
      qi += 1;
    }
  }
  return qi === queryLower.length ? score - lower.length * 0.05 : -1;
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
