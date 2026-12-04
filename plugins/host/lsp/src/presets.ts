// Preset language server detection (probes ALREADY installed local/PATH binaries only; NEVER downloads anything).

import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { LspServerConfig } from "./protocol.ts";

const execFileAsync = promisify(execFile);

export interface ResolvedLspServer {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly extensions: readonly string[];
  readonly languageId?: string;
}

interface PresetSpec {
  readonly id: string;
  readonly candidates: readonly { readonly bin: string; readonly args: readonly string[] }[];
  readonly extensions: readonly string[];
}

const BUILTIN_PRESETS: readonly PresetSpec[] = [
  {
    id: "typescript",
    candidates: [
      { bin: "vtsls", args: ["--stdio"] },
      { bin: "typescript-language-server", args: ["--stdio"] },
    ],
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  },
  {
    id: "python",
    candidates: [
      { bin: "basedpyright-langserver", args: ["--stdio"] },
      { bin: "pyright-langserver", args: ["--stdio"] },
    ],
    extensions: [".py", ".pyi"],
  },
  {
    id: "rust",
    candidates: [{ bin: "rust-analyzer", args: [] }],
    extensions: [".rs"],
  },
  {
    id: "go",
    candidates: [{ bin: "gopls", args: [] }],
    extensions: [".go"],
  },
];

const pathLookupCache = new Map<string, string | null>();

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const WIN_EXE_PRIORITY = [".exe", ".com", ".cmd", ".bat"] as const;
const WIN_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

function splitAbsolutePathSegments(pathValue: string, platform: NodeJS.Platform = process.platform): string[] {
  const delim = platform === "win32" ? ";" : ":";
  const out: string[] = [];
  for (const rawSeg of pathValue.split(delim)) {
    const trimmed = rawSeg.trim();
    const seg =
      trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
    if (seg === "") continue;
    if (platform === "win32") {
      if (!WIN_ABS_PATH_RE.test(seg)) continue;
    } else if (!seg.startsWith("/")) {
      continue;
    }
    out.push(seg);
  }
  return out;
}

async function resolveExecutable(bin: string, projectRoot: string): Promise<string | null> {
  // 1. Check project-local `node_modules/.bin` and Python venvs (`.venv/Scripts`, `venv/Scripts`) first.
  const isWin = process.platform === "win32";
  const localNames = isWin ? WIN_EXE_PRIORITY.map((ext) => `${bin}${ext}`) : [bin];
  const venvSubdir = isWin ? "Scripts" : "bin";
  const localDirs = [
    join(projectRoot, "node_modules", ".bin"),
    join(projectRoot, ".venv", venvSubdir),
    join(projectRoot, "venv", venvSubdir),
  ];
  for (const dir of localDirs) {
    for (const name of localNames) {
      const localPath = join(dir, name);
      if (await exists(localPath)) return localPath;
    }
  }

  // 2. Check cached absolute-PATH-only lookup (never searches Host `process.cwd()`, preserves `PATH` directory order).
  const delim = isWin ? ";" : ":";
  const safeEnv: NodeJS.ProcessEnv = { ...process.env };
  let pathKey = "";
  if (isWin) {
    safeEnv.NoDefaultCurrentDirectoryInExePath = "1";
    for (const key of Object.keys(safeEnv)) {
      if (key.toLowerCase() === "path" && typeof safeEnv[key] === "string") {
        const cleaned = splitAbsolutePathSegments(safeEnv[key], "win32").join(delim);
        safeEnv[key] = cleaned;
        if (pathKey === "") pathKey = cleaned;
      }
    }
  } else if (typeof safeEnv.PATH === "string") {
    safeEnv.PATH = splitAbsolutePathSegments(safeEnv.PATH, process.platform).join(delim);
    pathKey = safeEnv.PATH;
  }

  const cacheKey = `${pathKey}\0${bin}`;
  if (pathLookupCache.has(cacheKey)) return pathLookupCache.get(cacheKey) ?? null;

  if (isWin) {
    const lowerBin = bin.toLowerCase();
    const hasWinExt = WIN_EXE_PRIORITY.some((ext) => lowerBin.endsWith(ext));
    const names = hasWinExt ? [bin] : WIN_EXE_PRIORITY.map((ext) => `${bin}${ext}`);
    let resolved: string | null = null;
    for (const dir of splitAbsolutePathSegments(pathKey, "win32")) {
      for (const name of names) {
        const candidate = join(dir, name);
        if (await exists(candidate)) {
          resolved = candidate;
          break;
        }
      }
      if (resolved !== null) break;
    }
    pathLookupCache.set(cacheKey, resolved);
    return resolved;
  }

  try {
    const { stdout } = await execFileAsync("which", [bin], { env: safeEnv, timeout: 2500, windowsHide: true });
    const resolved =
      stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== "") ?? null;
    pathLookupCache.set(cacheKey, resolved);
    return resolved;
  } catch {
    pathLookupCache.set(cacheKey, null);
    return null;
  }
}

/** Maps a file extension to its standard LSP `languageId`. */
export function detectLspLanguageId(filePath: string, override?: string): string {
  if (override !== undefined && override !== "") return override;
  switch (extname(filePath).toLowerCase()) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "typescriptreact";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    case ".py":
    case ".pyi":
      return "python";
    case ".rs":
      return "rust";
    case ".go":
      return "go";
    default:
      return "plaintext";
  }
}

/** Probes all configured custom servers + built-in presets for `projectRoot`. */
export async function probeProjectLspServers(
  projectRoot: string,
  customServers: Readonly<Record<string, LspServerConfig>>,
): Promise<readonly { server: ResolvedLspServer; available: boolean }[]> {
  const results: { server: ResolvedLspServer; available: boolean }[] = [];
  const overriddenIds = new Set<string>();

  for (const [id, cfg] of Object.entries(customServers)) {
    overriddenIds.add(id);
    const resolvedCmd = (await exists(cfg.command)) ? cfg.command : await resolveExecutable(cfg.command, projectRoot);
    results.push({
      server: {
        id,
        command: resolvedCmd ?? cfg.command,
        args: cfg.args ?? [],
        extensions: cfg.extensions.map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`)),
        ...(cfg.languageId !== undefined ? { languageId: cfg.languageId } : {}),
      },
      available: resolvedCmd !== null,
    });
  }

  for (const preset of BUILTIN_PRESETS) {
    if (overriddenIds.has(preset.id)) continue;
    let found: { command: string; args: readonly string[] } | null = null;
    for (const candidate of preset.candidates) {
      const resolved = await resolveExecutable(candidate.bin, projectRoot);
      if (resolved !== null) {
        found = { command: resolved, args: candidate.args };
        break;
      }
    }
    results.push({
      server: {
        id: preset.id,
        command: found?.command ?? preset.candidates[0]?.bin ?? preset.id,
        args: found?.args ?? preset.candidates[0]?.args ?? [],
        extensions: preset.extensions,
      },
      available: found !== null,
    });
  }

  return results;
}

/** Finds the first available server matching a file's extension. */
export async function findLspServerForFile(
  projectRoot: string,
  filePath: string,
  customServers: Readonly<Record<string, LspServerConfig>>,
): Promise<ResolvedLspServer | null> {
  const ext = extname(filePath).toLowerCase();
  if (ext === "") return null;
  const probed = await probeProjectLspServers(projectRoot, customServers);
  const match = probed.find((entry) => entry.available && entry.server.extensions.includes(ext));
  return match?.server ?? null;
}
