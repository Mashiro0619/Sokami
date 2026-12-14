// Zero-build TypeScript/TSX/CSS compiler powered by `rolldown@1.2.19` for external Host and Desktop plugins.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { SokamiError } from "@sokami/contracts";
import type { PluginCompileOutput, PluginCompileRequest } from "@sokami/host-platform/protocol";
import { isWithinPath, sha256Hex } from "@sokami/text-io";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import type { Plugin as RolldownPlugin } from "rolldown";
import type { ParsedPluginManifest } from "./manifest.ts";
import { PluginErrorCode } from "./protocol.ts";

/** Bare modules supplied directly by the Host runtime singleton table. */
export const HOST_SINGLETON_SPECIFIERS: ReadonlySet<string> = new Set([
  "@agentclientprotocol/sdk",
  "@agentclientprotocol/sdk/unstable",
  "@agentclientprotocol/sdk/experimental/v2",
  "@deepseek-ai/cordis",
  "@sokami/contracts",
  "@sokami/plugin-sdk",
  "@sokami/plugin-sdk/host",
  "zod",
  "@sokami/process-tree",
  "@sokami/text-io",
]);

/** Exact bare modules supplied directly by the Desktop renderer shared-module table. */
export const DESKTOP_SHARED_SPECIFIERS: ReadonlySet<string> = new Set([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "@sokami/contracts",
  "@sokami/plugin-sdk",
  "@sokami/plugin-sdk/desktop",
  "@sokami/store",
  "lucide-react",
  "zod",
]);

/** Prefix of UI primitives exposed by `@sokami/ui-desktop` to external desktop plugins. */
export const DESKTOP_SHARED_PREFIXES: readonly string[] = ["@sokami/ui-desktop/"];

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes from compiler diagnostics.
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/** Removes terminal ANSI color codes so diagnostics render cleanly in dialogs and tool outputs. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function isRelativeOrAbs(specifier: string): boolean {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("/") ||
    isAbsolute(specifier)
  );
}

/** Returns true when a desktop import specifier resolves from the frozen host renderer shared-module map. */
export function isDesktopSharedSpecifier(specifier: string): boolean {
  if (DESKTOP_SHARED_SPECIFIERS.has(specifier)) return true;
  return DESKTOP_SHARED_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

function isHostExternal(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (HOST_SINGLETON_SPECIFIERS.has(specifier)) return true;
  // Bundle all plugin-internal relative/absolute source modules so every rev-<N> gets a fresh ESM graph;
  // keep bare third-party npm packages external so Node resolves them from `<pluginRealDir>/node_modules/`.
  return !isRelativeOrAbs(specifier);
}

/** Prevents plugin relative imports from escaping outside the plugin's own directory. */
function containmentGuardPlugin(pluginRealDir: string): RolldownPlugin {
  return {
    name: "sokami:containment-guard",
    load(id) {
      if (id.startsWith("\0") || !isAbsolute(id)) return null;
      if (!isWithinPath(id, pluginRealDir, { canonicalize: true })) {
        throw new Error(`refusing to load file outside plugin directory: ${id}`);
      }
      return null;
    },
  };
}

/**
 * Scopes `.module.css` class selectors (`.foo` → `.ext_<safeId>_<hash>_foo`) via real PostCSS +
 * `postcss-selector-parser` AST traversal (never corrupts `url(...)`, `content: ".foo"`, or `@keyframes`).
 */
export function scopeCssModule(
  css: string,
  pluginId: string,
  filePath: string,
): { readonly css: string; readonly classes: Record<string, string> } {
  const safeId = pluginId.replaceAll("-", "_");
  const hash = sha256Hex(`${filePath}:${css}`).slice(0, 6);
  const classes: Record<string, string> = {};
  const root = postcss.parse(css, { from: filePath });

  const transformSelector = selectorParser((selectors) => {
    selectors.walkClasses((node) => {
      if (node.value.startsWith("ext_")) return;
      let mapped = classes[node.value];
      if (mapped === undefined) {
        mapped = `ext_${safeId}_${hash}_${node.value}`;
        classes[node.value] = mapped;
      }
      node.value = mapped;
    });
  });

  root.walkRules((rule) => {
    const parent = rule.parent;
    if (parent !== undefined && parent.type === "atrule" && /keyframes$/i.test(parent.name)) {
      return;
    }
    rule.selector = transformSelector.processSync(rule.selector);
  });

  return { css: root.toString(), classes };
}

function cssCollectorPlugin(pluginId: string, collected: string[]): RolldownPlugin {
  return {
    name: "sokami:css-collector",
    load(id) {
      if (id.startsWith("\0")) return null;
      const lower = id.toLowerCase();
      if (lower.endsWith(".module.css")) {
        const raw = readFileSync(id, "utf8");
        const { css, classes } = scopeCssModule(raw, pluginId, id);
        if (css.trim() !== "") collected.push(`/* ${basename(id)} */\n${css}`);
        return { code: `export default ${JSON.stringify(classes)};`, moduleType: "js" };
      }
      if (lower.endsWith(".css")) {
        const raw = readFileSync(id, "utf8");
        if (raw.trim() !== "") collected.push(`/* ${basename(id)} */\n${raw}`);
        return { code: "export {};", moduleType: "js" };
      }
      return null;
    },
  };
}

function formatCompilerError(side: "host" | "desktop", error: unknown): string {
  if (error instanceof Error) {
    const record = error as Error & {
      errors?: unknown[];
      code?: string;
      loc?: { file?: string; line?: number; column?: number };
    };
    if (Array.isArray(record.errors) && record.errors.length > 0) {
      return record.errors.map((item) => stripAnsi(item instanceof Error ? item.message : String(item))).join("\n");
    }
    const loc =
      record.loc?.file !== undefined ? `${record.loc.file}:${record.loc.line ?? 0}:${record.loc.column ?? 0}: ` : "";
    return stripAnsi(`[${side}] ${loc}${error.message}`);
  }
  return stripAnsi(`[${side}] ${String(error)}`);
}

export interface CompiledHostArtifact {
  readonly rev: number;
  readonly revDir: string;
  readonly entryPath: string;
  readonly hash: string;
  readonly warnings: readonly string[];
}

export interface CompiledDesktopArtifact {
  readonly rev: number;
  readonly revDir: string;
  readonly entryPath: string;
  readonly entryUrl: string;
  readonly cssPath?: string;
  readonly cssUrl?: string;
  readonly hash: string;
  readonly warnings: readonly string[];
}

export interface PrecheckResult {
  /** A Rolldown bundle check does not run TypeScript or invoke either plugin entry. */
  readonly typeChecked: false;
  readonly mounted: false;
  readonly ok: boolean;
  readonly hostHash?: string;
  readonly desktopHash?: string;
  readonly warnings: readonly string[];
  readonly error?: string;
}

/** Generates Host ESM code in memory (no disk writes unless caller persists it). */
async function buildHostCode(
  manifest: ParsedPluginManifest,
): Promise<{ readonly code: string; readonly hash: string; readonly warnings: readonly string[] }> {
  if (manifest.hostEntry === undefined) {
    throw new SokamiError(PluginErrorCode.compileFailed, `plugin "${manifest.id}" has no host entry`);
  }
  const warnings: string[] = [];
  const { rolldown } = await import("rolldown");
  const bundle = await rolldown({
    input: manifest.hostEntry,
    platform: "node",
    cwd: manifest.realDir,
    external: (id) => isHostExternal(id),
    plugins: [containmentGuardPlugin(manifest.realDir)],
    onwarn(warning) {
      warnings.push(stripAnsi(warning.message));
    },
  });
  try {
    const generated = await bundle.generate({
      format: "esm",
      sourcemap: "inline",
      codeSplitting: false,
      banner: `const __SOKAMI_PLUGIN_ID__ = ${JSON.stringify(manifest.id)};\nconst __SOKAMI_PLUGIN_DIR__ = ${JSON.stringify(manifest.realDir)};\n`,
    });
    const chunk = generated.output.find((item) => item.type === "chunk");
    if (chunk === undefined || chunk.type !== "chunk") {
      throw new Error("rolldown produced no JS chunk for host entry");
    }
    return { code: chunk.code, hash: sha256Hex(chunk.code).slice(0, 16), warnings };
  } finally {
    await bundle.close();
  }
}

/** Generates Desktop same-origin ESM factory wrapper + collected CSS in memory. */
async function buildDesktopCode(manifest: ParsedPluginManifest): Promise<{
  readonly factoryCode: string;
  readonly cssCode: string;
  readonly hash: string;
  readonly warnings: readonly string[];
}> {
  if (manifest.desktopEntry === undefined) {
    throw new SokamiError(PluginErrorCode.compileFailed, `plugin "${manifest.id}" has no desktop entry`);
  }
  const warnings: string[] = [];
  const cssParts: string[] = [];

  for (const styleAbs of manifest.desktopStyles) {
    const raw = readFileSync(styleAbs, "utf8");
    if (raw.trim() !== "") cssParts.push(`/* ${basename(styleAbs)} */\n${raw}`);
  }

  const { rolldown } = await import("rolldown");
  const bundle = await rolldown({
    input: manifest.desktopEntry,
    platform: "browser",
    cwd: manifest.realDir,
    transform: { jsx: "react-jsx" },
    external: (id) => {
      if (isDesktopSharedSpecifier(id)) return true;
      if (id.startsWith("node:")) return true;
      // Bundle plugin-local relative files AND any pure-browser npm deps installed inside the plugin's node_modules.
      return false;
    },
    plugins: [containmentGuardPlugin(manifest.realDir), cssCollectorPlugin(manifest.id, cssParts)],
    onwarn(warning) {
      warnings.push(stripAnsi(warning.message));
    },
  });
  try {
    const generated = await bundle.generate({
      format: "cjs",
      exports: "named",
      sourcemap: "inline",
      codeSplitting: false,
    });
    const chunk = generated.output.find((item) => item.type === "chunk");
    if (chunk === undefined || chunk.type !== "chunk") {
      throw new Error("rolldown produced no JS chunk for desktop entry");
    }
    // Wrap CJS output as a same-origin ESM factory so strict `script-src 'self'` CSP runs it with 0 unsafe-eval/inline.
    const factoryCode =
      `// Compiled desktop bundle for external plugin "${manifest.id}"\n` +
      `export const pluginId = ${JSON.stringify(manifest.id)};\n` +
      `export default function __sokamiPluginFactory(require, module, exports) {\n` +
      `${chunk.code}\n` +
      `}\n`;
    const cssCode = cssParts.join("\n\n");
    const hash = sha256Hex(`${factoryCode}\0${cssCode}`).slice(0, 16);
    return { factoryCode, cssCode, hash, warnings };
  } finally {
    await bundle.close();
  }
}

export type PluginCompiler = (input: PluginCompileRequest) => Promise<PluginCompileOutput>;

export function compilerInput(manifest: ParsedPluginManifest): PluginCompileRequest {
  return {
    id: manifest.id,
    directory: manifest.realDir,
    hostEntry: manifest.hostEntry ?? null,
    desktopEntry: manifest.desktopEntry ?? null,
    styles: manifest.desktopStyles,
  };
}

export async function buildPluginSources(manifest: ParsedPluginManifest): Promise<PluginCompileOutput> {
  const host = manifest.hostEntry
    ? await buildHostCode(manifest).catch((error) => {
        throw new Error(formatCompilerError("host", error), { cause: error });
      })
    : undefined;
  const desktop = manifest.desktopEntry
    ? await buildDesktopCode(manifest).catch((error) => {
        throw new Error(formatCompilerError("desktop", error), { cause: error });
      })
    : undefined;
  return { ...(host && { host }), ...(desktop && { desktop }) };
}

/** Compiles the Host entry of `manifest` into `<pluginsDir>/.compiled/<id>/rev-<rev>/host.mjs`. */
export async function compileHostPlugin(
  pluginsDir: string,
  manifest: ParsedPluginManifest,
  rev: number,
  built?: PluginCompileOutput["host"],
): Promise<CompiledHostArtifact> {
  try {
    const { code, hash, warnings } = built ?? (await buildHostCode(manifest));
    const revDir = resolve(pluginsDir, ".compiled", manifest.id, `rev-${rev}`);
    mkdirSync(revDir, { recursive: true });
    const entryPath = join(revDir, "host.mjs");
    writeFileSync(entryPath, code, "utf8");
    return { rev, revDir, entryPath, hash, warnings };
  } catch (error) {
    if (error instanceof SokamiError) throw error;
    throw new SokamiError(PluginErrorCode.compileFailed, formatCompilerError("host", error), { cause: error });
  }
}

/** Compiles the Desktop entry + styles of `manifest` into `<pluginsDir>/.compiled/<id>/rev-<rev>/desktop.{mjs,css}`. */
export async function compileDesktopPlugin(
  pluginsDir: string,
  manifest: ParsedPluginManifest,
  rev: number,
  built?: PluginCompileOutput["desktop"],
): Promise<CompiledDesktopArtifact> {
  try {
    const { factoryCode, cssCode, hash, warnings } = built ?? (await buildDesktopCode(manifest));
    const revDir = resolve(pluginsDir, ".compiled", manifest.id, `rev-${rev}`);
    mkdirSync(revDir, { recursive: true });
    const entryPath = join(revDir, "desktop.mjs");
    writeFileSync(entryPath, factoryCode, "utf8");
    const entryUrl = `sokami://app/plugins/${manifest.id}/rev-${rev}/desktop.mjs`;
    let cssPath: string | undefined;
    let cssUrl: string | undefined;
    if (cssCode.trim() !== "") {
      cssPath = join(revDir, "desktop.css");
      writeFileSync(cssPath, cssCode, "utf8");
      cssUrl = `sokami://app/plugins/${manifest.id}/rev-${rev}/desktop.css`;
    }
    return {
      rev,
      revDir,
      entryPath,
      entryUrl,
      ...(cssPath !== undefined && cssUrl !== undefined ? { cssPath, cssUrl } : {}),
      hash,
      warnings,
    };
  } catch (error) {
    if (error instanceof SokamiError) throw error;
    throw new SokamiError(PluginErrorCode.compileFailed, formatCompilerError("desktop", error), { cause: error });
  }
}

/**
 * Compiles both Host and Desktop entries strictly in memory without mutating `.compiled/` or live fibers.
 * Used before transactional HMR reload and by Agent self-authoring tools to catch syntax/import errors early.
 */
export async function precheckPlugin(
  manifest: ParsedPluginManifest,
  compiler?: PluginCompiler,
): Promise<PrecheckResult> {
  const scope = { typeChecked: false, mounted: false } as const;
  try {
    const { host, desktop } = await buildPlugin(manifest, compiler);
    return {
      ...scope,
      ok: true,
      ...(host && { hostHash: host.hash }),
      ...(desktop && { desktopHash: desktop.hash }),
      warnings: [...(host?.warnings ?? []), ...(desktop?.warnings ?? [])],
    };
  } catch (error) {
    return { ...scope, ok: false, warnings: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function buildPlugin(
  manifest: ParsedPluginManifest,
  compiler?: PluginCompiler,
): Promise<PluginCompileOutput> {
  try {
    return compiler ? await compiler(compilerInput(manifest)) : await buildPluginSources(manifest);
  } catch (error) {
    throw new SokamiError(PluginErrorCode.compileFailed, error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

/** Returns the next monotonic revision number (`rev-1`, `rev-2`, ...) inside `.compiled/<id>/`. */
export function nextCompiledRevision(pluginsDir: string, pluginId: string, inMemoryMin = 0): number {
  const base = resolve(pluginsDir, ".compiled", pluginId);
  let highest = inMemoryMin;
  try {
    for (const name of readdirSync(base)) {
      const match = /^rev-(\d+)$/.exec(name);
      if (match === null) continue;
      const num = Number.parseInt(match[1] as string, 10);
      if (Number.isSafeInteger(num) && num > highest) highest = num;
    }
  } catch {
    // Directory does not exist yet.
  }
  return highest + 1;
}

/** Removes old `rev-*` directories while keeping the newest `keep` revisions plus any explicitly pinned revs. */
export function pruneCompiledRevisions(
  pluginsDir: string,
  pluginId: string,
  keep = 2,
  pinnedRevs?: ReadonlySet<number>,
): void {
  const base = resolve(pluginsDir, ".compiled", pluginId);
  let revs: { name: string; num: number }[];
  try {
    revs = readdirSync(base)
      .map((name) => {
        const match = /^rev-(\d+)$/.exec(name);
        return match === null ? null : { name, num: Number.parseInt(match[1] as string, 10) };
      })
      .filter((item): item is { name: string; num: number } => item !== null)
      .sort((a, b) => b.num - a.num);
  } catch {
    return;
  }
  for (const old of revs.slice(keep)) {
    if (pinnedRevs?.has(old.num) === true) continue;
    try {
      rmSync(join(base, old.name), { recursive: true, force: true });
    } catch {
      // Transient Windows file lock — will be pruned on the next reload or boot.
    }
  }
}
