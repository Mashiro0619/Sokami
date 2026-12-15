// Parsing & saving `<dataDir>/hooks.json`, `<project>/.sokami/hooks.json`, and `<project>/.claude/settings.json`,
// canonical SHA-256 trust digest computation, matcher evaluation, and project-dir variable substitution.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { atomicWriteUtf8Sync, isWithinPath } from "@sokami/text-io";
import { HOOK_EVENTS, type HookEventName, type HookRule } from "./protocol.ts";

const VALID_EVENT_SET = new Set<string>(HOOK_EVENTS);

function isHookEvent(value: string): value is HookEventName {
  return VALID_EVENT_SET.has(value);
}

interface RawClaudeHookAction {
  type?: string;
  command?: string;
  command_windows?: string;
  timeout?: number;
  timeoutSec?: number;
  async?: boolean;
  failClosed?: boolean;
  enabled?: boolean;
  note?: string;
}

interface RawClaudeHookGroup {
  matcher?: string;
  hooks?: RawClaudeHookAction[];
}

interface RawHooksDocument {
  rules?: Array<Partial<HookRule>>;
  hooks?: Record<string, RawClaudeHookGroup[]>;
}

function normalizeRule(raw: Partial<HookRule>, fallbackEvent?: HookEventName): HookRule | null {
  const event = typeof raw.event === "string" && isHookEvent(raw.event) ? raw.event : fallbackEvent;
  if (event === undefined) return null;
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const commandWindows =
    typeof raw.command_windows === "string" && raw.command_windows.trim() !== ""
      ? raw.command_windows.trim()
      : undefined;
  if (command === "" && commandWindows === undefined) return null;
  const matcher = typeof raw.matcher === "string" && raw.matcher.trim() !== "" ? raw.matcher.trim() : undefined;
  const timeoutSec =
    typeof raw.timeoutSec === "number" && Number.isFinite(raw.timeoutSec) && raw.timeoutSec > 0
      ? Math.min(120, Math.max(1, Math.round(raw.timeoutSec)))
      : undefined;
  return {
    ...(typeof raw.id === "string" && raw.id.trim() !== "" ? { id: raw.id.trim() } : {}),
    event,
    ...(matcher === undefined ? {} : { matcher }),
    command: command || commandWindows || "",
    ...(commandWindows === undefined ? {} : { command_windows: commandWindows }),
    ...(timeoutSec === undefined ? {} : { timeoutSec }),
    ...(raw.async === true ? { async: true } : {}),
    ...(raw.failClosed === true ? { failClosed: true } : {}),
    enabled: raw.enabled !== false,
    ...(typeof raw.note === "string" && raw.note.trim() !== "" ? { note: raw.note.trim() } : {}),
  };
}

/** Parses both Sokami native `{ rules: [...] }` and Claude Code `{ hooks: { PreToolUse: [...] } }` files. */
export function parseHooksFile(filePath: string): { exists: boolean; rules: HookRule[] } {
  if (!existsSync(filePath)) return { exists: false, rules: [] };
  let doc: RawHooksDocument;
  try {
    doc = JSON.parse(readFileSync(filePath, "utf8")) as RawHooksDocument;
  } catch {
    return { exists: true, rules: [] };
  }
  if (typeof doc !== "object" || doc === null) return { exists: true, rules: [] };

  const out: HookRule[] = [];
  if (Array.isArray(doc.rules)) {
    for (const item of doc.rules) {
      if (typeof item !== "object" || item === null) continue;
      const rule = normalizeRule(item);
      if (rule !== null) out.push(rule);
    }
  }
  if (typeof doc.hooks === "object" && doc.hooks !== null && !Array.isArray(doc.hooks)) {
    for (const [eventKey, groups] of Object.entries(doc.hooks)) {
      if (!isHookEvent(eventKey) || !Array.isArray(groups)) continue;
      for (const group of groups) {
        if (typeof group !== "object" || group === null || !Array.isArray(group.hooks)) continue;
        const matcher = typeof group.matcher === "string" ? group.matcher : undefined;
        for (const action of group.hooks) {
          if (typeof action !== "object" || action === null) continue;
          if (action.type !== undefined && action.type !== "command") continue;
          const timeoutSec = action.timeoutSec ?? action.timeout;
          const rule = normalizeRule(
            {
              event: eventKey,
              ...(matcher === undefined ? {} : { matcher }),
              ...(action.command === undefined ? {} : { command: action.command }),
              ...(action.command_windows === undefined ? {} : { command_windows: action.command_windows }),
              ...(timeoutSec === undefined ? {} : { timeoutSec }),
              ...(action.async === undefined ? {} : { async: action.async }),
              ...(action.failClosed === undefined ? {} : { failClosed: action.failClosed }),
              ...(action.enabled === undefined ? {} : { enabled: action.enabled }),
              ...(action.note === undefined ? {} : { note: action.note }),
            },
            eventKey,
          );
          if (rule !== null) out.push(rule);
        }
      }
    }
  }
  return { exists: true, rules: out };
}

/** Atomically writes `<dataDir>/hooks.json`. */
export function writeGlobalHooksFile(filePath: string, rules: readonly HookRule[]): HookRule[] {
  const normalized = rules.map((r) => normalizeRule(r)).filter((r): r is HookRule => r !== null);
  atomicWriteUtf8Sync(filePath, `${JSON.stringify({ version: 1, rules: normalized }, null, 2)}\n`);
  return normalized;
}

const MAX_HOOK_SCRIPT_HASH_FILES = 32;
const MAX_HOOK_SCRIPT_HASH_BYTES = 2 * 1024 * 1024;
const SCRIPT_TOKEN_EXT_RE = /\.(?:[cm]?js|[cm]?ts|tsx|jsx|py|sh|bash|zsh|ps1|cmd|bat|rb|pl|php|exe)$/i;
const PROJECT_DIR_TOKEN_VAR_RE =
  /(?:\$\{(?:SOKAMI|CLAUDE)_PROJECT_DIR\}|\$(?:SOKAMI|CLAUDE)_PROJECT_DIR\b|%(?:SOKAMI|CLAUDE)_PROJECT_DIR%|!(?:SOKAMI|CLAUDE)_PROJECT_DIR!)/g;

function tokenizeHookCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        i += 1;
        current += command[i] ?? "";
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&") {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

interface ReferencedScriptDigest {
  readonly token: string;
  readonly resolved: string;
  readonly realPath: string | null;
  readonly sha256: string | null;
  readonly status: "hashed" | "missing" | "too_large" | "unreadable";
}

function collectReferencedScriptDigests(rules: readonly HookRule[], baseDir: string): ReferencedScriptDigest[] {
  const absBase = resolve(baseDir);
  const seen = new Set<string>();
  const out: ReferencedScriptDigest[] = [];

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const ruleCommands = rule.command_windows !== undefined ? [rule.command, rule.command_windows] : [rule.command];
    for (const rawCommand of ruleCommands) {
      for (const rawToken of tokenizeHookCommand(rawCommand)) {
        if (out.length >= MAX_HOOK_SCRIPT_HASH_FILES) break;
        const expanded = rawToken.replace(PROJECT_DIR_TOKEN_VAR_RE, absBase).trim();
        if (expanded === "" || expanded.startsWith("-") || /^[a-z][a-z0-9+.-]*:\/\//i.test(expanded)) continue;
        // Handle `--flag=path/to/script.mjs` style arguments too.
        const eqIdx = expanded.indexOf("=");
        const candidate = eqIdx > 0 && expanded.startsWith("-") ? expanded.slice(eqIdx + 1) : expanded;
        if (candidate === "") continue;
        const looksLikePath =
          candidate.includes("/") || candidate.includes("\\") || SCRIPT_TOKEN_EXT_RE.test(candidate);
        const resolvedPath = isAbsolute(candidate) ? resolve(candidate) : resolve(absBase, candidate);
        const withinBase = isWithinPath(resolvedPath, absBase);
        if (!looksLikePath && !withinBase) continue;
        if (!existsSync(resolvedPath)) {
          // Record missing local/script-shaped targets so creating the script later invalidates trust (F-P1-61).
          if (!looksLikePath) continue;
          const key = `missing:${resolvedPath}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ token: rawToken, resolved: resolvedPath, realPath: null, sha256: null, status: "missing" });
          continue;
        }
        const key = `file:${resolvedPath}`;
        if (seen.has(key)) continue;
        try {
          const lstat = lstatSync(resolvedPath);
          const real = realpathSync(resolvedPath);
          const targetStat = lstat.isSymbolicLink() ? lstatSync(real) : lstat;
          if (!targetStat.isFile()) continue;
          seen.add(key);
          if (targetStat.size > MAX_HOOK_SCRIPT_HASH_BYTES) {
            out.push({ token: rawToken, resolved: resolvedPath, realPath: real, sha256: null, status: "too_large" });
            continue;
          }
          const bytes = readFileSync(real);
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          out.push({ token: rawToken, resolved: resolvedPath, realPath: real, sha256, status: "hashed" });
        } catch {
          seen.add(key);
          out.push({ token: rawToken, resolved: resolvedPath, realPath: null, sha256: null, status: "unreadable" });
        }
      }
    }
  }
  out.sort((a, b) => a.resolved.localeCompare(b.resolved) || a.token.localeCompare(b.token));
  return out;
}

/**
 * Computes a deterministic SHA-256 digest over all hook rules AND any referenced local scripts/files
 * resolved under `baseDir` (Trust-by-Digest: modifying a referenced workspace script invalidates approval, F-P1-61).
 */
export function computeHooksDigest(rules: readonly HookRule[], baseDir?: string): string {
  const normalizedRules = rules.map((r) => ({
    event: r.event,
    matcher: r.matcher ?? null,
    command: r.command,
    ...(r.command_windows === undefined ? {} : { command_windows: r.command_windows }),
    timeoutSec: r.timeoutSec ?? null,
    async: r.async === true,
    failClosed: r.failClosed === true,
    enabled: r.enabled !== false,
  }));
  const scripts =
    baseDir !== undefined && baseDir.trim() !== "" ? collectReferencedScriptDigests(rules, baseDir) : undefined;
  const canonical =
    scripts !== undefined && scripts.length > 0
      ? JSON.stringify({ rules: normalizedRules, scripts })
      : JSON.stringify(normalizedRules);
  return createHash("sha256").update(canonical).digest("hex");
}

const PROJECT_DIR_VAR_RE = /\$\{(SOKAMI_PROJECT_DIR|CLAUDE_PROJECT_DIR)\}/g;
const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*{]|(?:[+*]|\{\d+,?\d*\})\s*(?:[+*]|\{\d+,?\d*\})/;

/**
 * Safely rewrites `${SOKAMI_PROJECT_DIR}` and `${CLAUDE_PROJECT_DIR}` into shell environment variable references
 * rather than splicing raw filesystem paths into the command string (prevents OS command injection via hostile directory names).
 * On Windows, emits delayed-expansion `!VAR!` syntax for `cmd.exe /d /v:on /s /c` so expansion happens AFTER metacharacter parsing.
 */
export function expandHookCommandVars(
  command: string,
  projectDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  const hasVar = /\$\{(?:SOKAMI|CLAUDE)_PROJECT_DIR\}/.test(command);
  if (!hasVar) return command;
  if (projectDir === undefined || projectDir === "") {
    return command.replace(PROJECT_DIR_VAR_RE, "");
  }
  if (platform === "win32") {
    // Only use delayed `!VAR!` expansion (with `cmd /v:on`) when `projectDir` contains cmd metacharacters;
    // otherwise `%VAR%` avoids mangling literal `!` characters in hook arguments (F-P2-16).
    const needsDelayed = /[&|<>^%"\r\n!]/.test(projectDir);
    return command.replace(PROJECT_DIR_VAR_RE, (_m, varName: string) =>
      needsDelayed ? `!${varName}!` : `%${varName}%`,
    );
  }
  return command.replace(PROJECT_DIR_VAR_RE, (_m, varName: string) => `$${varName}`);
}

/** True when `command` contains `${SOKAMI_PROJECT_DIR}` or `${CLAUDE_PROJECT_DIR}`. */
export function hasHookProjectDirVar(command: string): boolean {
  return /\$\{(?:SOKAMI|CLAUDE)_PROJECT_DIR\}/.test(command);
}

/** Tests whether a rule's optional regex `matcher` matches `subject` (tool name), rejecting pathological ReDoS patterns. */
export function matchesHookTarget(matcher: string | undefined, subject: string | undefined): boolean {
  if (matcher === undefined || matcher.trim() === "" || matcher.trim() === "*") return true;
  if (subject === undefined || subject === "") return false;
  if (matcher.length > 200 || REDOS_NESTED_QUANTIFIER_RE.test(matcher)) {
    return matcher === subject;
  }
  try {
    const re = new RegExp(`^(?:${matcher})$`);
    return re.test(subject);
  } catch {
    return false;
  }
}

export function globalHooksPath(dataDir: string): string {
  return join(dataDir, "hooks.json");
}

export function projectSokamiHooksPath(projectDir: string): string {
  return join(projectDir, ".sokami", "hooks.json");
}

export function projectClaudeSettingsPath(projectDir: string): string {
  return join(projectDir, ".claude", "settings.json");
}
