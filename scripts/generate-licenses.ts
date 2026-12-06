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

const LICENSE_FILE_RE = /^(license|licence|copying)(\.(md|txt|markdown))?$/iu;
const NOTICE_FILE_RE = /^notice(\.(md|txt|markdown))?$/iu;
const MAX_LICENSE_TEXT_CHARS = 64_000;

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

function inferLicenseFromText(licenseText: string | undefined): string | undefined {
  if (licenseText === undefined) return undefined;
  const head = licenseText.slice(0, 600);
  if (
    /^\s*(?:The\s+)?MIT\s+License(?:\s*\(MIT\))?\s*$/imu.test(head) &&
    head.includes("Permission is hereby granted, free of charge")
  ) {
    return "MIT";
  }
  if (/^\s*ISC\s+License\s*$/imu.test(head) && head.includes("Permission to use, copy, modify")) {
    return "ISC";
  }
  if (/Apache\s+License[\s,]+Version\s+2\.0/iu.test(head)) {
    return "Apache-2.0";
  }
  return undefined;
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

function readLicenseText(pkgDir: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(pkgDir).sort((a, b) => a.localeCompare(b));
  } catch {
    return undefined;
  }
  const licenseFile = names.find((n) => LICENSE_FILE_RE.test(n));
  const noticeFile = names.find((n) => NOTICE_FILE_RE.test(n));
  const picked = [licenseFile, noticeFile].filter((n): n is string => n !== undefined);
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
  const realRoot = realpathSync(repoRoot);
  let cur = fromDir;
  while (true) {
    const candidate = join(cur, "node_modules", depName);
    if (existsSync(join(candidate, "package.json"))) {
      try {
        return realpathSync(candidate);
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
      return realpathSync(hoisted);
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
      real = realpathSync(dir);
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
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const outPath = process.argv[2]
    ? resolve(process.argv[2])
    : join(repoRoot, "apps", "desktop", "out", "renderer", "licenses.json");
  const manifest = generateLicenseManifest(repoRoot);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(manifest)}\n`, "utf8");
  console.log(`Generated ${manifest.count} third-party license entries -> ${outPath}`);
}
