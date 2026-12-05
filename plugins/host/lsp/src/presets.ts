// Preset language server detection (probes ALREADY installed local/PATH binaries only; NEVER downloads anything).

import { access } from "node:fs/promises";
import { extname } from "node:path";
import { resolveProjectOrPathBinary } from "@sokami/process-tree";
import type { LspServerConfig } from "./protocol.ts";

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

/** Clears cached PATH lookup results so manual status refreshes detect newly installed language servers. */
export function clearLspPathLookupCache(): void {
  pathLookupCache.clear();
}

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

async function resolveExecutable(bin: string, projectRoot: string): Promise<string | null> {
  return (await resolveProjectOrPathBinary(bin, projectRoot, pathLookupCache))?.command ?? null;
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
