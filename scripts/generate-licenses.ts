// Build-time third-party open-source license manifest generator.
// Scans production dependencies installed under `node_modules` (including pnpm workspace deps),
// deduplicates by `name@version`, and writes `apps/desktop/out/renderer/licenses.json`.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface LicenseEntry {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly author?: string;
  readonly description?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly licenseText?: string;
}

export interface LicenseManifest {
  readonly generatedAt: string;
  readonly appVersion: string;
  readonly count: number;
  readonly packages: readonly LicenseEntry[];
}

const LICENSE_FILE_RE = /^(license|licence|copying)([-._][a-z0-9._-]+)?(\.(md|txt|markdown))?$/iu;
const NOTICE_FILE_RE =
  /^(notice|third[-_ ]?party[-_ ]?(notices?|licenses?))([-._][a-z0-9._-]+)?(\.(md|txt|markdown))?$/iu;
const EXCLUDED_EXT_RE =
  /\.(c|cjs|cpp|css|d\.ts|go|h|html|java|js|json|kt|map|mjs|mts|png|ps1|py|rs|sh|svg|ts|tsx|wasm|xml|yaml|yml)$/iu;
const MAX_LICENSE_TEXT_CHARS = 64_000;
const DISQUALIFYING_LICENSE_MARKERS_RE =
  /\b(?:AGPL|GPL|LGPL|MPL|EPL|CDDL|CPAL|EUPL|OSL|SSPL|BUSL|BSL|WTFPL|CC-BY-NC|CC-BY-ND)\b|GNU\s+(?:General|Lesser|Affero)\s+Public\s+License|Mozilla\s+Public\s+License|Eclipse\s+Public\s+License|Commons\s+Clause|LLVM-exception|\bWITH\s+[A-Za-z0-9.-]*exception\b|Good,\s+not\s+Evil|non[- ]commercial|dual[- ]licen[cs]e|alternatively\s+licensed/iu;
const DISALLOWED_SPDX_EXPRESSION_RE = /^(?:UNKNOWN|UNLICENSED|PROPRIETARY|SEE\s+LICENSE\b.*)$/iu;
const STRONG_COPYLEFT_TOKEN_RE = /\b(?:AGPL|GPL|SSPL|BUSL)(?:-\d|\b)/iu;

function extractAuthor(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (
    typeof raw === "object" &&
    raw !== null &&
    "name" in raw &&
    typeof raw.name === "string" &&
    raw.name.trim() !== ""
  ) {
    return raw.name.trim();
  }
  return undefined;
}

function extractRepository(raw: unknown): string | undefined {
  let url: string | undefined;
  if (typeof raw === "string") url = raw.trim();
  else if (typeof raw === "object" && raw !== null && "url" in raw && typeof raw.url === "string") {
    url = raw.url.trim();
  }
  if (url === undefined || url === "") return undefined;
  return url.replace(/^git\+/u, "").replace(/\.git$/u, "");
}

export function inferLicenseFromText(licenseText: string | undefined): string | undefined {
  if (licenseText === undefined) return undefined;
  const text = licenseText.replace(/\r\n/gu, "\n").trim();
  if (text === "" || text.length > 20_000) return undefined;
  // Never guess from concatenated multi-file bundles.
  if (text.startsWith("=== ") && text.includes(" ===\n")) return undefined;
  // Reject any copyleft, exception, dual-license, or non-standard restriction anywhere in full text.
  if (DISQUALIFYING_LICENSE_MARKERS_RE.test(text)) return undefined;

  const firstLines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .slice(0, 5)
    .join("\n");
  const normalized = text.replace(/\s+/gu, " ");

  if (
    text.length <= 2_500 &&
    /^(?:The\s+)?MIT\s+License(?:\s*\(MIT\))?$/imu.test(firstLines) &&
    normalized.includes("Permission is hereby granted, free of charge") &&
    normalized.includes('THE SOFTWARE IS PROVIDED "AS IS"') &&
    normalized.includes("IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE")
  ) {
    return "MIT";
  }
  if (
    text.length <= 2_000 &&
    /^ISC\s+License$/imu.test(firstLines) &&
    normalized.includes("Permission to use, copy, modify") &&
    normalized.includes('THE SOFTWARE IS PROVIDED "AS IS"')
  ) {
    return "ISC";
  }
  if (
    text.length <= 16_000 &&
    /^Apache\s+License$/imu.test(firstLines) &&
    /^Version\s+2\.0,\s+January\s+2004$/imu.test(firstLines) &&
    normalized.includes("http://www.apache.org/licenses/") &&
    normalized.includes("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION")
  ) {
    return "Apache-2.0";
  }
  return undefined;
}

export function isAcceptableLicenseExpression(expr: string): boolean {
  const trimmed = expr.trim();
  if (trimmed === "" || DISALLOWED_SPDX_EXPRESSION_RE.test(trimmed)) return false;
  // Split top-level OR alternatives: acceptable if at least one alternative has no strong copyleft.
  const stripped = trimmed.replace(/^\((.*)\)$/u, "$1").trim();
  const alternatives = stripped.split(/\s+OR\s+/u).map((s) => s.trim());
  return alternatives.some(
    (alt) => alt !== "" && !DISALLOWED_SPDX_EXPRESSION_RE.test(alt) && !STRONG_COPYLEFT_TOKEN_RE.test(alt),
  );
}

export function validateLicenseManifest(manifest: LicenseManifest): readonly string[] {
  const issues: string[] = [];
  if (manifest.count <= 0 || manifest.packages.length === 0) {
    issues.push("License manifest is empty.");
  }
  if (manifest.count !== manifest.packages.length) {
    issues.push(`Manifest count mismatch (${manifest.count} !== ${manifest.packages.length}).`);
  }
  for (const pkg of manifest.packages) {
    if (!isAcceptableLicenseExpression(pkg.license)) {
      issues.push(`${pkg.name}@${pkg.version}: disallowed license "${pkg.license}"`);
    }
  }
  return issues;
}

function extractLicense(pkg: Record<string, unknown>, licenseText?: string): string {
  if (typeof pkg.license === "string" && pkg.license.trim() !== "") return pkg.license.trim();
  if (
    typeof pkg.license === "object" &&
    pkg.license !== null &&
    "type" in pkg.license &&
    typeof pkg.license.type === "string" &&
    pkg.license.type.trim() !== ""
  ) {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses)) {
    const types = pkg.licenses
      .map((item) =>
        typeof item === "object" && item !== null && "type" in item && typeof item.type === "string"
          ? item.type.trim()
          : "",
      )
      .filter((s) => s !== "");
    if (types.length > 0) return types.join(" OR ");
  }
  return inferLicenseFromText(licenseText) ?? "UNKNOWN";
}

export function readLicenseText(pkgDir: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(pkgDir).sort((a, b) => a.localeCompare(b));
  } catch {
    return undefined;
  }
  const licenseFiles = names.filter((n) => !EXCLUDED_EXT_RE.test(n) && LICENSE_FILE_RE.test(n));
  const noticeFiles = names.filter(
    (n) => !EXCLUDED_EXT_RE.test(n) && NOTICE_FILE_RE.test(n) && !licenseFiles.includes(n),
  );
  const picked = [...licenseFiles, ...noticeFiles];
  if (picked.length === 0) return undefined;

  const sections: string[] = [];
  for (const name of picked) {
    const full = join(pkgDir, name);
    try {
      if (!statSync(full).isFile()) continue;
      const raw = readFileSync(full, "utf8").replace(/\r\n/gu, "\n").trim();
      if (raw === "") continue;
      sections.push(picked.length > 1 ? `=== ${name} ===\n${raw}` : raw);
    } catch {
      // Skip unreadable file.
    }
  }
  if (sections.length === 0) return undefined;
  const combined = sections.join("\n\n");
  return combined.length > MAX_LICENSE_TEXT_CHARS ? `${combined.slice(0, MAX_LICENSE_TEXT_CHARS)}\n…` : combined;
}

interface RawPkgJson {
  name?: unknown;
  version?: unknown;
  license?: unknown;
  licenses?: unknown;
  author?: unknown;
  description?: unknown;
  homepage?: unknown;
  repository?: unknown;
  dependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

/** Build-time / type-only dev tooling packages never shipped inside the packaged desktop bundle. */
const BUILD_TOOL_PACKAGES: ReadonlySet<string> = new Set([
  "@biomejs/biome",
  "@tailwindcss/vite",
  "@vitejs/plugin-react",
  "electron",
  "electron-builder",
  "electron-vite",
  "tailwindcss",
  "typescript",
  "vite",
]);

function isExcludedBuildDep(name: string): boolean {
  return name.startsWith("@types/") || BUILD_TOOL_PACKAGES.has(name);
}

function readPkgJson(pkgDir: string): RawPkgJson | null {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return null;
  try {
    return JSON.parse(readFileSync(pkgJsonPath, "utf8")) as RawPkgJson;
  } catch {
    return null;
  }
}

function resolveDependencyDir(fromDir: string, depName: string, repoRoot: string): string | null {
  const realRoot = realpathSync.native(repoRoot);
  let cur = fromDir;
  while (true) {
    const candidate = join(cur, "node_modules", depName);
    if (existsSync(join(candidate, "package.json"))) {
      try {
        return realpathSync.native(candidate);
      } catch {
        return candidate;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
    if (cur.length < dirname(realRoot).length) break;
  }
  const hoisted = join(repoRoot, "node_modules", depName);
  if (existsSync(join(hoisted, "package.json"))) {
    try {
      return realpathSync.native(hoisted);
    } catch {
      return hoisted;
    }
  }
  return null;
}

function collectProductionClosure(repoRoot: string, out: Map<string, LicenseEntry>): void {
  const visitedDirs = new Set<string>();
  const queue: { readonly dir: string; readonly includeBundledDevDeps: boolean }[] = [];

  const enqueue = (dir: string, includeBundledDevDeps = false): void => {
    if (!existsSync(join(dir, "package.json"))) return;
    let real: string;
    try {
      real = realpathSync.native(dir);
    } catch {
      return;
    }
    const key = `${process.platform === "win32" ? real.toLowerCase() : real}|${includeBundledDevDeps ? "1" : "0"}`;
    if (visitedDirs.has(key)) return;
    visitedDirs.add(key);
    queue.push({ dir: real, includeBundledDevDeps });
  };

  // Seed from shipped runtime entrypoints (`apps/desktop` bundles its non-tooling devDeps via electron-vite).
  enqueue(join(repoRoot, "apps", "desktop"), true);
  enqueue(join(repoRoot, "apps", "host"), false);
  enqueue(join(repoRoot, "apps", "web"), false);
  const extRoot = join(repoRoot, "extensions");
  if (existsSync(extRoot)) {
    for (const child of readdirSync(extRoot)) {
      enqueue(join(extRoot, child), false);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const raw = readPkgJson(current.dir);
    if (raw === null) continue;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const version = typeof raw.version === "string" ? raw.version.trim() : "";
    const isWorkspacePkg = name.startsWith("@sokami/");

    if (name !== "" && version !== "" && !isWorkspacePkg) {
      const key = `${name}@${version}`;
      if (!out.has(key)) {
        const author = extractAuthor(raw.author);
        const description =
          typeof raw.description === "string" && raw.description.trim() !== ""
            ? raw.description.trim().slice(0, 300)
            : undefined;
        const homepage =
          typeof raw.homepage === "string" && /^https?:\/\//iu.test(raw.homepage.trim())
            ? raw.homepage.trim()
            : undefined;
        const repository = extractRepository(raw.repository);
        const licenseText = readLicenseText(current.dir);
        out.set(key, {
          name,
          version,
          license: extractLicense(raw as Record<string, unknown>, licenseText),
          ...(author !== undefined ? { author } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(homepage !== undefined ? { homepage } : {}),
          ...(repository !== undefined ? { repository } : {}),
          ...(licenseText !== undefined ? { licenseText } : {}),
        });
      }
    }

    const depNames = new Set<string>();
    for (const dep of Object.keys(raw.dependencies ?? {})) depNames.add(dep);
    for (const dep of Object.keys(raw.optionalDependencies ?? {})) depNames.add(dep);
    if (current.includeBundledDevDeps) {
      for (const dep of Object.keys(raw.devDependencies ?? {})) {
        if (!isExcludedBuildDep(dep)) depNames.add(dep);
      }
    }

    for (const depName of depNames) {
      if (isExcludedBuildDep(depName)) continue;
      if (/^@rolldown\/binding-(?!win32-x64)/u.test(depName)) continue;
      const resolved = resolveDependencyDir(current.dir, depName, repoRoot);
      if (resolved !== null) {
        enqueue(resolved, false);
      }
    }
  }
}

export function generateLicenseManifest(repoRoot: string): LicenseManifest {
  const desktopPkgPath = join(repoRoot, "apps", "desktop", "package.json");
  const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf8")) as { version?: string };
  const appVersion = typeof desktopPkg.version === "string" ? desktopPkg.version : "0.0.0";

  const map = new Map<string, LicenseEntry>();
  collectProductionClosure(repoRoot, map);

  const packages = Array.from(map.values()).sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    return byName !== 0 ? byName : a.version.localeCompare(b.version);
  });

  return {
    generatedAt: new Date().toISOString(),
    appVersion,
    count: packages.length,
    packages,
  };
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const rawArgs = process.argv.slice(2);
  const strict = rawArgs.includes("--strict");
  const posArgs = rawArgs.filter((a) => a !== "--strict");
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const outPath = posArgs[0]
    ? resolve(posArgs[0])
    : join(repoRoot, "apps", "desktop", "out", "renderer", "licenses.json");
  const manifest = generateLicenseManifest(repoRoot);
  if (strict) {
    const issues = validateLicenseManifest(manifest);
    if (issues.length > 0) {
      console.error(`Third-party license validation failed (${issues.length} issue(s)):\n${issues.join("\n")}`);
      process.exit(1);
    }
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(manifest)}\n`, "utf8");
  console.log(`Generated ${manifest.count} third-party license entries -> ${outPath}`);
}
