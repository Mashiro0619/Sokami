// Strict `package.json` `sokami` manifest validation, compatibility checks, safe icon loading, and binary scanning.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { isWithinPath } from "@sokami/text-io";
import * as semver from "semver";
import { z } from "zod";
import { PLUGIN_PERMISSIONS, PluginErrorCode, type PluginPermission } from "./protocol.ts";

/** Valid external plugin id: lowercase ASCII, 3–32 chars, starts with a letter, no consecutive `--` (keeps `ext_<safeId>__` SQLite prefixes injective). */
export const PLUGIN_ID_RE = /^(?!.*--)[a-z][a-z0-9-]{2,31}$/;

/** Maximum raw byte size of an external plugin `package.json` (1 MiB). */
export const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

/** Maximum raw byte size of an external plugin icon converted to a data URL. */
export const MAX_PLUGIN_ICON_BYTES = 256 * 1024;

/** Built-in plugin and infrastructure ids that external plugins may never claim. */
export const RESERVED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "app",
  "core",
  "ext",
  "host",
  "desktop",
  "android",
  "platform",
  "rpc",
  "native",
  "connection",
  "logger",
  "storage",
  "settings",
  "credentials",
  "resources",
  "projects",
  "prompts",
  "models",
  "model-pi-ai",
  "tools",
  "tool-files",
  "tool-shell",
  "tool-todo",
  "tool-web",
  "permissions",
  "sandbox",
  "sessions",
  "changes",
  "workspace",
  "terminals",
  "terminal",
  "git",
  "diagnostics",
  "references",
  "skills",
  "mcp",
  "hooks",
  "subagents",
  "swarm",
  "memory",
  "search",
  "browser",
  "computer-use",
  "remote",
  "artifacts",
  "plugin-manager",
  "plugins",
  "i18n",
  "slots",
  "commands",
  "shell",
  "theme",
  "panel",
  "conversation",
  "context",
  "composer",
  "files",
  "palette",
  "notifications",
  "installed",
  "bundled",
  "staging",
  "trash",
  "compiled",
]);

const ICON_MIME: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const DANGEROUS_BINARY_EXTS: ReadonlySet<string> = new Set([".node", ".dll", ".exe", ".so", ".dylib"]);
const SOURCE_ENTRY_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const STYLE_EXTS: ReadonlySet<string> = new Set([".css"]);

const permissionSchema = z.enum(PLUGIN_PERMISSIONS);

const relativeEntrySchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !value.includes("\0") && !value.includes("\\"), "entry must use forward slashes without NUL")
  .refine(
    (value) => !value.startsWith("/") && !/^[a-zA-Z]:/.test(value),
    "entry must be a relative path inside the plugin directory",
  )
  .refine((value) => !value.split("/").includes(".."), "entry must not contain `..`");

const desktopFieldSchema = z.union([
  relativeEntrySchema,
  z.strictObject({
    entry: relativeEntrySchema,
    styles: z.array(relativeEntrySchema).max(16).exactOptional(),
    assets: relativeEntrySchema.exactOptional(),
  }),
]);

const sokamiBlockSchema = z.strictObject({
  manifestVersion: z.literal(1),
  id: z.string().regex(PLUGIN_ID_RE, "id must match ^[a-z][a-z0-9-]{2,31}$"),
  displayName: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).exactOptional(),
  icon: relativeEntrySchema.exactOptional(),
  /** Optional capability badges for human review; small local plugins may omit this completely. */
  permissions: z.array(permissionSchema).max(PLUGIN_PERMISSIONS.length).exactOptional(),
  platforms: z.array(z.string().min(1).max(32)).min(1).max(16).exactOptional(),
  host: relativeEntrySchema.exactOptional(),
  desktop: desktopFieldSchema.exactOptional(),
});

const authorSchema = z.union([
  z.string().trim().max(120),
  z.object({ name: z.string().trim().min(1).max(120) }).transform((a) => a.name),
]);

const packageJsonSchema = z.object({
  name: z.string().trim().min(1).max(214).optional(),
  version: z.string().trim().min(1).max(64),
  description: z.string().trim().max(400).optional(),
  author: authorSchema.optional(),
  homepage: z.string().trim().max(512).optional(),
  engines: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  sokami: sokamiBlockSchema,
});

/** Validated and resolved plugin manifest loaded from a directory on disk. */
export interface ParsedPluginManifest {
  readonly id: string;
  readonly packageName?: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly iconDataUrl?: string;
  readonly permissions: readonly PluginPermission[];
  readonly platforms?: readonly string[];
  readonly enginesSokami?: string;
  readonly hostEntry?: string;
  readonly hostEntryRel?: string;
  readonly desktopEntry?: string;
  readonly desktopEntryRel?: string;
  readonly desktopStyles: readonly string[];
  readonly desktopAssetsDir?: string;
  readonly hasDependencies: boolean;
  readonly dependencyKeys: readonly string[];
  readonly realDir: string;
  readonly rawPackageJson: Record<string, unknown>;
}

/** Compatibility verdict against the running Sokami version and OS platform. */
export interface CompatibilityVerdict {
  readonly compatible: boolean;
  readonly reason?: string;
}

/** Resolves a relative manifest path inside `realDir`, ensuring no symlink or traversal escapes the plugin root. */
export function resolvePluginFile(
  realDir: string,
  relPath: string,
  kind: "file" | "dir",
  options?: { readonly strictDir?: boolean },
): string {
  const strict = kind === "file" || options?.strictDir === true;
  const candidate = resolve(realDir, relPath);
  if (!isWithinPath(candidate, realDir, { strict })) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `manifest path "${relPath}" escapes plugin directory`);
  }
  if (!existsSync(candidate)) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `manifest path "${relPath}" does not exist`);
  }
  let resolvedReal: string;
  try {
    resolvedReal = realpathSync.native(candidate);
  } catch (error) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `manifest path "${relPath}" cannot be resolved`, {
      cause: error,
    });
  }
  if (!isWithinPath(resolvedReal, realDir, { strict })) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      `manifest path "${relPath}" resolves outside plugin directory`,
    );
  }
  const st = statSync(resolvedReal);
  if (kind === "file" && !st.isFile()) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `manifest path "${relPath}" is not a regular file`);
  }
  if (kind === "dir" && !st.isDirectory()) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `manifest path "${relPath}" is not a directory`);
  }
  return resolvedReal;
}

/** Rejects active content inside SVG icons before encoding them as `data:image/svg+xml;base64,...`. */
export function isSafeSvg(content: string): boolean {
  const lower = content.toLowerCase();
  if (/<!(?:doctype|entity)\b/.test(lower)) return false;
  // Block both bare and XML namespace-prefixed active tags (`<script>`, `<svg:script>`, SMIL `<animate>`/`<set>`).
  if (
    /<(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|object|embed|animate|animatemotion|animatetransform|set|handler)\b/.test(
      lower,
    )
  ) {
    return false;
  }
  if (/\bon[a-z]+\s*=/.test(lower)) return false;
  if (/@import\b|expression\s*\(/i.test(content)) return false;
  if (/(?:href|xlink:href)\s*=\s*["']\s*(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml))/i.test(content)) {
    return false;
  }
  return true;
}

function loadSafeIconDataUrl(realDir: string, iconRel: string): string {
  const iconPath = resolvePluginFile(realDir, iconRel, "file");
  const ext = extname(iconPath).toLowerCase();
  const mime = ICON_MIME[ext];
  if (mime === undefined) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      `unsupported plugin icon extension "${ext}" (allowed: svg, png, jpg, webp)`,
    );
  }
  const st = statSync(iconPath);
  if (st.size > MAX_PLUGIN_ICON_BYTES) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      `plugin icon "${iconRel}" exceeds maximum size (${MAX_PLUGIN_ICON_BYTES} bytes)`,
    );
  }
  const bytes = readFileSync(iconPath);
  if (ext === ".svg") {
    const text = bytes.toString("utf8");
    if (!isSafeSvg(text)) {
      throw new SokamiError(PluginErrorCode.invalidManifest, `plugin SVG icon "${iconRel}" contains disallowed markup`);
    }
  }
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function safeHomepage(url: string | undefined): string | undefined {
  if (url === undefined || url === "") return undefined;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    // Ignore malformed optional homepage URLs rather than blocking a local plugin.
  }
  return undefined;
}

/** Reads and strictly validates `<pluginDir>/package.json` and all declared `sokami` entry files. */
export function readPluginManifest(pluginDir: string): ParsedPluginManifest {
  let realDir: string;
  try {
    realDir = realpathSync.native(resolve(pluginDir));
  } catch (error) {
    throw new SokamiError(PluginErrorCode.invalidSource, `plugin directory not found: ${pluginDir}`, { cause: error });
  }
  if (!statSync(realDir).isDirectory()) {
    throw new SokamiError(PluginErrorCode.invalidSource, `plugin path is not a directory: ${pluginDir}`);
  }
  const pkgPath = resolvePluginFile(realDir, "package.json", "file");
  const pkgStat = statSync(pkgPath);
  if (pkgStat.size > MAX_PACKAGE_JSON_BYTES) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      `package.json exceeds maximum size (${MAX_PACKAGE_JSON_BYTES} bytes)`,
    );
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      `invalid package.json JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const parsed = packageJsonSchema.safeParse(rawJson);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first === undefined ? "package.json" : first.path.join(".") || "package.json";
    throw new SokamiError(PluginErrorCode.invalidManifest, `${path}: ${first?.message ?? "invalid manifest"}`);
  }
  const data = parsed.data;
  const sokami = data.sokami;
  if (RESERVED_PLUGIN_IDS.has(sokami.id)) {
    throw new SokamiError(PluginErrorCode.reservedId, `plugin id "${sokami.id}" is reserved by Sokami`);
  }
  if (semver.valid(data.version) === null) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `version "${data.version}" must be valid SemVer`);
  }
  const enginesSokami = data.engines?.sokami?.trim();
  if (enginesSokami !== undefined && enginesSokami !== "" && semver.validRange(enginesSokami) === null) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      `engines.sokami "${enginesSokami}" is not a valid SemVer range`,
    );
  }
  if (sokami.host === undefined && sokami.desktop === undefined) {
    throw new SokamiError(
      PluginErrorCode.invalidManifest,
      "sokami manifest must declare at least one of `host` or `desktop`",
    );
  }

  let hostEntry: string | undefined;
  if (sokami.host !== undefined) {
    hostEntry = resolvePluginFile(realDir, sokami.host, "file");
    const ext = extname(hostEntry).toLowerCase();
    if (!SOURCE_ENTRY_EXTS.has(ext)) {
      throw new SokamiError(PluginErrorCode.invalidManifest, `unsupported host entry extension "${ext}"`);
    }
  }

  let desktopEntry: string | undefined;
  let desktopEntryRel: string | undefined;
  const desktopStyles: string[] = [];
  let desktopAssetsDir: string | undefined;
  if (sokami.desktop !== undefined) {
    const desk = typeof sokami.desktop === "string" ? { entry: sokami.desktop } : sokami.desktop;
    desktopEntryRel = desk.entry;
    desktopEntry = resolvePluginFile(realDir, desk.entry, "file");
    const ext = extname(desktopEntry).toLowerCase();
    if (!SOURCE_ENTRY_EXTS.has(ext)) {
      throw new SokamiError(PluginErrorCode.invalidManifest, `unsupported desktop entry extension "${ext}"`);
    }
    for (const styleRel of desk.styles ?? []) {
      const styleAbs = resolvePluginFile(realDir, styleRel, "file");
      if (!STYLE_EXTS.has(extname(styleAbs).toLowerCase())) {
        throw new SokamiError(PluginErrorCode.invalidManifest, `desktop style "${styleRel}" must be a .css file`);
      }
      desktopStyles.push(styleAbs);
    }
    if (desk.assets !== undefined) {
      // Disallow exposing the entire plugin root via `"."` or `"./"`.
      desktopAssetsDir = resolvePluginFile(realDir, desk.assets, "dir", { strictDir: true });
    }
  }

  const iconDataUrl = sokami.icon === undefined ? undefined : loadSafeIconDataUrl(realDir, sokami.icon);
  const permissions = [...new Set(sokami.permissions ?? [])];
  const description = sokami.description ?? data.description;
  const homepage = safeHomepage(data.homepage);
  const depKeys = [...Object.keys(data.dependencies ?? {}), ...Object.keys(data.optionalDependencies ?? {})].sort();

  return {
    id: sokami.id,
    ...(data.name !== undefined ? { packageName: data.name } : {}),
    displayName: sokami.displayName,
    version: data.version,
    ...(description !== undefined && description !== "" ? { description } : {}),
    ...(data.author !== undefined && data.author !== "" ? { author: data.author } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
    ...(iconDataUrl !== undefined ? { iconDataUrl } : {}),
    permissions,
    ...(sokami.platforms !== undefined ? { platforms: sokami.platforms } : {}),
    ...(enginesSokami !== undefined && enginesSokami !== "" ? { enginesSokami } : {}),
    ...(hostEntry !== undefined ? { hostEntry, hostEntryRel: sokami.host } : {}),
    ...(desktopEntry !== undefined && desktopEntryRel !== undefined ? { desktopEntry, desktopEntryRel } : {}),
    desktopStyles,
    ...(desktopAssetsDir !== undefined ? { desktopAssetsDir } : {}),
    hasDependencies: depKeys.length > 0,
    dependencyKeys: depKeys,
    realDir,
    rawPackageJson: rawJson as Record<string, unknown>,
  };
}

/** Evaluates OS platform and `engines.sokami` compatibility (including prerelease app versions). */
export function checkPluginCompatibility(
  manifest: Pick<ParsedPluginManifest, "platforms" | "enginesSokami">,
  appVersion: string,
  platform: NodeJS.Platform = process.platform,
): CompatibilityVerdict {
  if (manifest.platforms !== undefined && !manifest.platforms.includes(platform)) {
    return {
      compatible: false,
      reason: `不支持当前操作系统 ${platform}（插件要求：${manifest.platforms.join(", ")}）`,
    };
  }
  if (manifest.enginesSokami !== undefined) {
    const validApp = semver.valid(appVersion);
    if (validApp === null) {
      return { compatible: false, reason: `应用版本 "${appVersion}" 无法参与 SemVer 比较` };
    }
    if (!semver.satisfies(validApp, manifest.enginesSokami, { includePrerelease: true })) {
      return {
        compatible: false,
        reason: `要求 Sokami ${manifest.enginesSokami}，当前版本为 ${appVersion}`,
      };
    }
  }
  return { compatible: true };
}

/** Returns permissions newly introduced by `next` relative to `prev`. */
export function diffPermissions(
  prev: readonly PluginPermission[],
  next: readonly PluginPermission[],
): PluginPermission[] {
  const existing = new Set(prev);
  return next.filter((perm) => !existing.has(perm));
}

/**
 * Scans a plugin directory for native/executable binaries (`.node`, `.dll`, `.exe`, `.so`, `.dylib`).
 * Set `skipNodeModules: true` when validating untrusted source archives before dependency installation,
 * or `onlyNativeAddons: true` to detect `.node` binaries inside installed `node_modules/`.
 */
export function scanPluginBinaries(
  rootDir: string,
  options?: { readonly skipNodeModules?: boolean; readonly onlyNativeAddons?: boolean; readonly maxResults?: number },
): string[] {
  const skipNodeModules = options?.skipNodeModules ?? false;
  const onlyNativeAddons = options?.onlyNativeAddons ?? false;
  const maxResults = options?.maxResults ?? 64;
  const hits: string[] = [];

  const walk = (dir: string): void => {
    if (hits.length >= maxResults) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (hits.length >= maxResults) return;
      if (name === ".git") continue;
      if (skipNodeModules && name === "node_modules") continue;
      const full = join(dir, name);
      let lst: ReturnType<typeof lstatSync>;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(full);
        continue;
      }
      if (!lst.isFile()) continue;
      const ext = extname(name).toLowerCase();
      if (onlyNativeAddons ? ext === ".node" : DANGEROUS_BINARY_EXTS.has(ext)) {
        hits.push(relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  };

  walk(rootDir);
  return hits.sort();
}
