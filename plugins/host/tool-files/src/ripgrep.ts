// Ripgrep runner for `glob` and `grep` tools backed by `@vscode/ripgrep` (ASAR-unpacked safe on packaged builds).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { normalize, relative } from "node:path";
import { buildSafePathEnv, scrubbedChildEnv } from "@sokami/process-tree";
import { rgPath } from "@vscode/ripgrep";

export interface RipgrepRunResult {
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
  records: { delimiter: "\n" | "\0"; accept: (record: string) => "skip" | "keep" | "stop" },
  maxStdoutBytes = 4 * 1024 * 1024,
): Promise<RipgrepRunResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve({ stderr: "", exitCode: null, aborted: true, capped: false });
      return;
    }
    const effectiveArgs = args[0] === "--no-config" ? [...args] : ["--no-config", ...args];
    const child = spawn(resolveRipgrepBinary(), effectiveArgs, {
      cwd,
      env: scrubbedChildEnv(
        process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : undefined,
        buildSafePathEnv(),
      ),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const parts: Buffer[] = [];
    let pendingBytes = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let capped = false;

    const onAbort = (): void => {
      child.kill();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (capped) return;
      // Preserve delimiters and UTF-8 sequences across arbitrary stdout chunks. Excluded paths consume no result budget.
      let start = 0;
      try {
        while (start < chunk.length) {
          const end = chunk.indexOf(records.delimiter, start);
          const part = chunk.subarray(start, end < 0 ? chunk.length : end);
          pendingBytes += part.length;
          if (pendingBytes > maxStdoutBytes) {
            capped = true;
            child.kill();
            return;
          }
          parts.push(part);
          if (end < 0) return;
          const raw = parts.length === 1 ? part : Buffer.concat(parts, pendingBytes);
          parts.length = 0;
          pendingBytes = 0;
          start = end + 1;
          if (!raw.length) continue;
          const decision = records.accept(decoder.decode(raw));
          if (decision === "skip") continue;
          stdoutBytes += raw.length + 1;
          if (decision === "stop" || stdoutBytes >= maxStdoutBytes) {
            capped = true;
            child.kill();
            return;
          }
        }
      } catch (error) {
        capped = true;
        child.kill();
        reject(error);
      }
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
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
        aborted: signal.aborted,
        capped: capped || (code === 0 && pendingBytes !== 0),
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

/** Consume one complete `rg --json` record. Only visible matches count towards the limit. */
export function grepCollector(baseDir: string, limit: number, visible: (file: string) => boolean) {
  const matches: GrepMatch[] = [];
  let matchCount = 0;
  let previousFile: string | undefined;
  let include = false;
  let incomplete = false;
  function accept(record: string): "skip" | "keep" | "stop" {
    const msg = JSON.parse(record) as {
      type: string;
      data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number };
    };
    if (msg.type !== "match" && msg.type !== "context") return "skip";
    const rawFile = msg.data?.path?.text;
    const line = msg.data?.line_number;
    const text = msg.data?.lines?.text;
    if (typeof rawFile !== "string" || typeof line !== "number" || typeof text !== "string") {
      incomplete = true;
      return "skip";
    }
    const file = toDisplayRelativePath(rawFile, baseDir);
    if (file !== previousFile) {
      previousFile = file;
      include = visible(file);
    }
    if (!include) return "skip";
    if (msg.type === "match") {
      if (matchCount >= limit) return "stop";
      matchCount++;
    } else if (matchCount >= limit && file !== matches.at(-1)?.file) return "skip";
    matches.push({ file, line, text: text.replace(/\r?\n$/, ""), isContext: msg.type === "context" });
    return "keep";
  }
  return {
    matches,
    accept,
    get incomplete() {
      return incomplete;
    },
  };
}
