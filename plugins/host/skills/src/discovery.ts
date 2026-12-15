// Multi-source filesystem discovery for `SKILL.md` with symlink containment, read-only external discovery, and safe explicit import.

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { isWithinPath, pathKey, renameWithRetrySync } from "@sokami/text-io";
import { parseSkillDocument } from "./parser.ts";
import type {
  ExternalSkillCandidate,
  ExternalSkillImportStatus,
  ExternalSkillOrigin,
  ExternalSkillRootInfo,
  SkillDetail,
  SkillDiagnostic,
  SkillRootInfo,
  SkillSourceKind,
  SkillSummary,
} from "./protocol.ts";
import { extractZipToDirectory } from "./zip.ts";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".references", ".next", ".turbo"]);
const ALLOWED_LOCAL_HIDDEN_DIRS = new Set([".sokami", ".agents", ".claude", ".codex", ".cursor", ".gemini"]);
const MAX_SCAN_DEPTH = 6;
const MAX_COMPANION_FILES = 100;
const MAX_IMPORT_FILES = 200;
const MAX_LOCAL_IMPORT_SKILLS = 64;
const MAX_IMPORT_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const SAFE_SKILL_DIR_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export interface SkillRootSpec {
  readonly dir: string;
  readonly source: SkillSourceKind;
  readonly label: string;
  /** When true, also descend into standard skill hidden directories (`.agents`, `.claude`, `.codex`, `.sokami`, ...). */
  readonly includeAllowedHiddenDirs?: boolean;
}

export interface ExternalSkillRootSpec {
  readonly id: string;
  readonly dir: string;
  readonly label: string;
}

export interface DiscoveryOutput {
  readonly skills: SkillSummary[];
  readonly activeByName: Map<string, SkillSummary>;
  readonly diagnostics: SkillDiagnostic[];
  readonly roots: SkillRootInfo[];
}

export interface ExternalDiscoveryOutput {
  readonly candidates: ExternalSkillCandidate[];
  readonly roots: ExternalSkillRootInfo[];
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

export function isWithinCanonicalDir(targetReal: string, rootReal: string): boolean {
  return isWithinPath(targetReal, rootReal);
}

function toPosixRel(root: string, target: string): string {
  return relative(root, target).split(sep).join("/");
}

export function isSafeSkillDirName(name: string): boolean {
  return (
    SAFE_SKILL_DIR_NAME_RE.test(name) &&
    !name.includes("..") &&
    !WINDOWS_RESERVED_NAME_RE.test(name) &&
    !name.endsWith(".")
  );
}

function shouldIncludeInternalSkills(env: NodeJS.ProcessEnv = process.env): boolean {
  const val = env.INSTALL_INTERNAL_SKILLS?.trim().toLowerCase();
  return val === "1" || val === "true";
}

function isValidPluginManifestRelPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("./") && !value.includes("\0");
}

function readContainedJson(baseReal: string, relPath: string): Record<string, unknown> | null {
  try {
    const full = join(baseReal, relPath);
    if (!existsSync(full)) return null;
    const realTarget = realpathSync.native(full);
    if (!isWithinCanonicalDir(realTarget, baseReal)) return null;
    const parsed: unknown = JSON.parse(readFileSync(realTarget, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Collects local skill search directories declared in `.claude-plugin/marketplace.json` or `.claude-plugin/plugin.json`. */
function collectClaudePluginSkillDirs(projectDir: string): string[] {
  const baseReal = canonicalPath(projectDir);
  const dirs: string[] = [];
  const addContained = (candidate: string): void => {
    try {
      const resolved = resolve(candidate);
      const targetReal = existsSync(resolved) ? realpathSync.native(resolved) : resolved;
      if (isWithinCanonicalDir(targetReal, baseReal)) {
        dirs.push(resolved);
      }
    } catch {
      // Skip invalid or escaping candidate paths.
    }
  };

  const visitPlugin = (pluginBase: string, plugin: Record<string, unknown>): void => {
    const skillsList = Array.isArray(plugin.skills) ? plugin.skills : [];
    for (const rawSkillPath of skillsList) {
      if (!isValidPluginManifestRelPath(rawSkillPath)) continue;
      const candidate = resolve(pluginBase, rawSkillPath);
      // Pass `candidate` directly (never `dirname(candidate)`, which would widen a root-level skill into scanning the entire repo!).
      addContained(candidate);
    }
    addContained(join(pluginBase, "skills"));
  };

  const marketplace = readContainedJson(baseReal, ".claude-plugin/marketplace.json");
  if (marketplace !== null) {
    const metadata =
      typeof marketplace.metadata === "object" && marketplace.metadata !== null && !Array.isArray(marketplace.metadata)
        ? (marketplace.metadata as Record<string, unknown>)
        : undefined;
    const pluginRoot = metadata?.pluginRoot;
    if (pluginRoot === undefined || isValidPluginManifestRelPath(pluginRoot)) {
      const plugins = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
      for (const rawEntry of plugins) {
        if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) continue;
        const entry = rawEntry as Record<string, unknown>;
        if (entry.source !== undefined && !isValidPluginManifestRelPath(entry.source)) continue;
        const pluginBase = resolve(
          baseReal,
          typeof pluginRoot === "string" ? pluginRoot : "",
          typeof entry.source === "string" ? entry.source : "",
        );
        if (isWithinCanonicalDir(canonicalPath(pluginBase), baseReal)) {
          visitPlugin(pluginBase, entry);
        }
      }
    }
  }

  const singlePlugin = readContainedJson(baseReal, ".claude-plugin/plugin.json");
  if (singlePlugin !== null) {
    visitPlugin(baseReal, singlePlugin);
  }
  return dirs;
}

/** Collects active discovery roots from lowest to highest precedence (NEVER auto-imports external global tool dirs). */
export function buildSkillRoots(options: {
  dataDir?: string | undefined;
  cwd?: string | undefined;
  extraDirs?: readonly string[];
  registeredRoots?: readonly SkillRootSpec[];
}): SkillRootSpec[] {
  const roots: SkillRootSpec[] = [];
  const seen = new Set<string>();

  const push = (spec: SkillRootSpec): void => {
    const trimmed = spec.dir.trim();
    if (trimmed === "") return;
    const abs = resolve(trimmed);
    const key = pathKey(abs);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ dir: abs, source: spec.source, label: spec.label });
  };

  // 1. Bundled & plugin roots (lowest precedence).
  for (const reg of options.registeredRoots ?? []) {
    if (reg.source === "bundled") push(reg);
  }
  for (const reg of options.registeredRoots ?? []) {
    if (reg.source === "plugin") push(reg);
  }

  // 2. Sokami's own global managed skills directory ONLY (`<dataDir>/skills`).
  if (options.dataDir !== undefined && options.dataDir !== "") {
    push({ dir: join(options.dataDir, "skills"), source: "user", label: "Sokami" });
  }

  // 3. User-configured extra directories.
  for (const extra of options.extraDirs ?? []) {
    push({ dir: extra, source: "extra", label: extra });
  }

  // 4. Project roots (highest precedence; gated by Trust-by-Digest until explicitly approved).
  // Walk upward from `cwd` to the nearest `.git` boundary (F-P2-16) so monorepo subdirectories inherit root skills,
  // emitting ancestor roots before `cwd` so closer directories keep higher override precedence.
  if (options.cwd !== undefined && options.cwd.trim() !== "") {
    const cwd = resolve(options.cwd);
    const chain: string[] = [cwd];
    let cursor = cwd;
    for (let depth = 0; depth < 12; depth += 1) {
      if (existsSync(join(cursor, ".git"))) break;
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
      if (existsSync(join(cursor, ".git"))) {
        chain.push(cursor);
        break;
      }
      chain.push(cursor);
    }
    // Only include ancestor directories when a `.git` root was actually found above `cwd`.
    const effectiveDirs =
      chain.length > 1 && existsSync(join(chain[chain.length - 1] ?? "", ".git")) ? chain.reverse() : [cwd];
    for (const dir of effectiveDirs) {
      const prefixLabel = dir === cwd ? "" : `${toPosixRel(cwd, dir)}/`;
      for (const pluginSkillDir of collectClaudePluginSkillDirs(dir)) {
        const relLabel = toPosixRel(dir, pluginSkillDir) || ".claude-plugin";
        push({ dir: pluginSkillDir, source: "project", label: `${prefixLabel}${relLabel}` });
      }
      push({ dir: join(dir, ".codex", "skills"), source: "project", label: `${prefixLabel}.codex/skills` });
      push({ dir: join(dir, ".claude", "skills"), source: "project", label: `${prefixLabel}.claude/skills` });
      push({ dir: join(dir, ".agents", "skills"), source: "project", label: `${prefixLabel}.agents/skills` });
      push({ dir: join(dir, ".sokami", "skills"), source: "project", label: `${prefixLabel}.sokami/skills` });
    }
  }

  return roots;
}

/** Collects read-only external tool skill directories shown to the user for explicit opt-in import. */
export function buildExternalSkillRoots(options?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): ExternalSkillRootSpec[] {
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim();
  const codexHome = env.CODEX_HOME?.trim();
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();

  const claudeDir = claudeHome ? join(claudeHome, "skills") : join(home, ".claude", "skills");
  const claudeLabel = claudeHome ? "$CLAUDE_CONFIG_DIR/skills" : "~/.claude/skills";
  const codexDir = codexHome ? join(codexHome, "skills") : join(home, ".codex", "skills");
  const codexLabel = codexHome ? "$CODEX_HOME/skills" : "~/.codex/skills";
  const opencodeDir = xdgConfigHome
    ? join(xdgConfigHome, "opencode", "skills")
    : join(home, ".config", "opencode", "skills");
  const opencodeLabel = xdgConfigHome ? "$XDG_CONFIG_HOME/opencode/skills" : "~/.config/opencode/skills";

  const candidates: ExternalSkillRootSpec[] = [
    { id: "agents", dir: join(home, ".agents", "skills"), label: "~/.agents/skills" },
    { id: "claude", dir: claudeDir, label: claudeLabel },
    { id: "codex", dir: codexDir, label: codexLabel },
    { id: "cursor", dir: join(home, ".cursor", "skills"), label: "~/.cursor/skills" },
    { id: "antigravity-config", dir: join(home, ".gemini", "config", "skills"), label: "~/.gemini/config/skills" },
    { id: "antigravity", dir: join(home, ".gemini", "antigravity", "skills"), label: "~/.gemini/antigravity/skills" },
    { id: "gemini", dir: join(home, ".gemini", "skills"), label: "~/.gemini/skills" },
    { id: "opencode", dir: opencodeDir, label: opencodeLabel },
  ];
  const roots: ExternalSkillRootSpec[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const abs = resolve(item.dir);
    const key = pathKey(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({ ...item, dir: abs });
  }
  return roots;
}

/** Reads simple `.gitignore` / `.ignore` folder names (best-effort prefix/exact skip) inside `dir`. */
function loadLocalIgnoredNames(dir: string): Set<string> {
  const ignored = new Set<string>();
  for (const filename of [".gitignore", ".ignore"]) {
    const p = join(dir, filename);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
        const clean = line.replace(/^\/+|\/+$/g, "");
        if (clean !== "" && !clean.includes("/") && !clean.includes("*")) {
          ignored.add(clean);
        }
      }
    } catch {
      // Ignore unreadable ignore files.
    }
  }
  return ignored;
}

function scanRoot(
  root: SkillRootSpec,
  disabledKeys: ReadonlySet<string>,
  diagnostics: SkillDiagnostic[],
  allowedRealRoots?: readonly string[],
  projectScopeId?: string,
): SkillSummary[] {
  if (!existsSync(root.dir)) return [];
  let rootReal: string;
  try {
    const st = statSync(root.dir);
    if (!st.isDirectory()) return [];
    rootReal = realpathSync.native(root.dir);
  } catch {
    return [];
  }

  const permittedRoots = allowedRealRoots !== undefined && allowedRealRoots.length > 0 ? allowedRealRoots : [rootReal];
  const isPermittedDir = (realTarget: string): boolean =>
    permittedRoots.some((allowed) => isWithinCanonicalDir(realTarget, allowed));

  const found: SkillSummary[] = [];
  const visitedDirs = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    const realDir = canonicalPath(dir);
    if (!isPermittedDir(realDir)) return;
    const dirKey = pathKey(realDir);
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    let entries: Dirent[];
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    const skillEntry = entries.find((entry) => entry.name === "SKILL.md");
    if (skillEntry !== undefined) {
      const filePath = join(realDir, "SKILL.md");
      const realFile = canonicalPath(filePath);
      if (!isWithinCanonicalDir(realFile, realDir) || !isPermittedDir(realFile)) {
        diagnostics.push({
          filePath,
          rootDir: root.dir,
          source: root.source,
          message: "SKILL.md symbolic link escapes skill directory",
        });
        return;
      }
      try {
        const st = statSync(realFile);
        if (!st.isFile() || st.size > MAX_SKILL_FILE_BYTES) {
          diagnostics.push({
            filePath: realFile,
            rootDir: root.dir,
            source: root.source,
            message: st.isFile() ? `SKILL.md exceeds ${MAX_SKILL_FILE_BYTES} bytes` : "SKILL.md is not a file",
          });
          return;
        }
        const raw = readFileSync(realFile, "utf8");
        const parsed = parseSkillDocument(raw, basename(realDir));
        if (!parsed.ok) {
          diagnostics.push({
            filePath: realFile,
            rootDir: root.dir,
            source: root.source,
            message: parsed.message,
          });
          return;
        }
        if (parsed.value.internal && !shouldIncludeInternalSkills()) {
          return;
        }
        const relFromRoot = toPosixRel(rootReal, realFile);
        const relNormalized = process.platform === "win32" ? relFromRoot.toLowerCase() : relFromRoot;
        const key =
          root.source === "project"
            ? projectScopeId !== undefined
              ? `project:${projectScopeId}:${root.label}/${relNormalized}`
              : `project:${root.label}/${relNormalized}`
            : `${root.source}:${pathKey(realFile)}`;
        found.push({
          key,
          name: parsed.value.name,
          description: parsed.value.description,
          ...(parsed.value.shortDescription === undefined ? {} : { shortDescription: parsed.value.shortDescription }),
          source: root.source,
          sourceLabel: root.label,
          rootDir: root.dir,
          baseDir: realDir,
          filePath: realFile,
          enabled: !disabledKeys.has(key),
          disableModelInvocation: parsed.value.disableModelInvocation,
          userInvocable: parsed.value.userInvocable,
          ...(parsed.value.allowedTools === undefined ? {} : { allowedTools: parsed.value.allowedTools }),
        });
      } catch (error) {
        diagnostics.push({
          filePath: realFile,
          rootDir: root.dir,
          source: root.source,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      // Once a directory is a skill root, do not recurse further into its scripts/references for nested skills.
      return;
    }

    const ignored = loadLocalIgnoredNames(realDir);
    const subdirs = entries
      .filter(
        (entry) =>
          !SKIP_DIRS.has(entry.name) &&
          !ignored.has(entry.name) &&
          (!entry.name.startsWith(".") ||
            (root.includeAllowedHiddenDirs === true && ALLOWED_LOCAL_HIDDEN_DIRS.has(entry.name))),
      )
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of subdirs) {
      const next = join(realDir, entry.name);
      try {
        const st = statSync(next);
        if (st.isDirectory()) walk(next, depth + 1);
      } catch {
        // Ignore broken symlinks or unreadable entries.
      }
    }
  };

  walk(rootReal, 0);
  return found;
}

/** Computes a deterministic SHA-256 content hash for a skill's `SKILL.md` and companion file list. */
export function computeSkillContentHash(
  baseDir: string,
  filePath: string,
): {
  hash: string;
  companionFiles: string[];
} {
  const hash = createHash("sha256");
  try {
    hash.update("SKILL.md\0");
    hash.update(readFileSync(filePath));
  } catch {
    hash.update("unreadable\0");
  }
  const MAX_STREAM_HASH_BYTES = 16 * 1024 * 1024;
  const CHUNK_SIZE = 64 * 1024;
  const companionFiles = listSkillCompanionFiles(baseDir);
  for (const rel of companionFiles) {
    hash.update(`\0file:${rel}\0`);
    try {
      const full = join(baseDir, rel);
      const st = statSync(full);
      if (st.isFile() && st.size <= MAX_SKILL_FILE_BYTES) {
        hash.update(readFileSync(full));
      } else if (st.isFile() && st.size <= MAX_STREAM_HASH_BYTES) {
        hash.update(`size:${st.size}:`);
        const fd = openSync(full, "r");
        try {
          const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
          for (;;) {
            const bytesRead = readSync(fd, chunk, 0, CHUNK_SIZE, null);
            if (bytesRead <= 0) break;
            hash.update(chunk.subarray(0, bytesRead));
          }
        } finally {
          closeSync(fd);
        }
      } else if (st.isFile()) {
        hash.update(`size:${st.size}:sampled:`);
        const fd = openSync(full, "r");
        try {
          const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
          const headRead = readSync(fd, chunk, 0, CHUNK_SIZE, 0);
          if (headRead > 0) hash.update(chunk.subarray(0, headRead));
          const tailOffset = Math.max(0, st.size - CHUNK_SIZE);
          const tailRead = readSync(fd, chunk, 0, CHUNK_SIZE, tailOffset);
          if (tailRead > 0) hash.update(chunk.subarray(0, tailRead));
        } finally {
          closeSync(fd);
        }
      } else {
        hash.update(`size:${st.size}`);
      }
    } catch {
      hash.update("unreadable");
    }
  }
  return { hash: hash.digest("hex"), companionFiles };
}

function skillDigestKey(skill: SkillSummary): string {
  if (skill.source !== "project") return skill.key;
  const rel = toPosixRel(canonicalPath(skill.rootDir), canonicalPath(skill.filePath));
  return `project:${skill.sourceLabel}/${process.platform === "win32" ? rel.toLowerCase() : rel}`;
}

/** Computes a deterministic SHA-256 digest over all project-discovered skills' `SKILL.md` AND companion files (for Trust-by-Digest). */
export function computeProjectSkillsDigest(projectSkills: readonly SkillSummary[]): string {
  const entries = [...projectSkills]
    .map((skill) => ({ skill, digestKey: skillDigestKey(skill) }))
    .sort((a, b) => a.digestKey.localeCompare(b.digestKey))
    .map(({ skill, digestKey }) => {
      const { hash: contentHash } = computeSkillContentHash(skill.baseDir, skill.filePath);
      return {
        key: digestKey,
        name: skill.name,
        sourceLabel: skill.sourceLabel,
        contentHash,
      };
    });
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/** Scans all ordered active roots, resolving precedence (later trusted root wins) and marking shadowed/untrusted entries. */
export function discoverSkills(
  roots: readonly SkillRootSpec[],
  disabledKeys: ReadonlySet<string>,
  options?: { trustProjectSkills?: boolean; managedSkillsDir?: string; projectScopeId?: string },
): DiscoveryOutput {
  const diagnostics: SkillDiagnostic[] = [];
  const rootInfos: SkillRootInfo[] = [];
  const all: SkillSummary[] = [];
  const trustProject = options?.trustProjectSkills ?? true;
  const managedRootReal =
    options?.managedSkillsDir !== undefined && options.managedSkillsDir.trim() !== ""
      ? canonicalPath(options.managedSkillsDir)
      : undefined;

  for (const root of roots) {
    let exists = false;
    try {
      exists = existsSync(root.dir) && statSync(root.dir).isDirectory();
    } catch {
      exists = false;
    }
    rootInfos.push({ dir: root.dir, source: root.source, label: root.label, exists });
    if (!exists) continue;
    const scanned = scanRoot(root, disabledKeys, diagnostics, undefined, options?.projectScopeId);
    for (const item of scanned) {
      const isManaged =
        item.source === "user" &&
        managedRootReal !== undefined &&
        pathKey(dirname(item.baseDir)) === pathKey(managedRootReal) &&
        pathKey(basename(item.baseDir)) === pathKey(item.name) &&
        isSafeSkillDirName(item.name);
      all.push({
        ...item,
        trusted: item.source === "project" ? trustProject : true,
        ...(isManaged ? { managed: true } : {}),
      });
    }
  }

  // Later trusted entries have higher precedence; untrusted project skills NEVER shadow trusted user/global skills!
  const winnerByName = new Map<string, SkillSummary>();
  for (let i = all.length - 1; i >= 0; i--) {
    const skill = all[i];
    if (skill === undefined) continue;
    if (skill.trusted === false) continue;
    const winner = winnerByName.get(skill.name);
    if (winner === undefined) {
      winnerByName.set(skill.name, skill);
    } else {
      all[i] = { ...skill, shadowedBy: winner.sourceLabel };
    }
  }

  // Sort deterministically for UI & catalog stability.
  all.sort((a, b) => a.name.localeCompare(b.name) || a.sourceLabel.localeCompare(b.sourceLabel));
  return { skills: all, activeByName: winnerByName, diagnostics, roots: rootInfos };
}

/**
 * Scans external tool skill directories read-only and returns deduplicated import candidates.
 * Identical copies across `.agents` / `.claude` / `.codex` / etc. collapse into one card listing all origins.
 */
export function discoverExternalSkills(
  externalRoots: readonly ExternalSkillRootSpec[],
  installedManagedSkills: readonly SkillSummary[],
): ExternalDiscoveryOutput {
  const existingRealRoots: string[] = [];
  for (const root of externalRoots) {
    try {
      if (existsSync(root.dir) && statSync(root.dir).isDirectory()) {
        existingRealRoots.push(realpathSync.native(root.dir));
      }
    } catch {
      // Ignore unreadable external roots.
    }
  }

  // Map installed Sokami-managed skills by name -> contentHash for accurate import status comparison.
  const installedHashByName = new Map<string, string>();
  for (const skill of installedManagedSkills) {
    if (skill.managed === true || skill.source === "user") {
      installedHashByName.set(skill.name, computeSkillContentHash(skill.baseDir, skill.filePath).hash);
    }
  }

  const rootInfos: ExternalSkillRootInfo[] = [];
  const candidateMap = new Map<
    string,
    {
      name: string;
      description: string;
      shortDescription?: string;
      sourceBaseDir: string;
      filePath: string;
      origins: ExternalSkillOrigin[];
      companionFileCount: number;
      contentHash: string;
      importStatus: ExternalSkillImportStatus;
    }
  >();

  for (const root of externalRoots) {
    let exists = false;
    try {
      exists = existsSync(root.dir) && statSync(root.dir).isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) {
      rootInfos.push({ id: root.id, label: root.label, dir: root.dir, exists: false, skillCount: 0 });
      continue;
    }

    const ignoredDiagnostics: SkillDiagnostic[] = [];
    const scanned = scanRoot(
      { dir: root.dir, source: "user", label: root.label },
      new Set(),
      ignoredDiagnostics,
      existingRealRoots,
    );
    rootInfos.push({ id: root.id, label: root.label, dir: root.dir, exists: true, skillCount: scanned.length });

    for (const item of scanned) {
      const { hash, companionFiles } = computeSkillContentHash(item.baseDir, item.filePath);
      const dedupeKey = `${item.name}\0${hash}`;
      const origin: ExternalSkillOrigin = {
        rootId: root.id,
        sourceLabel: root.label,
        baseDir: item.baseDir,
        filePath: item.filePath,
      };

      const existing = candidateMap.get(dedupeKey);
      if (existing !== undefined) {
        if (!existing.origins.some((o) => o.rootId === origin.rootId)) {
          existing.origins.push(origin);
        }
        continue;
      }

      const installedHash = installedHashByName.get(item.name);
      const importStatus: ExternalSkillImportStatus =
        installedHash === undefined ? "not_imported" : installedHash === hash ? "imported" : "update_available";

      candidateMap.set(dedupeKey, {
        name: item.name,
        description: item.description,
        ...(item.shortDescription === undefined ? {} : { shortDescription: item.shortDescription }),
        sourceBaseDir: item.baseDir,
        filePath: item.filePath,
        origins: [origin],
        companionFileCount: companionFiles.length,
        contentHash: hash,
        importStatus,
      });
    }
  }

  const candidates: ExternalSkillCandidate[] = [...candidateMap.values()]
    .map((entry) => ({
      id: `${entry.name}:${entry.contentHash.slice(0, 12)}`,
      name: entry.name,
      description: entry.description,
      ...(entry.shortDescription === undefined ? {} : { shortDescription: entry.shortDescription }),
      sourceBaseDir: entry.sourceBaseDir,
      filePath: entry.filePath,
      origins: entry.origins,
      companionFileCount: entry.companionFileCount,
      contentHash: entry.contentHash,
      importStatus: entry.importStatus,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  return { candidates, roots: rootInfos };
}

function findSkillFileEntryName(dir: string): string | null {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    const exact = entries.find((entry) => entry.name === "SKILL.md");
    if (exact !== undefined) return exact.name;
    const caseInsensitive = entries.find((entry) => entry.name.toLowerCase() === "skill.md");
    return caseInsensitive?.name ?? null;
  } catch {
    return null;
  }
}

function swapStagingIntoManagedDir(
  stagingDir: string,
  destDir: string,
  targetRootReal: string,
): { ok: true } | { ok: false; code: "read_failed"; message: string } {
  const backupDir = join(targetRootReal, `.backup-${randomUUID().slice(0, 8)}`);
  let movedToBackup = false;
  try {
    if (existsSync(destDir)) {
      renameWithRetrySync(destDir, backupDir);
      movedToBackup = true;
    }
    renameWithRetrySync(stagingDir, destDir);
    if (movedToBackup) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of superseded backup after atomic swap succeeds.
      }
    }
    return { ok: true };
  } catch (error) {
    if (movedToBackup && !existsSync(destDir) && existsSync(backupDir)) {
      try {
        renameWithRetrySync(backupDir, destDir);
      } catch {
        // Ignore rollback failure if destination remains locked.
      }
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Ignore staging cleanup error.
    }
    return {
      ok: false,
      code: "read_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

type SkillInstallError = { ok: false; code: "invalid_source" | "read_failed"; message: string };

function readValidatedSkillName(
  realSkillFile: string,
  fallbackName: string,
  sizeErrorMessage: string,
  formatParseError?: (msg: string) => string,
): { ok: true; name: string } | SkillInstallError {
  let parsedName: string;
  try {
    const st = statSync(realSkillFile);
    if (!st.isFile() || st.size > MAX_SKILL_FILE_BYTES) {
      return { ok: false, code: "invalid_source", message: sizeErrorMessage };
    }
    const parsed = parseSkillDocument(readFileSync(realSkillFile, "utf8"), fallbackName);
    if (!parsed.ok) {
      return {
        ok: false,
        code: "invalid_source",
        message: formatParseError === undefined ? parsed.message : formatParseError(parsed.message),
      };
    }
    parsedName = parsed.value.name;
  } catch (error) {
    return { ok: false, code: "read_failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (!isSafeSkillDirName(parsedName)) {
    return { ok: false, code: "invalid_source", message: `Unsafe skill directory name: "${parsedName}"` };
  }
  return { ok: true, name: parsedName };
}

function stageManagedSkill(
  targetSkillsDir: string,
  parsedName: string,
  overwrite: boolean | undefined,
  populate: (stagingDir: string) => void,
): { ok: true; status: "imported" | "skipped"; name: string } | SkillInstallError {
  mkdirSync(targetSkillsDir, { recursive: true });
  const targetRootReal = canonicalPath(targetSkillsDir);
  const destDir = join(targetRootReal, parsedName);
  if (!isWithinCanonicalDir(destDir, targetRootReal) || pathKey(destDir) === pathKey(targetRootReal)) {
    return { ok: false, code: "invalid_source", message: "Resolved destination escapes Sokami skills directory" };
  }
  if (existsSync(destDir) && overwrite !== true) {
    return { ok: true, status: "skipped", name: parsedName };
  }
  const stagingDir = join(targetRootReal, `.import-${randomUUID().slice(0, 8)}`);
  try {
    populate(stagingDir);
  } catch (error) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Ignore staging cleanup error.
    }
    return { ok: false, code: "read_failed", message: error instanceof Error ? error.message : String(error) };
  }
  const swapped = swapStagingIntoManagedDir(stagingDir, destDir, targetRootReal);
  return swapped.ok ? { ok: true, status: "imported", name: parsedName } : swapped;
}

/**
 * Shared atomic installer for a validated skill directory (containing `SKILL.md` + optional companion files).
 * Enforces symlink containment, frontmatter parsing, safe directory naming, file/byte budgets, and atomic swap.
 */
function installSkillDirectoryToManaged(options: {
  sourceDir: string;
  targetSkillsDir: string;
  overwrite?: boolean;
  fallbackName?: string;
  allowCaseInsensitiveSkillMd?: boolean;
}): { ok: true; status: "imported" | "skipped"; name: string } | SkillInstallError {
  const realSource = canonicalPath(options.sourceDir);
  const skillFileName = options.allowCaseInsensitiveSkillMd
    ? findSkillFileEntryName(realSource)
    : existsSync(join(realSource, "SKILL.md"))
      ? "SKILL.md"
      : null;
  if (skillFileName === null) {
    return { ok: false, code: "invalid_source", message: "Directory does not contain SKILL.md" };
  }
  const realSkillFile = canonicalPath(join(realSource, skillFileName));
  if (!isWithinCanonicalDir(realSkillFile, realSource)) {
    return { ok: false, code: "invalid_source", message: "SKILL.md symbolic link escapes skill directory" };
  }
  const validated = readValidatedSkillName(
    realSkillFile,
    options.fallbackName ?? basename(realSource),
    "SKILL.md is invalid or exceeds size limit",
  );
  if (!validated.ok) return validated;
  return stageManagedSkill(options.targetSkillsDir, validated.name, options.overwrite, (stagingDir) => {
    const filesToCopy = collectContainedSkillFiles(realSource, {
      maxDepth: MAX_SCAN_DEPTH,
      maxFiles: MAX_IMPORT_FILES,
      maxTotalBytes: MAX_IMPORT_TOTAL_BYTES,
      throwOnLimit: true,
    });
    mkdirSync(stagingDir, { recursive: true });
    for (const file of filesToCopy) {
      const destRel = file.rel.toLowerCase() === "skill.md" && !file.rel.includes("/") ? "SKILL.md" : file.rel;
      const targetFile = join(stagingDir, destRel);
      mkdirSync(dirname(targetFile), { recursive: true });
      copyFileSync(file.realFile, targetFile);
    }
  });
}

/**
 * Safely copies one validated external skill directory into Sokami's managed `<dataDir>/skills/<name>` directory.
 * Strictly enforces external-root containment, symlink containment, file count/byte budgets, and atomic replacement.
 */
export function importExternalSkillDir(options: {
  sourceBaseDir: string;
  targetSkillsDir: string;
  externalRoots: readonly ExternalSkillRootSpec[];
  overwrite?: boolean;
}):
  | { ok: true; status: "imported" | "skipped"; name: string }
  | { ok: false; code: "invalid_source" | "read_failed"; message: string } {
  const realSource = canonicalPath(options.sourceBaseDir);
  if (!existsSync(realSource)) {
    return { ok: false, code: "invalid_source", message: "External skill directory does not exist" };
  }
  let sourceStat: ReturnType<typeof statSync>;
  try {
    sourceStat = statSync(realSource);
  } catch {
    return { ok: false, code: "invalid_source", message: "External skill directory is unreadable" };
  }
  if (!sourceStat.isDirectory()) {
    return { ok: false, code: "invalid_source", message: "External skill path is not a directory" };
  }

  // Validate that `realSource` sits strictly inside one of the known external discovery roots.
  const permittedExternalRoots: string[] = [];
  for (const root of options.externalRoots) {
    try {
      if (existsSync(root.dir) && statSync(root.dir).isDirectory()) {
        permittedExternalRoots.push(realpathSync.native(root.dir));
      }
    } catch {
      // Ignore missing root.
    }
  }
  const insideExternalRoot = permittedExternalRoots.some(
    (rootReal) => isWithinCanonicalDir(realSource, rootReal) && pathKey(realSource) !== pathKey(rootReal),
  );
  if (!insideExternalRoot) {
    return {
      ok: false,
      code: "invalid_source",
      message: "Import source must be a discovered skill inside a known external skills directory",
    };
  }

  return installSkillDirectoryToManaged({
    sourceDir: realSource,
    targetSkillsDir: options.targetSkillsDir,
    ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
  });
}

function installSingleSkillFileToManaged(options: {
  sourceFile: string;
  targetSkillsDir: string;
  overwrite?: boolean;
}): { ok: true; status: "imported" | "skipped"; name: string } | SkillInstallError {
  const realSource = canonicalPath(options.sourceFile);
  const base = basename(realSource);
  const fallbackName =
    base.toLowerCase() === "skill.md" ? basename(dirname(realSource)) : basename(base, extname(base));
  const validated = readValidatedSkillName(
    realSource,
    fallbackName,
    "Skill file is invalid or exceeds 256 KiB size limit",
  );
  if (!validated.ok) return validated;
  return stageManagedSkill(options.targetSkillsDir, validated.name, options.overwrite, (stagingDir) => {
    mkdirSync(stagingDir, { recursive: true });
    copyFileSync(realSource, join(stagingDir, "SKILL.md"));
  });
}

interface DiscoveredLocalSkillCandidate {
  readonly dir: string;
  readonly name: string;
  readonly fallbackName: string;
}

/**
 * Discovers one or more skill directories inside a user-picked local directory or extracted archive.
 * Pre-validates frontmatter, symlink containment, and duplicate names before writing anything to `<dataDir>/skills`.
 */
function discoverLocalSkillCandidates(
  rootDir: string,
  options?: { rootFallbackName?: string },
):
  | { ok: true; candidates: DiscoveredLocalSkillCandidate[] }
  | { ok: false; code: "invalid_source" | "read_failed"; message: string } {
  const rootReal = canonicalPath(rootDir);
  const visitedDirs = new Set<string>();
  const skillDirs: Array<{ dir: string; skillFileName: string; fallbackName: string }> = [];
  let limitExceeded = false;

  const walk = (dir: string, depth: number): void => {
    if (limitExceeded || depth > MAX_SCAN_DEPTH) return;
    const realDir = canonicalPath(dir);
    if (!isWithinCanonicalDir(realDir, rootReal)) return;
    const dirKey = pathKey(realDir);
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    const skillFileName = findSkillFileEntryName(realDir);
    if (skillFileName !== null) {
      if (skillDirs.length >= MAX_LOCAL_IMPORT_SKILLS) {
        limitExceeded = true;
        return;
      }
      const fallbackName = depth === 0 && options?.rootFallbackName ? options.rootFallbackName : basename(realDir);
      skillDirs.push({ dir: realDir, skillFileName, fallbackName });
      // Once a directory is a skill root, do not recurse into its companion folders.
      return;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (limitExceeded) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".") && !ALLOWED_LOCAL_HIDDEN_DIRS.has(entry.name)) continue;
      const next = join(realDir, entry.name);
      try {
        const st = statSync(next);
        if (st.isDirectory()) walk(next, depth + 1);
      } catch {
        // Ignore broken symlinks or unreadable entries.
      }
    }
  };

  walk(rootReal, 0);
  if (limitExceeded) {
    return {
      ok: false,
      code: "invalid_source",
      message: `Selected source contains more than ${MAX_LOCAL_IMPORT_SKILLS} skills`,
    };
  }
  if (skillDirs.length === 0) {
    return {
      ok: false,
      code: "invalid_source",
      message: "No SKILL.md found in the selected directory or archive",
    };
  }

  const candidates: DiscoveredLocalSkillCandidate[] = [];
  const seenNames = new Set<string>();
  for (const item of skillDirs) {
    const skillFile = join(item.dir, item.skillFileName);
    const realSkillFile = canonicalPath(skillFile);
    if (!isWithinCanonicalDir(realSkillFile, item.dir) || !isWithinCanonicalDir(realSkillFile, rootReal)) {
      return { ok: false, code: "invalid_source", message: "SKILL.md symbolic link escapes skill directory" };
    }
    const validated = readValidatedSkillName(
      realSkillFile,
      item.fallbackName,
      "SKILL.md is invalid or exceeds 256 KiB size limit",
      (msg) => `Invalid SKILL.md (${basename(item.dir)}): ${msg}`,
    );
    if (!validated.ok) return validated;
    const parsedName = validated.name;
    const nameKey = process.platform === "win32" ? parsedName.toLowerCase() : parsedName;
    if (seenNames.has(nameKey)) {
      return {
        ok: false,
        code: "invalid_source",
        message: `Duplicate skill name "${parsedName}" found in selected source`,
      };
    }
    seenNames.add(nameKey);
    candidates.push({ dir: item.dir, name: parsedName, fallbackName: item.fallbackName });
  }

  return { ok: true, candidates };
}

function installLocalSkillDirectory(options: {
  sourceDir: string;
  targetSkillsDir: string;
  overwrite?: boolean;
  rootFallbackName?: string;
}):
  | { ok: true; imported: string[]; skipped: string[] }
  | { ok: false; code: "invalid_source" | "read_failed"; message: string } {
  const discovered = discoverLocalSkillCandidates(
    options.sourceDir,
    options.rootFallbackName === undefined ? undefined : { rootFallbackName: options.rootFallbackName },
  );
  if (!discovered.ok) return discovered;

  const imported: string[] = [];
  const skipped: string[] = [];
  for (const cand of discovered.candidates) {
    const installed = installSkillDirectoryToManaged({
      sourceDir: cand.dir,
      targetSkillsDir: options.targetSkillsDir,
      fallbackName: cand.fallbackName,
      allowCaseInsensitiveSkillMd: true,
      ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
    });
    if (!installed.ok) return installed;
    if (installed.status === "imported") imported.push(installed.name);
    else skipped.push(installed.name);
  }
  return { ok: true, imported, skipped };
}

/**
 * Safely imports one user-selected local source into Sokami's managed `<dataDir>/skills/<name>` directory.
 * Supports:
 * - a single skill directory (containing `SKILL.md`) or a parent directory containing multiple skill subdirectories
 * - a standalone `.md` file (`SKILL.md` or `<name>.md`)
 * - a `.zip` or `.skill` archive (containing `SKILL.md` at root, in a single folder, or multiple skill folders)
 */
export async function importLocalSkillPath(options: {
  sourcePath: string;
  targetSkillsDir: string;
  overwrite?: boolean;
}): Promise<
  | { ok: true; imported: string[]; skipped: string[] }
  | { ok: false; code: "invalid_source" | "read_failed"; message: string }
> {
  const trimmed = options.sourcePath.trim();
  if (trimmed === "") {
    return { ok: false, code: "invalid_source", message: "Import path is empty" };
  }
  const realSource = canonicalPath(trimmed);
  if (!existsSync(realSource)) {
    return { ok: false, code: "invalid_source", message: "Selected skill path does not exist" };
  }

  // Never allow importing directly from Sokami's own managed `<dataDir>/skills` directory.
  if (existsSync(options.targetSkillsDir)) {
    const targetRootReal = canonicalPath(options.targetSkillsDir);
    if (isWithinCanonicalDir(realSource, targetRootReal)) {
      return {
        ok: false,
        code: "invalid_source",
        message: "Source path is already inside Sokami's managed skills directory",
      };
    }
  }

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(realSource);
  } catch {
    return { ok: false, code: "invalid_source", message: "Selected skill path is unreadable" };
  }

  if (st.isDirectory()) {
    return installLocalSkillDirectory({
      sourceDir: realSource,
      targetSkillsDir: options.targetSkillsDir,
      ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
    });
  }

  if (!st.isFile()) {
    return {
      ok: false,
      code: "invalid_source",
      message: "Selected skill path must be a folder, .md file, or .zip/.skill archive",
    };
  }

  const ext = extname(realSource).toLowerCase();
  if (ext === ".md") {
    const installed = installSingleSkillFileToManaged({
      sourceFile: realSource,
      targetSkillsDir: options.targetSkillsDir,
      ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
    });
    if (!installed.ok) return installed;
    return {
      ok: true,
      imported: installed.status === "imported" ? [installed.name] : [],
      skipped: installed.status === "skipped" ? [installed.name] : [],
    };
  }

  if (ext === ".zip" || ext === ".skill") {
    mkdirSync(options.targetSkillsDir, { recursive: true });
    const targetRootReal = canonicalPath(options.targetSkillsDir);
    const extractDir = join(targetRootReal, `.extract-${randomUUID().slice(0, 8)}`);
    try {
      const extracted = await extractZipToDirectory(realSource, extractDir);
      if (!extracted.ok) return extracted;
      const archiveStem = basename(realSource, extname(realSource));
      return installLocalSkillDirectory({
        sourceDir: extractDir,
        targetSkillsDir: options.targetSkillsDir,
        rootFallbackName: archiveStem,
        ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
      });
    } finally {
      try {
        rmSync(extractDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temporary extraction directory.
      }
    }
  }

  return {
    ok: false,
    code: "invalid_source",
    message: `Unsupported skill file type "${ext || "(none)"}"; select a folder, SKILL.md, .zip, or .skill file`,
  };
}

/** Safely deletes a Sokami-managed user skill inside `<dataDir>/skills/<name>`. */
export function removeManagedSkillDir(options: {
  name: string;
  targetSkillsDir: string;
}): { ok: true; removedDir: string } | { ok: false; message: string } {
  if (!isSafeSkillDirName(options.name)) {
    return { ok: false, message: `Invalid skill name: "${options.name}"` };
  }
  if (!existsSync(options.targetSkillsDir)) {
    return { ok: false, message: `Skill "${options.name}" is not installed in Sokami` };
  }
  const targetRootReal = canonicalPath(options.targetSkillsDir);
  const candidate = join(targetRootReal, options.name);
  if (!existsSync(candidate)) {
    return { ok: false, message: `Skill "${options.name}" is not installed in Sokami` };
  }
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, message: `Target for "${options.name}" is not a managed skill directory` };
    }
    const candidateReal = canonicalPath(candidate);
    if (!isWithinCanonicalDir(candidateReal, targetRootReal) || pathKey(candidateReal) === pathKey(targetRootReal)) {
      return { ok: false, message: `Target for "${options.name}" escapes Sokami skills directory` };
    }
    rmSync(candidateReal, { recursive: true, force: true });
    return { ok: true, removedDir: candidateReal };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

interface ContainedSkillFile {
  readonly rel: string;
  readonly realFile: string;
  readonly size: number;
}

/**
 * Shared deterministic enumerator for files inside a skill directory.
 * Enforces identical dotfile skipping (keeping `.sokami`), symlink containment, and relative-path deduplication
 * across both `computeSkillContentHash` / `listSkillCompanionFiles` and `importExternalSkillDir`.
 */
function collectContainedSkillFiles(
  baseDir: string,
  options: {
    maxDepth: number;
    maxFiles: number;
    maxTotalBytes?: number;
    excludeSkillMd?: boolean;
    throwOnLimit?: boolean;
  },
): ContainedSkillFile[] {
  const baseReal = canonicalPath(baseDir);
  const files: ContainedSkillFile[] = [];
  const seenRel = new Set<string>();
  const visitedDirs = new Set<string>();
  let totalBytes = 0;

  const walk = (dir: string, depth: number): void => {
    if (depth > options.maxDepth) return;
    if (!options.throwOnLimit && files.length >= options.maxFiles) return;
    const realDir = canonicalPath(dir);
    if (!isWithinCanonicalDir(realDir, baseReal)) return;
    const dirKey = pathKey(realDir);
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    let entries: Dirent[];
    try {
      entries = readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!options.throwOnLimit && files.length >= options.maxFiles) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".") && entry.name !== ".sokami") continue;
      const full = join(realDir, entry.name);
      const real = canonicalPath(full);
      if (!isWithinCanonicalDir(real, baseReal)) continue;
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(real);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(real, depth + 1);
      } else if (st.isFile()) {
        const rel = toPosixRel(baseReal, real);
        if (options.excludeSkillMd === true && rel === "SKILL.md") continue;
        if (seenRel.has(rel)) continue;
        if (files.length >= options.maxFiles) {
          if (options.throwOnLimit) {
            throw new Error(`Skill exceeds maximum file count (${options.maxFiles})`);
          }
          return;
        }
        totalBytes += st.size;
        if (options.maxTotalBytes !== undefined && totalBytes > options.maxTotalBytes) {
          if (options.throwOnLimit) {
            throw new Error(`Skill exceeds maximum import size (${options.maxTotalBytes} bytes)`);
          }
          return;
        }
        seenRel.add(rel);
        files.push({ rel, realFile: real, size: st.size });
      }
    }
  };

  walk(baseReal, 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

/** Lists companion files inside a skill's `baseDir` (bounded, cycle-safe, dotfile-consistent & symlink-contained). */
export function listSkillCompanionFiles(baseDir: string): string[] {
  return collectContainedSkillFiles(baseDir, {
    maxDepth: MAX_SCAN_DEPTH,
    maxFiles: MAX_COMPANION_FILES,
    excludeSkillMd: true,
  }).map((item) => item.rel);
}

/** Reads full `SKILL.md` body and companion file list for `summary`. */
export function loadSkillDetail(summary: SkillSummary): SkillDetail {
  const raw = readFileSync(summary.filePath, "utf8");
  const parsed = parseSkillDocument(raw, summary.name);
  const body = parsed.ok ? parsed.value.body : raw;
  return {
    ...summary,
    body,
    files: listSkillCompanionFiles(summary.baseDir),
  };
}

/** Reads one companion file inside `baseDir`, strictly rejecting path traversal, dotfiles, SKIP_DIRS, or symlink escapes. */
export function readSkillCompanionFile(
  baseDir: string,
  relativeFile: string,
): { ok: true; content: string } | { ok: false; message: string } {
  const cleaned = relativeFile.trim().replaceAll("\\", "/");
  if (cleaned === "" || cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned) || cleaned.includes("\0")) {
    return { ok: false, message: `Invalid skill companion path: "${relativeFile}"` };
  }
  const validateSegments = (segments: readonly string[]): { ok: false; message: string } | null => {
    if (segments.length === 0 || segments.length > MAX_SCAN_DEPTH + 1) {
      return { ok: false, message: `Companion path exceeds max depth (${MAX_SCAN_DEPTH}): "${relativeFile}"` };
    }
    for (const seg of segments) {
      const lower = seg.toLowerCase();
      if (
        seg === "." ||
        seg === ".." ||
        SKIP_DIRS.has(seg) ||
        SKIP_DIRS.has(lower) ||
        (seg.startsWith(".") && lower !== ".sokami")
      ) {
        return { ok: false, message: `Companion path segment is not permitted: "${relativeFile}"` };
      }
    }
    return null;
  };
  const lexicalErr = validateSegments(cleaned.split("/").filter((s) => s !== ""));
  if (lexicalErr !== null) return lexicalErr;
  const baseReal = canonicalPath(baseDir);
  const candidate = resolve(baseReal, cleaned);
  if (!existsSync(candidate)) {
    return { ok: false, message: `Companion file not found: "${relativeFile}"` };
  }
  const realTarget = canonicalPath(candidate);
  if (!isWithinCanonicalDir(realTarget, baseReal)) {
    return { ok: false, message: `Companion path escapes skill directory: "${relativeFile}"` };
  }
  // Re-validate resolved canonical segments so intra-skill symlinks (e.g. `helper.txt -> .env`) cannot bypass dotfile/SKIP_DIRS/depth guards.
  const resolvedRel = relative(baseReal, realTarget).replaceAll("\\", "/");
  const resolvedErr = validateSegments(resolvedRel.split("/").filter((s) => s !== ""));
  if (resolvedErr !== null) return resolvedErr;
  try {
    const st = statSync(realTarget);
    if (!st.isFile()) {
      return { ok: false, message: `Companion path is not a file: "${relativeFile}"` };
    }
    if (st.size > MAX_SKILL_FILE_BYTES) {
      return { ok: false, message: `Companion file exceeds ${MAX_SKILL_FILE_BYTES} bytes` };
    }
    return { ok: true, content: readFileSync(realTarget, "utf8") };
  } catch (error) {
    return {
      ok: false,
      message: `Failed to read companion file "${relativeFile}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
