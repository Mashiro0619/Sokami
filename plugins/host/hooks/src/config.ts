// Parsing & saving `<dataDir>/hooks.json`, `<project>/.sokami/hooks.json`, and `<project>/.claude/settings.json`,
// canonical SHA-256 trust digest computation, matcher evaluation, and project-dir variable substitution.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOOK_EVENTS, type HookEventName, type HookRule } from "./protocol.ts";

const VALID_EVENT_SET = new Set<string>(HOOK_EVENTS);

function isHookEvent(value: string): value is HookEventName {
  return VALID_EVENT_SET.has(value);
}

interface RawClaudeHookAction {
  type?: string;
  command?: string;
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
  if (command === "") return null;
  const matcher = typeof raw.matcher === "string" && raw.matcher.trim() !== "" ? raw.matcher.trim() : undefined;
  const timeoutSec =
    typeof raw.timeoutSec === "number" && Number.isFinite(raw.timeoutSec) && raw.timeoutSec > 0
      ? Math.min(120, Math.max(1, Math.round(raw.timeoutSec)))
      : undefined;
  return {
    ...(typeof raw.id === "string" && raw.id.trim() !== "" ? { id: raw.id.trim() } : {}),
    event,
    ...(matcher === undefined ? {} : { matcher }),
    command,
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
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, rules: normalized }, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
  return normalized;
}

/** Computes a deterministic SHA-256 digest over all hook rules in a project file (used for Trust-by-Digest). */
export function computeHooksDigest(rules: readonly HookRule[]): string {
  const canonical = JSON.stringify(
    rules.map((r) => ({
      event: r.event,
      matcher: r.matcher ?? null,
      command: r.command,
      timeoutSec: r.timeoutSec ?? null,
      async: r.async === true,
      failClosed: r.failClosed === true,
      enabled: r.enabled !== false,
    })),
  );
  return createHash("sha256").update(canonical).digest("hex");
}

const PROJECT_DIR_VAR_RE = /\$\{(SOKAMI_PROJECT_DIR|CLAUDE_PROJECT_DIR)\}/g;
const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*{]|(?:[+*]|\{\d+,?\d*\})\s*(?:[+*]|\{\d+,?\d*\})/;

/**
 * Safely rewrites `${SOKAMI_PROJECT_DIR}` and `${CLAUDE_PROJECT_DIR}` into shell environment variable references
 * rather than splicing raw filesystem paths into the command string (prevents OS command injection via hostile directory names).
 * On Windows, returns `useDelayedExpansion: true` when rewritten so `cmd.exe /d /v:on /s /c` expands `!VAR!` AFTER metacharacter parsing.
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
    return command.replace(PROJECT_DIR_VAR_RE, (_m, varName: string) => `!${varName}!`);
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
