// Verifies plugin architectural boundaries across plugins/{host,desktop}/*:
// - No plugin may value-import another plugin's package root.
// - Desktop GUI plugins may only `import type` Host plugins' `./protocol`, and never value-import another desktop plugin.
// - Host plugins may only value-import another Host plugin's `./protocol` constants (never package root, never desktop plugins).
// - Plugin `package.json` `dependencies` may only list another plugin when non-test code value-imports its `./protocol`.
//
// Usage: node scripts/check-boundaries.ts

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface ParsedImport {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly line: number;
}

export interface BoundaryViolation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const PLUGIN_SPECIFIER = /^@sokami\/(host|desktop)-([^/]+)(?:\/(.*))?$/;

/** Replaces comments with spaces (preserving newlines) so static import parsing ignores commented-out code. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    // String literals: copy verbatim so `//` or `/*` inside strings stay intact.
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < len && source[i] !== "\n") {
        out += source[i] === "\r" ? "\r" : " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/** Returns true when a named `{ ... }` clause contains only `type`-prefixed specifiers (or is empty). */
function isNamedClauseTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return true;
  const parts = inner
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return parts.length > 0 && parts.every((part) => /^type\s+/.test(part));
}

/** Extracts static `import` / `export ... from`, dynamic `import(...)`, and `require(...)` specifiers. */
export function parsePluginImports(source: string): ParsedImport[] {
  const clean = stripComments(source);
  const results: ParsedImport[] = [];

  // Static `import ... from "..."` and `export ... from "..."`
  const fromPattern = /(?:^|[;\n])\s*(import|export)\s+(type\b)?([\s\S]*?)\bfrom\s*(["'])([^"']+)\4/g;
  for (const match of clean.matchAll(fromPattern)) {
    const keyword = match[1] ?? "import";
    const typeKeyword = match[2];
    const clause = (match[3] ?? "").trim();
    const specifier = match[5] ?? "";
    const typeOnly = typeKeyword !== undefined || isNamedClauseTypeOnly(clause);
    const offset = match[0].indexOf(keyword);
    results.push({ specifier, typeOnly, line: lineNumberAt(clean, match.index + offset) });
  }

  // Side-effect `import "..."`
  const sideEffectPattern = /(?:^|[;\n])\s*import\s*(["'])([^"']+)\1/g;
  for (const match of clean.matchAll(sideEffectPattern)) {
    const offset = match[0].indexOf("import");
    results.push({ specifier: match[2] ?? "", typeOnly: false, line: lineNumberAt(clean, match.index + offset) });
  }

  // Dynamic `import("...")` and `require("...")`
  const callPattern = /\b(?:import|require)\s*\(\s*(["'])([^"']+)\1\s*\)/g;
  for (const match of clean.matchAll(callPattern)) {
    results.push({ specifier: match[2] ?? "", typeOnly: false, line: lineNumberAt(clean, match.index) });
  }

  return results;
}

function walkSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      files.push(...walkSourceFiles(full));
    } else if (
      (entry.endsWith(".ts") || entry.endsWith(".tsx")) &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".test.tsx")
    ) {
      files.push(full);
    }
  }
  return files;
}

function checkPluginGroup(root: string, group: "host" | "desktop"): BoundaryViolation[] {
  const groupDir = join(root, "plugins", group);
  if (!existsSync(groupDir)) return [];
  const violations: BoundaryViolation[] = [];

  for (const pluginName of readdirSync(groupDir)) {
    const pluginDir = join(groupDir, pluginName);
    const pkgPath = join(pluginDir, "package.json");
    if (!statSync(pluginDir).isDirectory() || !existsSync(pkgPath)) continue;

    const selfPkg = `@sokami/${group}-${pluginName}`;
    const valueProtocolDeps = new Set<string>();

    for (const file of walkSourceFiles(join(pluginDir, "src"))) {
      const rel = relative(root, file).replaceAll("\\", "/");
      const content = readFileSync(file, "utf8");
      for (const imp of parsePluginImports(content)) {
        const parsed = PLUGIN_SPECIFIER.exec(imp.specifier);
        if (parsed === null) continue;
        const targetGroup = parsed[1] as "host" | "desktop";
        const targetName = parsed[2] ?? "";
        const subpath = parsed[3];
        const targetPkg = `@sokami/${targetGroup}-${targetName}`;
        if (targetPkg === selfPkg) continue;

        if (group === "desktop" && targetGroup === "host") {
          if (!imp.typeOnly || subpath !== "protocol") {
            violations.push({
              file: rel,
              line: imp.line,
              message: `desktop plugin may only \`import type\` from \`${targetPkg}/protocol\` (got \`${imp.specifier}\`)`,
            });
          }
          continue;
        }

        if (group === "desktop" && targetGroup === "desktop") {
          if (!imp.typeOnly) {
            violations.push({
              file: rel,
              line: imp.line,
              message: `desktop plugin must not value-import another desktop plugin \`${imp.specifier}\``,
            });
          }
          continue;
        }

        if (group === "host" && targetGroup === "desktop") {
          violations.push({
            file: rel,
            line: imp.line,
            message: `host plugin must not import desktop plugin \`${imp.specifier}\``,
          });
          continue;
        }

        // host -> host
        if (!imp.typeOnly) {
          if (subpath === "protocol") {
            valueProtocolDeps.add(targetPkg);
          } else {
            violations.push({
              file: rel,
              line: imp.line,
              message: `host plugin must not value-import another host plugin's package root \`${imp.specifier}\` (only \`./protocol\` constants or \`import type\` are allowed)`,
            });
          }
        }
      }
    }

    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string> };
    const relPkg = relative(root, pkgPath).replaceAll("\\", "/");
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      const parsed = PLUGIN_SPECIFIER.exec(dep);
      if (parsed === null || dep === selfPkg) continue;
      if (group === "desktop") {
        violations.push({
          file: relPkg,
          line: 1,
          message: `desktop plugin must list type-only plugin dependency \`${dep}\` in \`devDependencies\`, not \`dependencies\``,
        });
      } else if (parsed[1] === "desktop" || !valueProtocolDeps.has(dep)) {
        violations.push({
          file: relPkg,
          line: 1,
          message: `host plugin must list \`${dep}\` in \`devDependencies\` unless non-test source value-imports \`${dep}/protocol\``,
        });
      }
    }
  }

  return violations;
}

/** Runs all plugin import and manifest boundary checks under `root`. */
export function checkPluginBoundaries(root: string): BoundaryViolation[] {
  return [...checkPluginGroup(root, "host"), ...checkPluginGroup(root, "desktop")];
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  const root = resolve(import.meta.dirname, "..");
  const violations = checkPluginBoundaries(root);
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: ${v.message}`);
  }
  if (violations.length > 0) {
    process.exit(1);
  }
}
