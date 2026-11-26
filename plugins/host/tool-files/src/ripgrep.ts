// Ripgrep runner for `glob` and `grep` tools backed by `@vscode/ripgrep` (ASAR-unpacked safe on packaged builds).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { normalize, relative } from "node:path";
import { rgPath } from "@vscode/ripgrep";

export interface RipgrepRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  aborted: boolean;
  capped: boolean;
}

const ASAR_SEGMENT_RE = /([\\/])app\.asar([\\/])/i;

/**
 * Resolves the bundled `@vscode/ripgrep` binary, rewriting `app.asar` to `app.asar.unpacked` for packaged Electron
 * apps (Windows `CreateProcess` cannot spawn executables inside an `.asar` archive!), falling back to `rg` on PATH.
 */
export function resolveRipgrepBinary(): string {
  if (ASAR_SEGMENT_RE.test(rgPath)) {
    const unpacked = rgPath.replace(ASAR_SEGMENT_RE, "$1app.asar.unpacked$2");
    if (existsSync(unpacked)) return unpacked;
    return "rg";
  }
  return existsSync(rgPath) ? rgPath : "rg";
}

export function runRipgrep(
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  maxStdoutBytes = 4 * 1024 * 1024,
): Promise<RipgrepRunResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve({ stdout: "", stderr: "", exitCode: null, aborted: true, capped: false });
      return;
    }
    const child = spawn(resolveRipgrepBinary(), args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let capped = false;

    const onAbort = (): void => {
      child.kill();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (capped) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxStdoutBytes) {
        capped = true;
        stdoutChunks.push(chunk.subarray(0, Math.max(0, chunk.byteLength - (stdoutBytes - maxStdoutBytes))));
        child.kill();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk);
    });
    child.once("error", (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
        aborted: signal.aborted,
        capped,
      });
    });
  });
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
  isContext: boolean;
}

function toDisplayRelativePath(rawFile: string, baseDir: string): string {
  const normFile = normalize(rawFile);
  const normBase = normalize(baseDir).replace(/[\\/]+$/, "");
  const cmpFile = process.platform === "win32" ? normFile.toLowerCase() : normFile;
  const cmpBase = process.platform === "win32" ? normBase.toLowerCase() : normBase;
  if (cmpFile === cmpBase || cmpFile.startsWith(`${cmpBase}\\`) || cmpFile.startsWith(`${cmpBase}/`)) {
    const rel = relative(normBase, normFile).replaceAll("\\", "/");
    if (rel !== "" && !rel.startsWith("..")) return rel;
  }
  return rawFile.replaceAll("\\", "/");
}

/** Parses `rg --json` NDJSON lines into structured match & context records. */
export function parseRipgrepJson(
  stdout: string,
  baseDir: string,
  limit: number,
): { matches: GrepMatch[]; truncated: boolean } {
  const matches: GrepMatch[] = [];
  let matchCount = 0;
  let truncated = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const msg = parsed as {
      type?: string;
      data?: {
        path?: { text?: string };
        line_number?: number;
        lines?: { text?: string };
      };
    };
    if (msg.type !== "match" && msg.type !== "context") continue;
    const rawFile = msg.data?.path?.text;
    const lineNum = msg.data?.line_number;
    const lineText = msg.data?.lines?.text;
    if (typeof rawFile !== "string" || typeof lineNum !== "number" || typeof lineText !== "string") continue;

    if (msg.type === "match") {
      if (matchCount >= limit) {
        truncated = true;
        break;
      }
      matchCount += 1;
    }
    const displayFile = toDisplayRelativePath(rawFile, baseDir);
    matches.push({
      file: displayFile || rawFile.replaceAll("\\", "/"),
      line: lineNum,
      text: lineText.replace(/\r?\n$/, ""),
      isContext: msg.type === "context",
    });
  }
  return { matches, truncated };
}
