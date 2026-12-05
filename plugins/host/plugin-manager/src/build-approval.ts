// DSH-grade `pnpm-workspace.yaml` `allowBuilds` validator/updater and build-script discovery for `pnpm` and `npm`.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { atomicWriteUtf8Sync } from "@sokami/text-io";
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, Scalar, YAMLMap, YAMLSeq } from "yaml";
import { PluginErrorCode } from "./protocol.ts";

export const LIFECYCLE_SCRIPT_KEYS = [
  "preinstall",
  "install",
  "postinstall",
  "prepare",
  "preprepare",
  "postprepare",
  "prepublish",
  "prepublishOnly",
] as const;

const DEP_LIFECYCLE_KEYS = ["preinstall", "install", "postinstall", "prepare"] as const;

/** Top-level `pnpm-workspace.yaml` / `package.json#pnpm` keys that can bypass build approval or execute arbitrary JS/shells. */
export const FORBIDDEN_PNPM_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "dangerouslyAllowAllBuilds",
  "dangerously-allow-all-builds",
  "onlyBuiltDependencies",
  "only-built-dependencies",
  "onlyBuiltDependenciesFile",
  "only-built-dependencies-file",
  "neverBuiltDependencies",
  "never-built-dependencies",
  "ignoredBuiltDependencies",
  "ignored-built-dependencies",
  "pnpmfile",
  "globalPnpmfile",
  "global-pnpmfile",
  "ignorePnpmfile",
  "ignore-pnpmfile",
  "configDependencies",
  "config-dependencies",
  "scriptShell",
  "script-shell",
  "shellEmulator",
  "shell-emulator",
  "sideEffectsCache",
  "hooks",
  "patchedDependencies",
  "overrides",
]);

/** Only these exact top-level keys may appear in a Sokami-managed plugin `pnpm-workspace.yaml`. */
const ALLOWED_WORKSPACE_ROOT_KEYS: ReadonlySet<string> = new Set(["packages", "allowBuilds"]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters and NUL in package identifiers.
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WILDCARD_RE = /[*?]/;
const CREDENTIALED_URL_RE =
  /(?:^|@)(?:git\+)?(?:https?|ssh|git|ftps?):\/\/[^/@]*:[^/@]*@|(?:^|@)(?:git\+)?(?:https?|git|ftps?):\/\/[^/@]+@/i;

/** Strict npm package name (`esbuild`, `@scope/sharp`). */
const STRICT_NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
/** Strict npm package spec (`pkg`, `@scope/pkg`, `pkg@1.2.3`, `pkg@^1.2.3`, `@scope/pkg@1.2.3-rc.1`). */
const STRICT_PKG_KEY_RE =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[0-9a-zA-Z._+-]+)?$|^git\+https:\/\/[a-zA-Z0-9._:/#+-]+$/;

/** Validates a single package key destined for `pnpm-workspace.yaml` `allowBuilds`. */
export function validateBuildPackageKey(rawKey: string): string {
  if (typeof rawKey !== "string" || rawKey.length === 0 || rawKey.length > 256) {
    throw new SokamiError(PluginErrorCode.invalidBuildApproval, "build approval package key must be 1–256 chars");
  }
  if (rawKey !== rawKey.trim() || /\s/.test(rawKey) || CONTROL_CHAR_RE.test(rawKey)) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      `build approval key "${rawKey}" contains whitespace or control characters`,
    );
  }
  if (rawKey.startsWith("-")) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      `build approval key "${rawKey}" must not start with "-"`,
    );
  }
  if (WILDCARD_RE.test(rawKey)) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      `build approval key "${rawKey}" must not contain wildcards (* or ?)`,
    );
  }
  if (CREDENTIALED_URL_RE.test(rawKey)) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      "build approval key must not contain a Git URL with embedded credentials",
    );
  }
  if (!STRICT_PKG_KEY_RE.test(rawKey)) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      `build approval key "${rawKey}" is not a valid package identifier`,
    );
  }
  return rawKey;
}

function walkRejectUnsafeYaml(node: unknown): void {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (isAlias(node)) {
    throw new SokamiError(PluginErrorCode.invalidBuildApproval, "pnpm-workspace.yaml must not contain YAML aliases");
  }
  const meta = node as { anchor?: unknown; tag?: unknown };
  if (typeof meta.anchor === "string" && meta.anchor.length > 0) {
    throw new SokamiError(PluginErrorCode.invalidBuildApproval, "pnpm-workspace.yaml must not contain YAML anchors");
  }
  if (typeof meta.tag === "string" && meta.tag.length > 0) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      `pnpm-workspace.yaml must not contain explicit YAML tags ("${meta.tag}")`,
    );
  }
  if (isMap(node)) {
    for (const item of node.items) {
      walkRejectUnsafeYaml(item);
    }
    return;
  }
  if (isPair(node)) {
    if (isScalar(node.key) && node.key.value === "<<") {
      throw new SokamiError(
        PluginErrorCode.invalidBuildApproval,
        "pnpm-workspace.yaml must not contain YAML merge keys (<<)",
      );
    }
    walkRejectUnsafeYaml(node.key);
    walkRejectUnsafeYaml(node.value);
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) {
      walkRejectUnsafeYaml(item);
    }
  }
}

/**
 * Parses `<pluginDir>/pnpm-workspace.yaml` safely using `yaml` AST inspection.
 * Rejects syntax errors, YAML anchors/aliases/tags/`<<` merge keys, forbidden pnpm build/hook sibling keys,
 * unsafe `packages` globs, wildcards, credentialed Git URLs, and non-boolean `allowBuilds` values.
 */
export function readSafeAllowBuilds(workspaceYamlText: string): Record<string, boolean> {
  const doc = parseDocument(workspaceYamlText, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new SokamiError(
      PluginErrorCode.invalidBuildApproval,
      `invalid pnpm-workspace.yaml: ${doc.errors[0]?.message ?? "parse error"}`,
    );
  }
  walkRejectUnsafeYaml(doc.contents);
  const out = Object.create(null) as Record<string, boolean>;
  if (doc.contents === null || doc.contents === undefined) return out;
  if (!isMap(doc.contents)) {
    throw new SokamiError(PluginErrorCode.invalidBuildApproval, "pnpm-workspace.yaml root must be a YAML mapping");
  }

  for (const pair of doc.contents.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      throw new SokamiError(PluginErrorCode.invalidBuildApproval, "pnpm-workspace.yaml top-level keys must be strings");
    }
    const topKey = pair.key.value;
    if (FORBIDDEN_PNPM_CONFIG_KEYS.has(topKey) || !ALLOWED_WORKSPACE_ROOT_KEYS.has(topKey)) {
      throw new SokamiError(
        PluginErrorCode.invalidBuildApproval,
        `pnpm-workspace.yaml contains disallowed top-level key "${topKey}"`,
      );
    }
    if (topKey === "packages") {
      if (!isSeq(pair.value)) {
        throw new SokamiError(PluginErrorCode.invalidBuildApproval, "pnpm-workspace.yaml packages must be a list");
      }
      for (const entry of pair.value.items) {
        if (!isScalar(entry) || entry.value !== ".") {
          throw new SokamiError(
            PluginErrorCode.invalidBuildApproval,
            'pnpm-workspace.yaml packages may only contain ["."]',
          );
        }
      }
    }
  }

  const allowNode = doc.contents.get("allowBuilds", true);
  if (allowNode === undefined || allowNode === null) return out;
  if (!isMap(allowNode)) {
    throw new SokamiError(PluginErrorCode.invalidBuildApproval, "pnpm-workspace.yaml allowBuilds must be a YAML map");
  }
  for (const pair of allowNode.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      throw new SokamiError(PluginErrorCode.invalidBuildApproval, "allowBuilds keys must be strings");
    }
    const key = validateBuildPackageKey(pair.key.value);
    if (!isScalar(pair.value) || typeof pair.value.value !== "boolean") {
      throw new SokamiError(PluginErrorCode.invalidBuildApproval, `allowBuilds["${key}"] must be a boolean`);
    }
    out[key] = pair.value.value;
  }
  return out;
}

/**
 * Atomically writes a clean, minimal `<pluginDir>/pnpm-workspace.yaml` (`packages: ["."]` + `allowBuilds`)
 * so pnpm anchors the workspace at `pluginDir` without walking ancestor directories AND honors `allowBuilds`.
 * When `validateExisting` is true (default), strictly validates any pre-existing file first.
 */
export function writePnpmAllowBuilds(
  pluginDir: string,
  approvedPackages: readonly string[],
  blockedPackages: readonly string[] = [],
  options?: { readonly replaceUntrusted?: boolean },
): void {
  const yamlPath = join(pluginDir, "pnpm-workspace.yaml");
  if (options?.replaceUntrusted !== true && existsSync(yamlPath)) {
    readSafeAllowBuilds(readFileSync(yamlPath, "utf8"));
  }
  const doc = parseDocument("{}\n");
  const rootMap = new YAMLMap();
  const pkgsSeq = new YAMLSeq<Scalar<string>>();
  pkgsSeq.add(new Scalar("."));
  rootMap.set("packages", pkgsSeq);

  const allowMap = new YAMLMap<Scalar<string>, Scalar<boolean>>();
  const merged = new Map<string, boolean>();
  for (const pkg of blockedPackages) {
    merged.set(validateBuildPackageKey(pkg), false);
  }
  for (const pkg of approvedPackages) {
    merged.set(validateBuildPackageKey(pkg), true);
  }
  for (const key of [...merged.keys()].sort()) {
    allowMap.set(new Scalar(key), new Scalar(merged.get(key) === true));
  }
  rootMap.set("allowBuilds", allowMap);
  (doc as { contents: unknown }).contents = rootMap;
  atomicWriteUtf8Sync(yamlPath, doc.toString());
}

/**
 * Reads structured `ignoredBuilds` recorded by pnpm v10/v12 in `<pluginDir>/node_modules/.modules.yaml` when present.
 */
export function readPnpmModulesIgnoredBuilds(pluginDir: string): string[] {
  const modulesYaml = join(pluginDir, "node_modules", ".modules.yaml");
  if (!existsSync(modulesYaml)) return [];
  try {
    const raw = readFileSync(modulesYaml, "utf8");
    const doc = parseDocument(raw, { uniqueKeys: false });
    if (!isMap(doc.contents)) return [];
    const node = doc.contents.get("ignoredBuilds", true);
    if (!isSeq(node)) return [];
    const found = new Set<string>();
    for (const item of node.items) {
      if (!isScalar(item) || typeof item.value !== "string") continue;
      const trimmed = item.value.trim();
      try {
        found.add(validateBuildPackageKey(trimmed));
      } catch {
        // Ignore unparseable entries.
      }
    }
    return [...found].sort();
  } catch {
    return [];
  }
}

/** Strips Unicode boxen / table borders from pnpm stdout lines. */
function stripBoxBorders(line: string): string {
  return line
    .replace(/^[\s│┃┆┇┊┋╭╮╰╯┌┐└┘├┤┬┴┼─━]+/, "")
    .replace(/[\s│┃┆┇┊┋╭╮╰╯┌┐└┘├┤┬┴┼─━]+$/, "")
    .trim();
}

/**
 * Extracts package identifiers whose lifecycle build scripts were ignored by pnpm v10/v12 or blocked via
 * `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`. Prefers `<pluginDir>/node_modules/.modules.yaml` when `pluginDir` is given.
 */
export function parsePnpmIgnoredBuildScripts(output: string, pluginDir?: string): string[] {
  const found = new Set<string>();
  if (pluginDir !== undefined) {
    for (const item of readPnpmModulesIgnoredBuilds(pluginDir)) {
      found.add(item);
    }
  }

  const clean = output.replace(/\r\n/g, "\n");
  const lines = clean.split("\n").map(stripBoxBorders);

  // Format 1 (single-line or boxen-wrapped):
  // `Ignored build scripts: esbuild, sharp@0.33.5.`
  // `Ignored build scripts: esbuild, sharp. Run "pnpm approve-builds" to pick...`
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const header = /Ignored build scripts:[ \t]*(.*)$/i.exec(line);
    if (header === null) continue;
    let collected = (header[1] ?? "").trim();
    // Unfold wrapped continuation lines inside boxen until period or `Run "pnpm approve-builds"` or blank line.
    if (collected !== "" && !collected.includes(".") && !/\bRun\s+["']?pnpm/i.test(collected)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const cont = lines[j] ?? "";
        if (cont === "" || /^Run\s+["']?pnpm/i.test(cont) || /^[-*•]\s/.test(cont)) break;
        collected = `${collected} ${cont}`;
        if (cont.includes(".") || /\bRun\s+["']?pnpm/i.test(cont)) break;
      }
    }
    if (collected !== "") {
      // Truncate before `Run "pnpm approve-builds"...` guidance text.
      const beforeRun = collected.replace(/\.?\s+Run\s+["']?pnpm[\s\S]*$/i, "").replace(/\.+$/, "");
      for (const part of beforeRun.split(",")) {
        const token = part.trim().replace(/^['"`]|['"`.,]+$/g, "");
        if (token !== "") found.add(token);
      }
    } else {
      // Format 3: bullet list under `Warning: Ignored build scripts:`
      for (let j = i + 1; j < lines.length; j += 1) {
        const bulletLine = lines[j] ?? "";
        const bullet = /^[-*•]\s+([^\s]+)/.exec(bulletLine);
        if (bullet?.[1] !== undefined) {
          found.add(bullet[1].replace(/^['"`]|['"`.,]+$/g, ""));
        } else if (bulletLine !== "") {
          break;
        }
      }
    }
  }

  // Format 2: `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` (both pnpm 10.x wording and older variants)
  if (clean.includes("ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED")) {
    const depRe =
      /The git-hosted package ["'`]?([^\s"'`]+)["'`]? (?:needs to execute build scripts|cannot be prepared)|prepare script of ["'`]?([^\s,"'`]+)["'`]?/gi;
    let matchedAny = false;
    for (const match of clean.matchAll(depRe)) {
      const candidate = (match[1] ?? match[2] ?? "").trim().replace(/^['"`]|['"`.,]+$/g, "");
      if (candidate !== "") {
        found.add(candidate);
        matchedAny = true;
      }
    }
    if (!matchedAny) {
      const altRe = /git\+https?:\/\/[^\s'"]+/gi;
      for (const match of clean.matchAll(altRe)) {
        const candidate = match[0].replace(/[.,;)]+$/, "");
        if (!CREDENTIALED_URL_RE.test(candidate)) found.add(candidate);
      }
    }
  }

  const safe: string[] = [];
  for (const item of [...found].sort()) {
    try {
      safe.push(validateBuildPackageKey(item));
    } catch {
      // Ignore malformed/credentialed tokens from raw stdout rather than crashing output parsing.
    }
  }
  return safe;
}

/**
 * Scans `<pluginDir>/node_modules` for packages declaring `preinstall`/`install`/`postinstall`/`prepare`
 * lifecycle scripts OR containing an implicit `binding.gyp` native build target (used on the `npm` fallback path).
 * Always uses the directory-derived package name validated against strict npm naming rules (never trusts `parsed.name`).
 */
export function scanNpmLifecycleScripts(pluginDir: string, maxDepth = 4): string[] {
  const rootNm = join(pluginDir, "node_modules");
  if (!existsSync(rootNm)) return [];
  const hits = new Set<string>();

  const inspectPackage = (pkgDir: string, dirPkgName: string, depth: number): void => {
    const pkgJsonPath = join(pkgDir, "package.json");
    let hasBuild = existsSync(join(pkgDir, "binding.gyp"));
    if (!hasBuild && existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
          scripts?: Record<string, unknown>;
        };
        const scripts = parsed.scripts;
        if (typeof scripts === "object" && scripts !== null) {
          hasBuild = DEP_LIFECYCLE_KEYS.some(
            (key) => typeof scripts[key] === "string" && (scripts[key] as string).trim() !== "",
          );
        }
      } catch {
        // Skip unreadable dependency package.json.
      }
    }
    if (hasBuild && STRICT_NPM_NAME_RE.test(dirPkgName)) {
      hits.add(dirPkgName);
    }
    if (depth < maxDepth) {
      const nestedNm = join(pkgDir, "node_modules");
      if (existsSync(nestedNm)) scanNodeModules(nestedNm, depth + 1);
    }
  };

  const scanNodeModules = (nmDir: string, depth: number): void => {
    let entries: string[];
    try {
      entries = readdirSync(nmDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === ".bin" || name === ".pnpm" || name.startsWith(".")) continue;
      const full = join(nmDir, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
      } catch {
        continue;
      }
      if (name.startsWith("@")) {
        let scoped: string[];
        try {
          scoped = readdirSync(full);
        } catch {
          continue;
        }
        for (const sub of scoped) {
          const subDir = join(full, sub);
          try {
            const st = lstatSync(subDir);
            if (st.isSymbolicLink() || !st.isDirectory()) continue;
          } catch {
            continue;
          }
          inspectPackage(subDir, `${name}/${sub}`, depth);
        }
      } else {
        inspectPackage(full, name, depth);
      }
    }
  };

  scanNodeModules(rootNm, 0);
  return [...hits].sort();
}

/**
 * Verifies every requested build approval key is valid, currently pending (`stale-approval` guard),
 * and that any on-disk `pnpm-workspace.yaml` has not been externally altered to grant extra builds.
 */
export function validatePendingBuildApprovals(options: {
  readonly pluginDir: string;
  readonly pendingBuilds: readonly string[];
  readonly approvedBuilds: readonly string[];
  readonly requestedPackages: readonly string[];
}): string[] {
  if (options.requestedPackages.length === 0) {
    throw new SokamiError(PluginErrorCode.invalidBuildApproval, "at least one package must be specified to approve");
  }
  const approvedSet = new Set(options.approvedBuilds.map((pkg) => validateBuildPackageKey(pkg)));
  const yamlPath = join(options.pluginDir, "pnpm-workspace.yaml");
  if (existsSync(yamlPath)) {
    const onDisk = readSafeAllowBuilds(readFileSync(yamlPath, "utf8"));
    for (const [key, allowed] of Object.entries(onDisk)) {
      if (allowed && !approvedSet.has(key)) {
        throw new SokamiError(
          PluginErrorCode.staleApproval,
          `pnpm-workspace.yaml contains unrecorded approved build "${key}" — please re-inspect or reinstall plugin`,
        );
      }
    }
  }
  const pendingSet = new Set(options.pendingBuilds);

  const stale: string[] = [];
  for (const raw of options.requestedPackages) {
    const key = validateBuildPackageKey(raw);
    if (!pendingSet.has(key)) {
      stale.push(key);
    } else {
      approvedSet.add(key);
    }
  }
  if (stale.length > 0) {
    throw new SokamiError(
      PluginErrorCode.staleApproval,
      `build approval is stale — packages are no longer pending: ${stale.join(", ")}`,
      { details: { stale, pending: [...options.pendingBuilds] } },
    );
  }
  return [...approvedSet].sort();
}
