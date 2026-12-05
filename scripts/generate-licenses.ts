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

function extractLicense(pkg: Record<string, unknown>): string {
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
  return "UNKNOWN";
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

function scanNodeModulesDir(nmDir: string, out: string[], visited: Set<string>, depth: number): void {
  if (depth > 4 || !existsSync(nmDir)) return;
  let real: string;
  try {
    real = realpathSync(nmDir);
  } catch {
    return;
  }
  const key = process.platform === "win32" ? real.toLowerCase() : real;
  if (visited.has(key)) return;
  visited.add(key);
  let children: string[];
  try {
    children = readdirSync(nmDir);
  } catch {
    return;
  }
  for (const child of children) {
    if (child.startsWith(".")) continue;
    const childPath = join(nmDir, child);
    if (child.startsWith("@")) {
      let scoped: string[];
      try {
        scoped = readdirSync(childPath);
      } catch {
        continue;
      }
      for (const sub of scoped) {
        if (sub.startsWith(".")) continue;
        const pkgPath = join(childPath, sub);
        out.push(pkgPath);
        scanNodeModulesDir(join(pkgPath, "node_modules"), out, visited, depth + 1);
      }
    } else {
      out.push(childPath);
      scanNodeModulesDir(join(childPath, "node_modules"), out, visited, depth + 1);
    }
  }
}

function collectFromNodeModules(rootDir: string, out: Map<string, LicenseEntry>): void {
  const candidatePkgDirs: string[] = [];
  const visited = new Set<string>();

  // Scan hoisted root `node_modules` (plus nested overrides).
  scanNodeModulesDir(join(rootDir, "node_modules"), candidatePkgDirs, visited, 0);

  // Also scan `.pnpm` virtual store if present (non-hoisted linker setups).
  const pnpmStoreDir = join(rootDir, "node_modules", ".pnpm");
  if (existsSync(pnpmStoreDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(pnpmStoreDir);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "lock.yaml") continue;
      scanNodeModulesDir(join(pnpmStoreDir, entry, "node_modules"), candidatePkgDirs, visited, 0);
    }
  }

  for (const pkgDir of candidatePkgDirs) {
    const pkgJsonPath = join(pkgDir, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const version = typeof raw.version === "string" ? raw.version.trim() : "";
    if (name === "" || version === "" || name.startsWith("@sokami/")) continue;
    const key = `${name}@${version}`;
    if (out.has(key)) continue;

    const author = extractAuthor(raw.author);
    const description =
      typeof raw.description === "string" && raw.description.trim() !== ""
        ? raw.description.trim().slice(0, 300)
        : undefined;
    const homepage =
      typeof raw.homepage === "string" && /^https?:\/\//iu.test(raw.homepage.trim()) ? raw.homepage.trim() : undefined;
    const repository = extractRepository(raw.repository);
    const licenseText = readLicenseText(pkgDir);

    out.set(key, {
      name,
      version,
      license: extractLicense(raw),
      ...(author !== undefined ? { author } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(homepage !== undefined ? { homepage } : {}),
      ...(repository !== undefined ? { repository } : {}),
      ...(licenseText !== undefined ? { licenseText } : {}),
    });
  }
}

export function generateLicenseManifest(repoRoot: string): LicenseManifest {
  const desktopPkgPath = join(repoRoot, "apps", "desktop", "package.json");
  const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf8")) as { version?: string };
  const appVersion = typeof desktopPkg.version === "string" ? desktopPkg.version : "0.0.0";

  const map = new Map<string, LicenseEntry>();
  collectFromNodeModules(repoRoot, map);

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
