// Persistent allow/deny permission rules, session-scoped allowlists, and per-session permission modes.

import { realpathSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { isId, newId, type PermissionRuleId, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import { isBannedPrefix, normalizeCommandToken, type ParsedCommandSegment } from "./command-parser.ts";
import {
  PERMISSION_MODES,
  PermissionErrorCode,
  type PermissionMode,
  type PermissionRule,
  type PermissionRuleDecision,
  type PermissionRulePattern,
  type PermissionRuleScope,
} from "./protocol.ts";

const patternSchema: z.ZodType<PermissionRulePattern> = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("command_prefix"),
    tokens: z.array(z.string().min(1).max(200)).min(1).max(16),
  }),
  z.strictObject({
    kind: z.literal("path_prefix"),
    path: z.string().min(1).max(2048),
    access: z.enum(["read", "write", "any"]),
  }),
  z.strictObject({
    kind: z.literal("tool"),
    toolName: z.string().min(1).max(128),
  }),
  z.strictObject({
    kind: z.literal("domain"),
    domain: z.string().min(1).max(255),
  }),
  z.strictObject({
    kind: z.literal("mcp_server"),
    server: z.string().min(1).max(128),
    tool: z.string().min(1).max(128).exactOptional(),
  }),
]);

export const permissionRulePatternSchema = patternSchema;

function normalizePathForMatch(p: string): string {
  const norm = normalize(p).replaceAll("/", "\\");
  // Preserve drive roots (`C:\`) and POSIX root (`\`) without stripping down to `C:` or `""`.
  const stripped = /^[a-z]:\\$/i.test(norm) || norm === "\\" ? norm : norm.replace(/\\+$/, "");
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function normalizeDomainForMatch(raw: string): string {
  return raw
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

export function isRootPathPrefix(raw: string): boolean {
  const norm = normalizePathForMatch(raw);
  return norm === "\\" || norm === "/" || /^[a-z]:\\$/i.test(norm) || norm === "";
}

function prefixMatchesNormalized(normTarget: string, normPrefix: string): boolean {
  if (normTarget === normPrefix) return true;
  if (normPrefix.endsWith("\\")) {
    return normTarget.startsWith(normPrefix);
  }
  return normTarget.startsWith(`${normPrefix}\\`);
}

function canonicalizePathForMatch(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      const joined = tail.length === 0 ? real : join(real, ...tail.reverse());
      return normalizePathForMatch(joined);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return normalizePathForMatch(abs);
      tail.push(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
      cursor = parent;
    }
  }
}

function pathStartsWithPrefix(targetPath: string, prefixPath: string): boolean {
  if (prefixMatchesNormalized(normalizePathForMatch(targetPath), normalizePathForMatch(prefixPath))) {
    return true;
  }
  // Canonicalize Windows 8.3 short-path aliases (`RUNNER~1` vs `runneradmin`) so deny/allow rules stay consistent.
  if (process.platform === "win32" && isAbsolute(targetPath) && isAbsolute(prefixPath)) {
    return prefixMatchesNormalized(canonicalizePathForMatch(targetPath), canonicalizePathForMatch(prefixPath));
  }
  return false;
}

function tokensMatchPrefix(tokens: readonly string[], executable: string, prefixTokens: readonly string[]): boolean {
  if (prefixTokens.length === 0 || tokens.length < prefixTokens.length) return false;
  const firstRule = normalizeCommandToken(prefixTokens[0] ?? "");
  if (executable !== firstRule) return false;
  for (let i = 1; i < prefixTokens.length; i++) {
    const segTok = tokens[i];
    const ruleTok = prefixTokens[i];
    if (segTok === undefined || ruleTok === undefined) return false;
    if (segTok.toLowerCase() !== ruleTok.toLowerCase()) return false;
  }
  return true;
}

function segmentMatchesPrefix(segment: ParsedCommandSegment, prefixTokens: readonly string[]): boolean {
  return tokensMatchPrefix(segment.tokens, segment.executable, prefixTokens);
}

/** Splits an opaque raw shell command into coarse candidate sub-commands to match explicit user `deny` rules. */
function tokenizeRawSubcommands(rawCommand: string): Array<{ executable: string; tokens: string[] }> {
  const parts = rawCommand.split(/(?:&&|\|\||[|;\r\n])+/);
  const out: Array<{ executable: string; tokens: string[] }> = [];
  for (const part of parts) {
    const raw = part.trim().split(/\s+/).filter(Boolean);
    if (raw.length === 0) continue;
    // Strip leading invocation operators (`&`, `.`) or wrappers (`sudo`, `env`, `nohup`, `command`).
    let idx = 0;
    while (idx < raw.length && (raw[idx] === "&" || raw[idx] === ".")) idx += 1;
    const slice = raw.slice(idx);
    if (slice.length === 0) continue;
    const exe = normalizeCommandToken(slice[0] ?? "");
    if (exe === "") continue;
    out.push({ executable: exe, tokens: [exe, ...slice.slice(1)] });
    // Also inspect unwrapped command after `sudo`/`nohup`/`env`/`time`/`nice`.
    if (exe === "sudo" || exe === "nohup" || exe === "env" || exe === "time" || exe === "nice" || exe === "command") {
      let innerIdx = 1;
      while (
        innerIdx < slice.length &&
        ((slice[innerIdx] ?? "").startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(slice[innerIdx] ?? ""))
      ) {
        innerIdx += 1;
      }
      const innerExe = normalizeCommandToken(slice[innerIdx] ?? "");
      if (innerExe !== "") {
        out.push({ executable: innerExe, tokens: [innerExe, ...slice.slice(innerIdx + 1)] });
      }
    }
  }
  return out;
}

export type RuleMatchVerdict = "allow" | "deny" | "none";

export interface PermissionStore {
  getSessionMode(sessionId: SessionId): PermissionMode | undefined;
  setSessionMode(sessionId: SessionId, mode: PermissionMode, now: number): void;
  deleteSessionState(sessionId: SessionId): void;

  listRules(projectId?: ProjectId | null): PermissionRule[];
  addRule(
    input: {
      scope: PermissionRuleScope;
      projectId: ProjectId | null;
      toolName: string;
      pattern: PermissionRulePattern;
      decision: PermissionRuleDecision;
      note: string | null;
    },
    now: number,
  ): PermissionRule;
  removeRule(ruleId: PermissionRuleId): void;
  deleteProjectRules(projectId: ProjectId): number;

  addSessionAllowKey(sessionId: SessionId, key: string): void;
  hasSessionAllowKey(sessionId: SessionId, key: string): boolean;
  addSessionAllowDir(sessionId: SessionId, dirPath: string, access: "read" | "write" | "any"): void;
  hasSessionAllowDir(sessionId: SessionId, paths: readonly string[], access: "read" | "write"): boolean;

  matchCommand(
    segments: readonly ParsedCommandSegment[],
    projectId: ProjectId | null,
    sessionId: SessionId,
    sessionKey: string,
  ): RuleMatchVerdict;

  matchOpaqueCommandDeny(rawCommand: string, projectId: ProjectId | null): boolean;

  matchPath(
    toolName: string,
    paths: readonly string[],
    access: "read" | "write",
    projectId: ProjectId | null,
    sessionId: SessionId,
    sessionKey: string,
  ): RuleMatchVerdict;

  matchDomain(
    toolName: string,
    domain: string,
    projectId: ProjectId | null,
    sessionId: SessionId,
    sessionKey: string,
  ): RuleMatchVerdict;

  matchMcpTool(
    toolName: string,
    server: string,
    projectId: ProjectId | null,
    sessionId: SessionId,
    sessionKey: string,
  ): RuleMatchVerdict;
}

interface RuleRow {
  id: string;
  scope: string;
  project_id: string | null;
  tool_name: string;
  pattern_json: string;
  decision: string;
  note: string | null;
  created_at: number;
  updated_at: number;
}

function decodeRule(row: RuleRow): PermissionRule | null {
  if (!isId("prl", row.id)) return null;
  if (row.scope !== "global" && row.scope !== "project") return null;
  if (row.decision !== "allow" && row.decision !== "deny") return null;
  let rawPattern: unknown;
  try {
    rawPattern = JSON.parse(row.pattern_json);
  } catch {
    return null;
  }
  const parsed = patternSchema.safeParse(rawPattern);
  if (!parsed.success) return null;
  const projectId = row.project_id !== null && isId("prj", row.project_id) ? row.project_id : null;
  return {
    id: row.id,
    scope: row.scope,
    projectId,
    toolName: row.tool_name,
    pattern: parsed.data,
    decision: row.decision,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Creates the SQLite-backed permission rule & session-mode store with in-memory session allowlists. */
export function createPermissionStore(storage: StorageService): PermissionStore {
  const sessionAllowKeys = new Map<SessionId, Set<string>>();
  const sessionAllowDirs = new Map<SessionId, Array<{ path: string; access: "read" | "write" | "any" }>>();

  const stmtGetMode = storage.prepare("SELECT mode FROM permissions_session_mode WHERE session_id = ?");
  const stmtUpsertMode = storage.prepare(
    "INSERT INTO permissions_session_mode (session_id, mode, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(session_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at",
  );
  const stmtDeleteMode = storage.prepare("DELETE FROM permissions_session_mode WHERE session_id = ?");

  const stmtListAllRules = storage.prepare("SELECT * FROM permissions_rule ORDER BY created_at DESC");
  const stmtListForProject = storage.prepare(
    "SELECT * FROM permissions_rule WHERE scope = 'global' OR (scope = 'project' AND project_id = ?) ORDER BY created_at DESC",
  );
  const stmtInsertRule = storage.prepare(
    "INSERT INTO permissions_rule (id, scope, project_id, tool_name, pattern_json, decision, note, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtDeleteRule = storage.prepare("DELETE FROM permissions_rule WHERE id = ?");
  const stmtDeleteProjectRules = storage.prepare(
    "DELETE FROM permissions_rule WHERE scope = 'project' AND project_id = ?",
  );

  const listRules = (projectId?: ProjectId | null): PermissionRule[] => {
    const rawRows =
      projectId === undefined
        ? stmtListAllRules.all()
        : projectId === null
          ? stmtListAllRules.all().filter((row) => (row as unknown as RuleRow).scope === "global")
          : stmtListForProject.all(projectId);
    const rows = rawRows as unknown as RuleRow[];
    const out: PermissionRule[] = [];
    for (const row of rows) {
      const decoded = decodeRule(row);
      if (decoded !== null) out.push(decoded);
    }
    return out;
  };

  return {
    getSessionMode(sessionId) {
      const row = stmtGetMode.get(sessionId) as { mode?: unknown } | undefined;
      if (typeof row?.mode === "string" && (PERMISSION_MODES as readonly string[]).includes(row.mode)) {
        return row.mode as PermissionMode;
      }
      return undefined;
    },

    setSessionMode(sessionId, mode, now) {
      stmtUpsertMode.run(sessionId, mode, now);
    },

    deleteSessionState(sessionId) {
      stmtDeleteMode.run(sessionId);
      sessionAllowKeys.delete(sessionId);
      sessionAllowDirs.delete(sessionId);
    },

    listRules,

    addRule(input, now) {
      if (input.scope === "project" && input.projectId === null) {
        throw new SokamiError(PermissionErrorCode.invalidPattern, "Project-scoped rule requires a projectId");
      }
      const parsedPattern = patternSchema.safeParse(input.pattern);
      if (!parsedPattern.success) {
        throw new SokamiError(PermissionErrorCode.invalidPattern, "Invalid permission rule pattern");
      }
      let finalPattern: PermissionRulePattern = parsedPattern.data;
      if (finalPattern.kind === "domain") {
        const normDomain = normalizeDomainForMatch(finalPattern.domain);
        if (
          normDomain === "" ||
          /\s/.test(normDomain) ||
          normDomain.includes("/") ||
          normDomain.includes("\\") ||
          normDomain.includes("..") ||
          (!normDomain.includes(".") && normDomain !== "localhost" && isIP(normDomain) === 0)
        ) {
          throw new SokamiError(
            PermissionErrorCode.invalidPattern,
            `Invalid domain pattern "${finalPattern.domain}" (must be a valid hostname, subdomain, or IP)`,
          );
        }
        finalPattern = { kind: "domain", domain: normDomain };
      }
      if (finalPattern.kind === "path_prefix") {
        const trimmedPath = finalPattern.path.trim();
        if (trimmedPath === "") {
          throw new SokamiError(PermissionErrorCode.invalidPattern, "Path prefix cannot be empty");
        }
        if (input.decision === "allow" && isRootPathPrefix(trimmedPath)) {
          throw new SokamiError(
            PermissionErrorCode.bannedPrefix,
            `Cannot save overly broad allow path prefix "${finalPattern.path}"`,
          );
        }
        finalPattern = { ...finalPattern, path: trimmedPath };
      }
      if (input.decision === "allow" && finalPattern.kind === "command_prefix" && isBannedPrefix(finalPattern.tokens)) {
        throw new SokamiError(
          PermissionErrorCode.bannedPrefix,
          `Cannot save overly broad allow prefix "${finalPattern.tokens.join(" ")}"`,
          { details: { tokens: finalPattern.tokens } },
        );
      }
      if (
        input.decision === "allow" &&
        finalPattern.kind === "tool" &&
        (finalPattern.toolName === "shell" || finalPattern.toolName === "*")
      ) {
        throw new SokamiError(
          PermissionErrorCode.bannedPrefix,
          `Cannot save blanket allow rule for tool "${finalPattern.toolName}"`,
          { details: { toolName: finalPattern.toolName } },
        );
      }

      const id = newId("prl", now);
      const normalizedProject = input.scope === "global" ? null : input.projectId;
      stmtInsertRule.run(
        id,
        input.scope,
        normalizedProject,
        input.toolName,
        JSON.stringify(finalPattern),
        input.decision,
        input.note,
        now,
        now,
      );
      return {
        id,
        scope: input.scope,
        projectId: normalizedProject,
        toolName: input.toolName,
        pattern: finalPattern,
        decision: input.decision,
        note: input.note,
        createdAt: now,
        updatedAt: now,
      };
    },

    removeRule(ruleId) {
      const res = stmtDeleteRule.run(ruleId);
      if (res.changes === 0) {
        throw new SokamiError(PermissionErrorCode.ruleNotFound, "Permission rule not found", {
          details: { ruleId },
        });
      }
    },

    deleteProjectRules(projectId) {
      const res = stmtDeleteProjectRules.run(projectId);
      return Number(res.changes);
    },

    addSessionAllowKey(sessionId, key) {
      let set = sessionAllowKeys.get(sessionId);
      if (set === undefined) {
        set = new Set();
        sessionAllowKeys.set(sessionId, set);
      }
      set.add(key);
    },

    hasSessionAllowKey(sessionId, key) {
      return sessionAllowKeys.get(sessionId)?.has(key) ?? false;
    },

    addSessionAllowDir(sessionId, dirPath, access) {
      if (isRootPathPrefix(dirPath)) return;
      const norm = normalizePathForMatch(dirPath);
      if (norm === "") return;
      let list = sessionAllowDirs.get(sessionId);
      if (list === undefined) {
        list = [];
        sessionAllowDirs.set(sessionId, list);
      }
      const existing = list.find((entry) => normalizePathForMatch(entry.path) === norm);
      if (existing !== undefined) {
        if (existing.access !== access && existing.access !== "any") {
          existing.access = "any";
        }
        return;
      }
      list.push({ path: dirPath, access });
    },

    hasSessionAllowDir(sessionId, paths, access) {
      if (paths.length === 0) return false;
      const list = sessionAllowDirs.get(sessionId);
      if (list === undefined || list.length === 0) return false;
      return paths.every((p) =>
        list.some(
          (entry) => (entry.access === "any" || entry.access === access) && pathStartsWithPrefix(p, entry.path),
        ),
      );
    },

    matchCommand(segments, projectId, sessionId, sessionKey) {
      if (segments.length === 0) return "none";
      const rules = listRules(projectId).filter((r) => r.toolName === "shell" || r.toolName === "*");

      let allAllowed = true;
      for (const segment of segments) {
        const isWrapped = (segment.unwrappedFrom?.length ?? 0) > 0;
        let segAllow = segment.safeReadOnly && !isWrapped;
        for (const rule of rules) {
          let matches = false;
          if (rule.pattern.kind === "tool") {
            matches = rule.pattern.toolName === "shell" || rule.pattern.toolName === "*";
          } else if (rule.pattern.kind === "command_prefix") {
            matches = segmentMatchesPrefix(segment, rule.pattern.tokens);
          }
          if (!matches) continue;
          if (rule.decision === "deny") return "deny";
          // Wrapped commands (`sudo pnpm test`, `env ... pnpm test`, `nohup ...`) NEVER inherit persisted allow rules.
          if (!isWrapped) {
            segAllow = true;
          }
        }
        if (!segAllow) allAllowed = false;
      }

      if (allAllowed) return "allow";
      if (this.hasSessionAllowKey(sessionId, sessionKey)) return "allow";
      return "none";
    },

    matchOpaqueCommandDeny(rawCommand, projectId) {
      const denyRules = listRules(projectId).filter(
        (r) => r.decision === "deny" && (r.toolName === "shell" || r.toolName === "*"),
      );
      if (denyRules.length === 0) return false;
      const candidates = tokenizeRawSubcommands(rawCommand);
      for (const rule of denyRules) {
        if (rule.pattern.kind === "tool" && (rule.pattern.toolName === "shell" || rule.pattern.toolName === "*")) {
          return true;
        }
        if (rule.pattern.kind === "command_prefix") {
          for (const cand of candidates) {
            if (tokensMatchPrefix(cand.tokens, cand.executable, rule.pattern.tokens)) {
              return true;
            }
          }
        }
      }
      return false;
    },

    matchPath(toolName, paths, access, projectId, sessionId, sessionKey) {
      const rules = listRules(projectId).filter((r) => r.toolName === toolName || r.toolName === "*");

      // Evaluate tool-level deny rules first even when `paths` is empty!
      for (const rule of rules) {
        if (
          rule.decision === "deny" &&
          rule.pattern.kind === "tool" &&
          (rule.pattern.toolName === toolName || rule.pattern.toolName === "*")
        ) {
          return "deny";
        }
      }

      let allAllowed = paths.length > 0;
      for (const p of paths) {
        let pathAllow = false;
        for (const rule of rules) {
          let matches = false;
          if (rule.pattern.kind === "tool") {
            matches = rule.pattern.toolName === toolName || rule.pattern.toolName === "*";
          } else if (rule.pattern.kind === "path_prefix") {
            const accessOk = rule.pattern.access === "any" || rule.pattern.access === access;
            matches = accessOk && pathStartsWithPrefix(p, rule.pattern.path);
          }
          if (!matches) continue;
          if (rule.decision === "deny") return "deny";
          pathAllow = true;
        }
        if (!pathAllow) allAllowed = false;
      }

      if (allAllowed && paths.length > 0) return "allow";
      if (this.hasSessionAllowKey(sessionId, sessionKey)) return "allow";
      return "none";
    },

    matchDomain(toolName, domain, projectId, sessionId, sessionKey) {
      const normalized = normalizeDomainForMatch(domain);
      if (normalized === "") return "none";
      const rules = listRules(projectId).filter((r) => r.toolName === toolName || r.toolName === "*");
      let allowed = false;
      for (const rule of rules) {
        let matches = false;
        if (rule.pattern.kind === "tool") {
          matches = rule.pattern.toolName === toolName || rule.pattern.toolName === "*";
        } else if (rule.pattern.kind === "domain") {
          const ruleDomain = normalizeDomainForMatch(rule.pattern.domain);
          if (ruleDomain !== "") {
            matches = normalized === ruleDomain || normalized.endsWith(`.${ruleDomain}`);
          }
        }
        if (!matches) continue;
        if (rule.decision === "deny") return "deny";
        allowed = true;
      }
      if (allowed) return "allow";
      if (this.hasSessionAllowKey(sessionId, sessionKey)) return "allow";
      return "none";
    },

    matchMcpTool(toolName, server, projectId, sessionId, sessionKey) {
      const rules = listRules(projectId).filter(
        (r) => r.toolName === toolName || r.toolName === "*" || r.toolName === `mcp:${server}`,
      );
      let allowed = false;
      for (const rule of rules) {
        let matches = false;
        if (rule.pattern.kind === "tool") {
          matches = rule.pattern.toolName === toolName || rule.pattern.toolName === "*";
        } else if (rule.pattern.kind === "mcp_server") {
          matches =
            rule.pattern.server === server &&
            (rule.pattern.tool === undefined || rule.pattern.tool === toolName || rule.pattern.tool === "*");
        }
        if (!matches) continue;
        if (rule.decision === "deny") return "deny";
        allowed = true;
      }
      if (allowed) return "allow";
      if (this.hasSessionAllowKey(sessionId, sessionKey)) return "allow";
      return "none";
    },
  };
}
