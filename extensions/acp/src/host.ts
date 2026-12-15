// Host entry of the official bundled external plugin `acp` (`@sokami/ext-acp`).
// Zero-build TypeScript loaded dynamically by `@sokami/host-plugin-manager` with full HMR safety.
// Owns:
// - `ext_acp__agent` & `ext_acp__thread` SQLite tables (wiped cleanly via `purgeExternalPlugin("acp")`)
// - `TurnExecutor` (`kind: "ext.acp"`) with per-session isolated stdio processes & 5-minute idle close
// - T3 Code budgeted intact-message portable handoff w/ 3-state (`pending` | `inline` | `delivered`) crash recovery
// - Passive CLI/adapter detection (`ext/acp/detect`), live handshake probe (`ext/acp/check`, `ext/acp/options`)
// - Adapter package installer (`ext/acp/installAdapter` / `ext/acp/cancelInstall`)
// - Three-tier interactive permission policy forwarding prompts to `ctx.permissions.askExternal(...)`

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { newId, SokamiError } from "@sokami/contracts";
import type {
  SokamiActivityHandle,
  SokamiHostContext,
  SokamiMessageHandle,
  SokamiTurnRunContext,
} from "@sokami/plugin-sdk/host";
import {
  attachProcessTreeGuard,
  findExecutableOnPath,
  resolveSafeSubprocessLaunch,
  scrubbedChildEnv,
} from "@sokami/process-tree";
import { canonicalPathKey, isWithinPath } from "@sokami/text-io";
import { z } from "zod";
import {
  AcpClient,
  type AcpNormalizedUpdate,
  type AcpPermissionReply,
  type AcpPermissionRequest,
  isHardReconnectFailure,
  selectRejectOption,
} from "./acp-client.ts";
import { availableCommand, managedAdapterBin } from "./adapter-bin.ts";
import { ACP_AGENT_CATALOG } from "./catalog.ts";
import {
  buildPortableHandoff,
  DEFAULT_HANDOFF_TOKEN_BUDGET,
  MAX_HANDOFF_TOKEN_BUDGET,
  MIN_HANDOFF_TOKEN_BUDGET,
  needsFreshThreadForCrashRecovery,
} from "./handoff.ts";
import { BUILTIN_ACP_PROFILES, getBuiltinProfile, sliceSuffixSafe } from "./profiles.ts";
import type {
  AcpAgentRecord,
  AcpCheckResult,
  AcpDetectEntry,
  AcpFailureState,
  AcpHandoffState,
  AcpInstallFailure,
  AcpInstallProgress,
  AcpOptionsResult,
  AcpPermissionTier,
  AcpProfileKind,
  AcpProtocolDialect,
  AcpSessionState,
  AcpUsageSummary,
} from "./types.ts";

export const EXECUTOR_KIND = "ext.acp";
const IDLE_CLOSE_MS = 5 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const SETTING_DEFAULT_TIER = "ext.acp.defaultPermissionTier";
const SETTING_HANDOFF_BUDGET = "ext.acp.handoffTokenBudget";

const SENSITIVE_PATH_SEGMENT_RE =
  /(?:^|[\\/])(?:\.env(?:\.|$|[\\/])|\.git(?=$|[\\/])|\.git(?:config|modules)(?=$|[\\/])|\.sokami(?=$|[\\/])|\.agents(?=$|[\\/])|\.claude(?=$|[\\/])|\.codex(?=$|[\\/])|\.mcp\.json(?=$|[\\/])|\.ssh(?=$|[\\/])|\.aws(?=$|[\\/])|\.gnupg(?=$|[\\/])|\.npmrc(?=$|[\\/])|\.pypirc(?=$|[\\/])|\.netrc(?=$|[\\/])|authorized_keys(?=$|[\\/])|known_hosts(?=$|[\\/])|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$|[\\/])|sokami\.db(?:$|-|[\\/])|[^\\/]+\.(?:pem|key|p12|pfx)(?=$|[\\/]))/i;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const COLON_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const MAX_EXTERNAL_CHOICE_ID_LEN = 128;
const SHELL_LIKE_KINDS = new Set(["shell", "execute", "exec", "command", "bash", "powershell", "terminal", "run"]);

type AcpHostContext = SokamiHostContext;
type ActivityHandleLike = SokamiActivityHandle;
type MessageHandleLike = SokamiMessageHandle;
type TurnRunContextLike = SokamiTurnRunContext;

interface ThreadRow {
  sessionId: string;
  agentId: string;
  nativeThreadId: string | null;
  cwd: string;
  dialect: AcpProtocolDialect;
  handoffState: AcpHandoffState;
  permissionTier: AcpPermissionTier | null;
  lastSyncedTurnId: string | null;
  lastUsedAt: number;
}

interface PooledClient {
  readonly key: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentRevision: string;
  readonly cwd: string;
  readonly client: AcpClient;
  readonly loadedThreadIds: Set<string>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
}

interface RunningInstall {
  readonly installId: string;
  readonly done: Promise<void>;
  readonly profile: Exclude<AcpProfileKind, "custom">;
  cancel(): void;
}

const AcpErrorCode = {
  notFound: "acp.agent_not_found",
  disabled: "acp.agent_disabled",
  busy: "acp.agent_busy",
  sessionNotFound: "acp.session_not_found",
  conflict: "acp.revision_conflict",
  installRunning: "acp.install_running",
  installNotFound: "acp.install_not_found",
} as const;

const MIGRATION_0001 = {
  version: 1,
  sql: `
CREATE TABLE IF NOT EXISTS ext_acp__agent (
  id TEXT PRIMARY KEY,
  profile TEXT NOT NULL CHECK (profile IN ('codex', 'claude', 'custom')),
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  env_json TEXT NOT NULL DEFAULT '{}',
  model TEXT,
  mode TEXT,
  default_permission_tier TEXT NOT NULL DEFAULT 'ask' CHECK (default_permission_tier IN ('ask', 'auto_workspace', 'auto_all')),
  enabled INTEGER NOT NULL DEFAULT 1,
  revision TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ext_acp__thread (
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  native_thread_id TEXT,
  cwd TEXT NOT NULL,
  dialect TEXT NOT NULL DEFAULT 'v1' CHECK (dialect IN ('v1', 'v2')),
  handoff_state TEXT NOT NULL DEFAULT 'pending' CHECK (handoff_state IN ('pending', 'inline', 'delivered')),
  permission_tier TEXT CHECK (permission_tier IS NULL OR permission_tier IN ('ask', 'auto_workspace', 'auto_all')),
  last_synced_turn_id TEXT,
  last_used_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id)
);
`,
};

const profileSchema = z.enum(["codex", "claude", "custom"]);
const builtinProfileSchema = z.enum(["codex", "claude"]);
const permissionTierSchema = z.enum(["ask", "auto_workspace", "auto_all"]);
const envKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "invalid env var name");
const envMapSchema = z
  .record(envKeySchema, z.string().max(16_384))
  .refine((obj) => Object.keys(obj).length <= 64, "too many environment variables");

const createAgentSchema = z.strictObject({
  profile: profileSchema,
  name: z.string().trim().min(1).max(80),
  command: z.string().trim().min(1).max(512),
  args: z.array(z.string().max(1024)).max(64).default([]),
  env: envMapSchema.default({}),
  model: z.string().trim().min(1).max(160).nullable().optional(),
  mode: z.string().trim().min(1).max(80).nullable().optional(),
  defaultPermissionTier: permissionTierSchema.optional(),
  enabled: z.boolean().optional(),
});

const updateAgentSchema = z.strictObject({
  id: z.string().min(1).max(128),
  revision: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(80).optional(),
  command: z.string().trim().min(1).max(512).optional(),
  args: z.array(z.string().max(1024)).max(64).optional(),
  env: envMapSchema.optional(),
  model: z.string().trim().min(1).max(160).nullable().optional(),
  mode: z.string().trim().min(1).max(80).nullable().optional(),
  defaultPermissionTier: permissionTierSchema.optional(),
  enabled: z.boolean().optional(),
});

const agentIdSchema = z.strictObject({
  id: z.string().min(1).max(128),
});

const checkSchema = z.strictObject({
  id: z.string().min(1).max(128).optional(),
  command: z.string().trim().min(1).max(512).optional(),
  args: z.array(z.string().max(1024)).max(64).optional(),
  env: envMapSchema.optional(),
  cwd: z.string().min(1).max(1024).optional(),
});

const optionsSchema = z.strictObject({
  id: z.string().min(1).max(128),
  cwd: z.string().min(1).max(1024).optional(),
});

const installAdapterSchema = z.strictObject({
  profile: builtinProfileSchema,
});

const cancelInstallSchema = z.strictObject({
  installId: z.string().min(1).max(128),
});

const sessionStateSchema = z.strictObject({
  sessionId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128).optional(),
});

const setSessionTierSchema = z.strictObject({
  sessionId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  permissionTier: permissionTierSchema,
});

const clearFailureSchema = z.strictObject({
  sessionId: z.string().min(1).max(128),
});

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseEnvRecord(raw: unknown): Record<string, string> {
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function decodeAgentRow(row: Record<string, unknown>): AcpAgentRecord {
  return {
    id: String(row.id),
    profile: (row.profile === "codex" || row.profile === "claude" ? row.profile : "custom") as AcpProfileKind,
    name: String(row.name),
    command: String(row.command),
    args: parseStringArray(row.args_json),
    env: parseEnvRecord(row.env_json),
    model: typeof row.model === "string" ? row.model : null,
    mode: typeof row.mode === "string" ? row.mode : null,
    defaultPermissionTier: (row.default_permission_tier === "auto_workspace" ||
    row.default_permission_tier === "auto_all"
      ? row.default_permission_tier
      : "ask") as AcpPermissionTier,
    enabled: Number(row.enabled) !== 0,
    revision: String(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function decodeThreadRow(row: Record<string, unknown>): ThreadRow {
  const tierRaw = row.permission_tier;
  return {
    sessionId: String(row.session_id),
    agentId: String(row.agent_id),
    nativeThreadId: typeof row.native_thread_id === "string" ? row.native_thread_id : null,
    cwd: String(row.cwd),
    dialect: row.dialect === "v2" ? "v2" : "v1",
    handoffState: row.handoff_state === "inline" || row.handoff_state === "delivered" ? row.handoff_state : "pending",
    permissionTier: tierRaw === "ask" || tierRaw === "auto_workspace" || tierRaw === "auto_all" ? tierRaw : null,
    lastSyncedTurnId: typeof row.last_synced_turn_id === "string" ? row.last_synced_turn_id : null,
    lastUsedAt: Number(row.last_used_at),
  };
}

function isSafeWorkspaceTargetPath(rawPath: string, absRoot: string): boolean {
  if (rawPath.trim() === "" || rawPath.includes("\0")) return false;
  let candidate = rawPath;
  if (URL_SCHEME_RE.test(candidate)) {
    if (!/^file:\/\//i.test(candidate)) return false;
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return false;
    }
  } else if (COLON_SCHEME_RE.test(candidate) && !WIN_DRIVE_ABS_RE.test(candidate)) {
    // Reject non-file URI schemes (`data:`, `git:`) and Windows drive-relative paths (`C:foo`).
    return false;
  }
  // Reject UNC paths (`\\host\share`, `//host/share`, `/\host/share`, `\/host/share`) and root-relative `\path`.
  if (/^[\\/]{2}/u.test(candidate) || candidate.startsWith("\\")) {
    return false;
  }
  const withoutDrive = WIN_DRIVE_ABS_RE.test(candidate) ? candidate.slice(2) : candidate;
  // Reject NTFS Alternate Data Streams (`file.txt:stream`) and embedded colons.
  if (withoutDrive.includes(":")) return false;
  // Reject Windows trailing dots/spaces normalization tricks (`.env.`, `.env `) and reserved DOS device names.
  for (const segment of withoutDrive.split(/[\\/]/)) {
    if (segment !== "" && segment !== "." && segment !== "..") {
      if (/[. ]$/.test(segment) || WINDOWS_RESERVED_DEVICE_RE.test(segment)) {
        return false;
      }
    }
  }
  if (SENSITIVE_PATH_SEGMENT_RE.test(candidate)) return false;
  const absTarget = resolve(absRoot, candidate);
  // Check lexical containment BEFORE canonicalization so `realpathSync.native` is never invoked on an out-of-root/UNC path.
  if (!isWithinPath(absTarget, absRoot, { canonicalize: false })) return false;
  if (!isWithinPath(absTarget, absRoot, { canonicalize: true })) return false;
  const canonTarget = canonicalPathKey(absTarget);
  if (canonTarget === "" || SENSITIVE_PATH_SEGMENT_RE.test(canonTarget)) return false;
  return true;
}

/** Formats user text together with inline pastes, file/image notes, and extra contexts (keeping leading `/cmd` intact). */
export function formatUserInputForAcp(input: TurnRunContextLike["input"]): string {
  const parts: string[] = [];
  if (input.text !== "") {
    parts.push(input.text);
  }
  for (const att of input.attachments ?? []) {
    const label = att.filename !== null && att.filename.trim() !== "" ? ` (${att.filename})` : "";
    if (att.kind === "paste") {
      if (att.inlineText !== undefined && att.inlineText !== "") {
        parts.push(`[Pasted text${label}]:\n${att.inlineText}`);
      } else {
        parts.push(
          `[Attached paste${label} (${att.sizeBytes} bytes, resource ${att.resourceId}; full body stored outside ACP text prompt)]`,
        );
      }
    } else if (att.kind === "file") {
      parts.push(`[Attached file${label} (${att.mimeType}, ${att.sizeBytes} bytes, resource ${att.resourceId})]`);
    } else {
      parts.push(
        `[Attached image${label} (${att.mimeType}, ${att.sizeBytes} bytes) — omitted because ACP text transport does not forward inline image bytes]`,
      );
    }
  }
  for (const ctxEntry of input.extraContexts ?? []) {
    if (ctxEntry.text.trim() !== "") {
      parts.push(`[Context (${ctxEntry.source})]:\n${ctxEntry.text}`);
    }
  }
  return parts.join("\n\n");
}

function buildSurrogatePermissionChoices(options: AcpPermissionRequest["options"]): {
  choices: Array<{ id: string; label: string; kind: "allow" | "allow_always" | "reject" }>;
  choiceToOptionId: Map<string, string>;
} {
  const choices: Array<{ id: string; label: string; kind: "allow" | "allow_always" | "reject" }> = [];
  const choiceToOptionId = new Map<string, string>();
  let seq = 0;
  for (const opt of options) {
    const trimmed = opt.id.trim();
    let choiceId: string;
    if (trimmed !== "" && trimmed.length <= MAX_EXTERNAL_CHOICE_ID_LEN && !choiceToOptionId.has(trimmed)) {
      choiceId = trimmed;
    } else {
      do {
        choiceId = `opt_${seq++}`;
      } while (choiceToOptionId.has(choiceId));
    }
    choiceToOptionId.set(choiceId, opt.id);
    choices.push({ id: choiceId, label: opt.label, kind: opt.kind });
  }
  return { choices, choiceToOptionId };
}

/** Evaluates whether `auto_workspace` / `auto_all` can safely auto-select an allow option without prompting. */
export function evaluatePermissionTierAutoReply(
  tier: AcpPermissionTier,
  req: AcpPermissionRequest,
  cwd: string,
): AcpPermissionReply | null {
  if (tier === "auto_all") {
    const allowAny =
      req.options.find((opt) => opt.kind === "allow") ?? req.options.find((opt) => opt.kind === "allow_always");
    return allowAny !== undefined ? { outcome: "selected", optionId: allowAny.id } : null;
  }
  if (tier !== "auto_workspace") {
    return null;
  }
  // `auto_workspace` strictly requires a single-use `"allow"` option — NEVER escalate to `"allow_always"`.
  const allowOnce = req.options.find((opt) => opt.kind === "allow");
  if (allowOnce === undefined) return null;

  // `auto_workspace` NEVER auto-approves shell/command execution or missing/sensitive/outside-workspace paths.
  if (req.command !== undefined && req.command.trim() !== "") return null;
  const kindLower = req.kind.toLowerCase();
  if (SHELL_LIKE_KINDS.has(kindLower)) return null;

  const isReadOrEdit =
    kindLower === "read" ||
    kindLower === "search" ||
    kindLower === "list" ||
    kindLower === "glob" ||
    kindLower === "grep" ||
    kindLower === "edit" ||
    kindLower === "write" ||
    kindLower === "patch" ||
    kindLower === "file";
  if (!isReadOrEdit) return null;

  if (req.paths === undefined || req.paths.length === 0) {
    return null;
  }
  const absRoot = resolve(cwd);
  for (const rawPath of req.paths) {
    if (!isSafeWorkspaceTargetPath(rawPath, absRoot)) return null;
  }
  return { outcome: "selected", optionId: allowOnce.id };
}

const ENV_SECRET_REF_RE = /^\$\{secret:(crd_[A-Za-z0-9_-]+)\}$/;
const ENV_SECRET_MASK = "••••••••";

function extractSecretCredId(value: string): string | null {
  const m = ENV_SECRET_REF_RE.exec(value);
  return m !== null && m[1] !== undefined ? m[1] : null;
}

function maskEnvForRpc(env: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    out[k] = v === "" ? "" : ENV_SECRET_MASK;
  }
  return out;
}

function sanitizeAgentForRpc(agent: AcpAgentRecord): AcpAgentRecord {
  return { ...agent, env: maskEnvForRpc(agent.env) };
}

export const name = "acp";
export const inject = ["storage", "rpc", "sessions", "permissions", "credentials", "settings", "platform"] as const;
export const Config = z.strictObject({});

/** Cordis Host entry for `@sokami/ext-acp`. All registrations are cleaned up on unload/HMR. */
export function apply(ctx: AcpHostContext): void {
  ctx.storage.migrate("ext.acp", [MIGRATION_0001]);

  ctx.settings.declare(SETTING_DEFAULT_TIER, {
    schema: permissionTierSchema,
    default: "ask" satisfies AcpPermissionTier,
  });
  ctx.settings.declare(SETTING_HANDOFF_BUDGET, {
    schema: z.number().int().min(MIN_HANDOFF_TOKEN_BUDGET).max(MAX_HANDOFF_TOKEN_BUDGET),
    default: DEFAULT_HANDOFF_TOKEN_BUDGET,
  });

  const adaptersRoot = join(ctx.platform.paths().data, "ext", "acp", "adapters");

  const stmtListAgents = ctx.storage.prepare("SELECT * FROM ext_acp__agent ORDER BY created_at ASC, id ASC");
  const stmtGetAgent = ctx.storage.prepare("SELECT * FROM ext_acp__agent WHERE id = ?");
  const stmtInsertAgent = ctx.storage.prepare(
    "INSERT INTO ext_acp__agent (id, profile, name, command, args_json, env_json, model, mode, default_permission_tier, enabled, revision, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtUpdateAgent = ctx.storage.prepare(
    "UPDATE ext_acp__agent SET name = ?, command = ?, args_json = ?, env_json = ?, model = ?, mode = ?, default_permission_tier = ?, enabled = ?, revision = ?, updated_at = ? " +
      "WHERE id = ? AND revision = ?",
  );
  const stmtDeleteAgent = ctx.storage.prepare("DELETE FROM ext_acp__agent WHERE id = ?");
  const stmtDeleteThreadsByAgent = ctx.storage.prepare("DELETE FROM ext_acp__thread WHERE agent_id = ?");
  const stmtDeleteThreadsBySession = ctx.storage.prepare("DELETE FROM ext_acp__thread WHERE session_id = ?");
  const stmtGetThread = ctx.storage.prepare("SELECT * FROM ext_acp__thread WHERE session_id = ? AND agent_id = ?");
  const stmtUpsertThreadRuntime = ctx.storage.prepare(
    "INSERT INTO ext_acp__thread (session_id, agent_id, native_thread_id, cwd, dialect, handoff_state, permission_tier, last_synced_turn_id, last_used_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?) " +
      "ON CONFLICT (session_id, agent_id) DO UPDATE SET native_thread_id = excluded.native_thread_id, cwd = excluded.cwd, " +
      "dialect = excluded.dialect, handoff_state = excluded.handoff_state, last_synced_turn_id = excluded.last_synced_turn_id, " +
      "last_used_at = excluded.last_used_at",
  );
  const stmtUpsertThreadTier = ctx.storage.prepare(
    "INSERT INTO ext_acp__thread (session_id, agent_id, native_thread_id, cwd, dialect, handoff_state, permission_tier, last_synced_turn_id, last_used_at) " +
      "VALUES (?, ?, NULL, '', 'v1', 'pending', ?, NULL, ?) " +
      "ON CONFLICT (session_id, agent_id) DO UPDATE SET permission_tier = excluded.permission_tier, last_used_at = excluded.last_used_at",
  );
  const stmtUpdateThreadDelivered = ctx.storage.prepare(
    "UPDATE ext_acp__thread SET handoff_state = ?, last_synced_turn_id = ?, last_used_at = ? WHERE session_id = ? AND agent_id = ?",
  );

  let disposed = false;
  const pool = new Map<string, PooledClient>();
  const probeClients = new Set<AcpClient>();
  const lastFailures = new Map<string, AcpFailureState>();
  const runningInstalls = new Map<string, RunningInstall>();
  const deferredThreadTurns = new Map<string, Set<string>>();

  // P2-11: Expose running ACP adapter installs on the Host Activity Bus so shutdown/tray warn the user.
  const disposeInstallActivity = ctx.platform.registerActivityProvider?.("acp-installs", () => {
    if (runningInstalls.size === 0) return {};
    return {
      pluginInstalls: runningInstalls.size,
      items: [...runningInstalls.values()].map((entry) => ({
        kind: "plugin_install" as const,
        label: `ACP adapter: ${entry.profile}`,
      })),
    };
  });
  ctx.effect(() => () => {
    disposeInstallActivity?.();
  });

  const poolKey = (sessionId: string, agentId: string): string => `${sessionId}:${agentId}`;
  const threadKey = (sessionId: string, agentId: string, nativeThreadId: string): string =>
    `${sessionId}:${agentId}:${nativeThreadId}`;

  const clearDeferredForPrefix = (prefix: string): void => {
    for (const key of deferredThreadTurns.keys()) {
      if (key.startsWith(prefix)) deferredThreadTurns.delete(key);
    }
  };

  const safeNotify = (name: string, payload: unknown): void => {
    if (disposed) return;
    // ACP extension RPC/notifications (incl. plaintext `env_json` in `agentsChanged`) are strictly local-only.
    if (ctx.rpc.notifyOrigin !== undefined) {
      ctx.rpc.notifyOrigin("local", name, payload);
    } else {
      ctx.rpc.notify(name, payload);
    }
  };

  const getGlobalDefaultTier = (): AcpPermissionTier => {
    const raw = ctx.settings.get(SETTING_DEFAULT_TIER);
    return raw === "auto_workspace" || raw === "auto_all" ? raw : "ask";
  };

  const getHandoffBudget = (): number => {
    const raw = ctx.settings.get(SETTING_HANDOFF_BUDGET);
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return Math.max(MIN_HANDOFF_TOKEN_BUDGET, Math.min(MAX_HANDOFF_TOKEN_BUDGET, Math.floor(raw)));
    }
    return DEFAULT_HANDOFF_TOKEN_BUDGET;
  };

  const listAgentsRaw = (): AcpAgentRecord[] => stmtListAgents.all().map((row) => decodeAgentRow(row));
  const listAgents = (): AcpAgentRecord[] => listAgentsRaw().map(sanitizeAgentForRpc);

  const getAgent = (id: string): AcpAgentRecord | null => {
    const row = stmtGetAgent.get(id);
    return row === undefined ? null : decodeAgentRow(row);
  };

  const requireAgent = (id: string): AcpAgentRecord => {
    const agent = getAgent(id);
    if (agent === null) {
      throw new SokamiError(AcpErrorCode.notFound, `ACP agent "${id}" not found.`, { details: { id } });
    }
    return agent;
  };

  const deleteCredentialsSafe = async (ids: readonly string[]): Promise<void> => {
    if (ids.length === 0 || ctx.credentials === undefined) return;
    for (const credId of ids) {
      try {
        await ctx.credentials.delete(credId);
      } catch {
        ctx.logger.warn("ACP env credential could not be deleted", { credId });
      }
    }
  };

  /**
   * Encrypts every non-empty ACP agent env var into `ctx.credentials` and stores only `${secret:crd_...}`
   * references in `ext_acp__agent.env_json` so no API keys/tokens ever rest in plaintext SQLite (F-P1-59).
   */
  const persistEnvSecrets = async (
    nextEnv: Readonly<Record<string, string>>,
    prevStored: Readonly<Record<string, string>> = {},
  ): Promise<{
    readonly stored: Record<string, string>;
    readonly createdIds: string[];
    readonly obsoleteIds: string[];
  }> => {
    const stored: Record<string, string> = {};
    const createdIds: string[] = [];
    const keptIds = new Set<string>();
    const entries = Object.entries(nextEnv);
    const creds = ctx.credentials;
    if (entries.some(([, v]) => v !== "") && creds === undefined) {
      throw new SokamiError("acp.credentials_unavailable", "Encrypted credential store is unavailable.");
    }
    try {
      for (const [key, rawValue] of entries) {
        if (rawValue === "") {
          stored[key] = "";
          continue;
        }
        const prevVal = prevStored[key];
        const prevCredId = prevVal !== undefined ? extractSecretCredId(prevVal) : null;
        // Preserve existing encrypted secret when UI submits the untouched mask sentinel or matching secret ref.
        if (prevVal !== undefined && prevCredId !== null && (rawValue === ENV_SECRET_MASK || rawValue === prevVal)) {
          stored[key] = prevVal;
          keptIds.add(prevCredId);
          continue;
        }
        const existingRef = extractSecretCredId(rawValue);
        if (existingRef !== null && prevCredId === existingRef) {
          stored[key] = rawValue;
          keptIds.add(existingRef);
          continue;
        }
        if (creds === undefined) {
          throw new SokamiError("acp.credentials_unavailable", "Encrypted credential store is unavailable.");
        }
        const credId = newId("crd");
        await creds.set(credId, rawValue);
        createdIds.push(credId);
        stored[key] = `\${secret:${credId}}`;
      }
    } catch (error) {
      await deleteCredentialsSafe(createdIds);
      throw error;
    }
    const obsoleteIds: string[] = [];
    for (const prevVal of Object.values(prevStored)) {
      const id = extractSecretCredId(prevVal);
      if (id !== null && !keptIds.has(id)) obsoleteIds.push(id);
    }
    return { stored, createdIds, obsoleteIds };
  };

  /** Decrypts `${secret:crd_...}` references in memory solely for spawning the child process. */
  const resolveAgentEnv = async (agent: AcpAgentRecord): Promise<Record<string, string>> => {
    const resolved: Record<string, string> = {};
    let hasLegacyPlaintext = false;
    for (const [key, value] of Object.entries(agent.env)) {
      const credId = extractSecretCredId(value);
      if (credId !== null) {
        if (ctx.credentials === undefined) {
          throw new SokamiError("acp.credentials_unavailable", "Encrypted credential store is unavailable.");
        }
        resolved[key] = await ctx.credentials.get(credId);
      } else {
        resolved[key] = value;
        if (value !== "") hasLegacyPlaintext = true;
      }
    }
    // Transparently migrate any pre-existing plaintext row into `ctx.credentials`.
    if (hasLegacyPlaintext && ctx.credentials !== undefined && !disposed) {
      try {
        const migrated = await persistEnvSecrets(resolved, agent.env);
        stmtUpdateAgent.run(
          agent.name,
          agent.command,
          JSON.stringify(agent.args),
          JSON.stringify(migrated.stored),
          agent.model,
          agent.mode,
          agent.defaultPermissionTier,
          agent.enabled ? 1 : 0,
          agent.revision,
          Date.now(),
          agent.id,
          agent.revision,
        );
      } catch {
        ctx.logger.warn("Legacy ACP plaintext env migration deferred", { agentId: agent.id });
      }
    }
    return resolved;
  };

  // Best-effort boot migration for any legacy plaintext `ext_acp__agent.env_json` rows.
  if (ctx.credentials !== undefined) {
    void (async () => {
      for (const agent of listAgentsRaw()) {
        if (disposed) break;
        const needsMigration = Object.values(agent.env).some((v) => v !== "" && extractSecretCredId(v) === null);
        if (needsMigration) {
          await resolveAgentEnv(agent).catch(() => {});
        }
      }
    })();
  }

  const notifyAgentsChanged = (): void => {
    safeNotify("ext/acp/agentsChanged", { agents: listAgents() });
  };

  const closePooledEntry = async (entry: PooledClient): Promise<void> => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (pool.get(entry.key) === entry) {
      pool.delete(entry.key);
    }
    await entry.client.close().catch(() => {});
  };

  const scheduleIdleClose = (entry: PooledClient): void => {
    if (disposed) {
      void closePooledEntry(entry);
      return;
    }
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!disposed && !entry.busy && pool.get(entry.key) === entry) {
        ctx.logger.info("closing idle ACP child process", {
          sessionId: entry.sessionId,
          agentId: entry.agentId,
        });
        void closePooledEntry(entry);
      }
    }, IDLE_CLOSE_MS);
    entry.idleTimer.unref?.();
  };

  const closePoolForSession = async (sessionId: string): Promise<void> => {
    const matches = [...pool.values()].filter((e) => e.sessionId === sessionId);
    await Promise.allSettled(matches.map((e) => closePooledEntry(e)));
  };

  const closeIdlePoolForAgent = async (agentId: string): Promise<void> => {
    const matches = [...pool.values()].filter((e) => e.agentId === agentId && !e.busy);
    await Promise.allSettled(matches.map((e) => closePooledEntry(e)));
  };

  const initializingPool = new Map<string, { readonly agentId: string; readonly promise: Promise<PooledClient> }>();

  const hasBusyPoolForAgent = (agentId: string): boolean => {
    for (const pending of initializingPool.values()) {
      if (pending.agentId === agentId) return true;
    }
    for (const entry of pool.values()) {
      if (entry.agentId === agentId && entry.busy) return true;
    }
    return false;
  };

  const acquireClient = async (sessionId: string, agent: AcpAgentRecord, cwd: string): Promise<PooledClient> => {
    if (disposed) {
      throw new Error("ACP plugin is unloading.");
    }
    const key = poolKey(sessionId, agent.id);
    // Serialize concurrent initializations for the same `(sessionId, agentId)` so no orphan child process leaks.
    const inflight = initializingPool.get(key);
    if (inflight !== undefined) {
      await inflight.promise.catch(() => {});
      if (disposed) {
        throw new Error("ACP plugin is unloading.");
      }
    }
    const existing = pool.get(key);
    if (existing?.client.isAlive && existing.agentRevision === agent.revision && existing.cwd === cwd) {
      if (existing.idleTimer !== null) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      existing.busy = true;
      return existing;
    }
    if (existing !== undefined) {
      await closePooledEntry(existing);
    }
    const initPromise = (async (): Promise<PooledClient> => {
      if (!existsSync(cwd)) {
        mkdirSync(cwd, { recursive: true });
      }
      const resolvedEnv = await resolveAgentEnv(agent);
      const client = AcpClient.spawn({
        command: agent.command,
        args: agent.args,
        cwd,
        env: resolvedEnv,
        clientName: "sokami",
        clientVersion: "0.1.0",
        logger: ctx.logger,
      });
      try {
        await client.initialize(15_000);
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
      if (disposed) {
        await client.close().catch(() => {});
        throw new Error("ACP plugin unloaded during client initialization.");
      }
      const entry: PooledClient = {
        key,
        sessionId,
        agentId: agent.id,
        agentRevision: agent.revision,
        cwd,
        client,
        loadedThreadIds: new Set<string>(),
        idleTimer: null,
        busy: true,
      };
      pool.set(key, entry);
      return entry;
    })();
    initializingPool.set(key, { agentId: agent.id, promise: initPromise });
    try {
      return await initPromise;
    } finally {
      if (initializingPool.get(key)?.promise === initPromise) {
        initializingPool.delete(key);
      }
    }
  };

  const detectProfiles = (): AcpDetectEntry[] =>
    BUILTIN_ACP_PROFILES.map((meta) => {
      const cliPath = availableCommand(findExecutableOnPath(meta.cliCommand));
      const adapterPath = availableCommand(findExecutableOnPath(meta.adapterBin));
      const managedAdapterPath = managedAdapterBin(adaptersRoot, meta);
      return {
        profile: meta.profile,
        displayName: meta.displayName,
        cliCommand: meta.cliCommand,
        cliPath,
        adapterPackage: meta.adapterPackage,
        adapterCommand: meta.adapterBin,
        adapterPath,
        managedAdapterPath,
        effectiveCommand: adapterPath ?? managedAdapterPath,
        installHint: meta.installHint,
      };
    });

  const getThread = (sessionId: string, agentId: string): ThreadRow | null => {
    const row = stmtGetThread.get(sessionId, agentId);
    return row === undefined ? null : decodeThreadRow(row);
  };

  const resolveEffectiveTier = (sessionId: string, agent: AcpAgentRecord): AcpPermissionTier => {
    const thread = getThread(sessionId, agent.id);
    const requested: AcpPermissionTier =
      thread?.permissionTier ?? agent.defaultPermissionTier ?? getGlobalDefaultTier();
    // P1-13: Monotonically clamp ACP permission tier against the session's live permission ceiling (`ctx.permissions.getMode`).
    const mode = ctx.permissions.getMode?.(sessionId);
    if (mode === "plan" || mode === "ask") {
      return "ask";
    }
    if ((mode === "workspace_auto" || mode === "auto_review") && requested === "auto_all") {
      return "auto_workspace";
    }
    return requested;
  };

  // Register `TurnExecutor` (`kind: "ext.acp"`).
  ctx.sessions.registerTurnExecutor({
    kind: EXECUTOR_KIND,
    validate(ref) {
      const agent = requireAgent(ref.id);
      if (!agent.enabled) {
        throw new SokamiError(AcpErrorCode.disabled, `ACP agent "${agent.name}" is disabled.`, {
          details: { id: agent.id },
        });
      }
    },
    async runTurn(runCtx) {
      const agent = requireAgent(runCtx.executor.id);
      if (!agent.enabled) {
        return { status: "failed", error: `ACP agent "${agent.name}" is disabled.` };
      }
      // Clear any previous failure notice for this session once a new turn begins.
      if (lastFailures.delete(runCtx.sessionId)) {
        safeNotify("ext/acp/failureCleared", { sessionId: runCtx.sessionId });
      }

      const existingThread = getThread(runCtx.sessionId, agent.id);
      let pooled: PooledClient | null = null;
      const msgState: { handle: MessageHandleLike | null } = { handle: null };
      let latestUsage: AcpUsageSummary | undefined;
      const activities = new Map<string, ActivityHandleLike>();

      try {
        pooled = await acquireClient(runCtx.sessionId, agent, runCtx.cwd);
        const client = pooled.client;
        const dialect = client.dialect;
        const userMessageText = formatUserInputForAcp(runCtx.input);
        const prior = runCtx.priorTranscript();

        // Determine whether we can safely resume an existing native ACP thread or must create a fresh one.
        const mustResetForCrash = needsFreshThreadForCrashRecovery(existingThread?.handoffState);
        const cwdChanged = existingThread !== null && existingThread.cwd !== runCtx.cwd;
        let lastSyncedIdx = -1;
        if (existingThread?.lastSyncedTurnId !== null && existingThread?.lastSyncedTurnId !== undefined) {
          for (let i = prior.length - 1; i >= 0; i -= 1) {
            if (prior[i]?.turnId === existingThread.lastSyncedTurnId) {
              lastSyncedIdx = i;
              break;
            }
          }
        }
        // Reset thread if compaction / clearContext / rewind removed the last synced turn from the active transcript.
        const historyTruncated =
          existingThread?.handoffState === "delivered" &&
          existingThread.lastSyncedTurnId !== null &&
          prior.length > 0 &&
          lastSyncedIdx === -1;

        let nativeThreadId: string | null =
          !mustResetForCrash && !cwdChanged && !historyTruncated && existingThread?.nativeThreadId !== null
            ? (existingThread?.nativeThreadId ?? null)
            : null;
        let handoffState: AcpHandoffState =
          nativeThreadId !== null && existingThread !== null ? existingThread.handoffState : "pending";
        let baseSyncedTurnId: string | null =
          nativeThreadId !== null && existingThread !== null ? existingThread.lastSyncedTurnId : null;

        if (nativeThreadId !== null && !pooled.loadedThreadIds.has(nativeThreadId)) {
          const canResume =
            dialect === "v2"
              ? client.info?.supportsResume === true
              : client.info?.supportsResume === true || client.info?.supportsLoad === true;
          if (!canResume) {
            nativeThreadId = null;
            handoffState = "pending";
            baseSyncedTurnId = null;
          } else {
            try {
              await client.resumeSession(nativeThreadId, runCtx.cwd);
              pooled.loadedThreadIds.add(nativeThreadId);
            } catch (resumeErr) {
              // Hard failures (auth, billing, rate-limit, invalid params) must surface directly
              // instead of silently wiping and recreating the user's native thread (`acpx` best practice).
              if (isHardReconnectFailure(resumeErr)) {
                throw resumeErr;
              }
              ctx.logger.warn("ACP session resume failed; starting fresh thread with portable handoff", {
                sessionId: runCtx.sessionId,
                agentId: agent.id,
                error: resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
              });
              nativeThreadId = null;
              handoffState = "pending";
              baseSyncedTurnId = null;
            }
          }
        }

        let createdFreshThread = false;
        if (nativeThreadId === null) {
          const created = await client.createSession(runCtx.cwd);
          nativeThreadId = created.sessionId;
          pooled.loadedThreadIds.add(nativeThreadId);
          createdFreshThread = true;
          handoffState = "pending";
          baseSyncedTurnId = null;
          clearDeferredForPrefix(`${runCtx.sessionId}:${agent.id}:`);
          if (agent.mode !== null && agent.mode !== "") {
            await client.setMode(nativeThreadId, agent.mode).catch((err: unknown) => {
              ctx.logger.warn("failed to apply ACP agent mode", { agentId: agent.id, mode: agent.mode, error: err });
            });
          }
          if (agent.model !== null && agent.model !== "") {
            await client.setModel(nativeThreadId, agent.model).catch((err: unknown) => {
              ctx.logger.warn("failed to apply ACP agent model", { agentId: agent.id, model: agent.model, error: err });
            });
          }
        }

        const currentThreadKey = threadKey(runCtx.sessionId, agent.id, nativeThreadId);
        const alreadyOnThreadTurns = createdFreshThread ? undefined : deferredThreadTurns.get(currentThreadKey);
        const toPortable = (entries: typeof prior) =>
          entries
            .filter((m) => m.turnId === undefined || !alreadyOnThreadTurns?.has(m.turnId))
            .map((m) => ({
              role: m.role,
              text: m.text,
              ...(m.executor?.name !== undefined
                ? { executorName: m.executor.name }
                : m.executor !== undefined
                  ? { executorName: m.executor.kind }
                  : {}),
            }));

        // Compute budgeted intact-message portable handoff (full when `"pending"`, delta when intervening turns exist).
        let finalPrompt = userMessageText;
        let handoffUsed = false;
        let handoffDeferred = false;
        let handoffIncluded = 0;
        let handoffSummary: string | undefined;

        if (handoffState === "pending") {
          const built = buildPortableHandoff({
            messages: toPortable(prior),
            newUserMessage: userMessageText,
            budgetTokens: getHandoffBudget(),
            mode: "initial",
          });
          finalPrompt = built.prompt;
          handoffUsed = built.handoffUsed;
          handoffDeferred = built.deferred;
          handoffIncluded = built.includedCount;
          handoffSummary = built.summary;
        } else if (handoffState === "delivered" && lastSyncedIdx >= 0 && lastSyncedIdx < prior.length - 1) {
          const intervening = toPortable(prior.slice(lastSyncedIdx + 1));
          if (intervening.length > 0) {
            const built = buildPortableHandoff({
              messages: intervening,
              newUserMessage: userMessageText,
              budgetTokens: getHandoffBudget(),
              mode: "delta",
            });
            finalPrompt = built.prompt;
            handoffUsed = built.handoffUsed;
            handoffDeferred = built.deferred;
            handoffIncluded = built.includedCount;
            handoffSummary = built.summary;
          }
        }

        // Persist 3-state transition to `"inline"` BEFORE dispatching prompt (including steady-state Turn >= 2)
        // so a mid-flight crash/cancel/failure always rebuilds a fresh native thread instead of duplicating via delta (F-P1-95).
        // Uses `stmtUpsertThreadRuntime` so mid-turn `setSessionPermissionTier` updates are never overwritten.
        const nextPrePromptState: AcpHandoffState = handoffDeferred ? handoffState : "inline";
        stmtUpsertThreadRuntime.run(
          runCtx.sessionId,
          agent.id,
          nativeThreadId,
          runCtx.cwd,
          dialect,
          nextPrePromptState,
          baseSyncedTurnId,
          Date.now(),
        );

        // Audit exact prompt dispatched to the external agent ("模型能看到的，一定有记录").
        runCtx.recordInput({
          prompt: finalPrompt,
          handoffUsed,
          ...(handoffUsed ? { handoffMessageCount: handoffIncluded } : {}),
          ...(handoffDeferred ? { handoffDeferred: true } : {}),
          nativeThreadId,
        });

        let handoffAttached = false;

        const ensureMessage = (): MessageHandleLike => {
          if (msgState.handle === null) {
            const summaryToAttach = !handoffAttached && handoffSummary !== undefined ? handoffSummary : undefined;
            if (summaryToAttach !== undefined) handoffAttached = true;
            msgState.handle = runCtx.startMessage(
              summaryToAttach === undefined ? undefined : { handoffSummary: summaryToAttach },
            );
          }
          return msgState.handle;
        };

        // If portable handoff (or over-budget omission warning) occurred, surface the banner immediately.
        if (handoffSummary !== undefined) {
          ensureMessage();
        }

        const handleUpdate = (update: AcpNormalizedUpdate): void => {
          switch (update.type) {
            case "message_chunk":
              ensureMessage().appendText(update.text);
              return;
            case "thought_chunk":
              ensureMessage().appendThinking(update.text);
              return;
            case "tool_call": {
              const existingAct = activities.get(update.toolCallId);
              if (existingAct !== undefined) {
                if (update.status !== "running") {
                  existingAct.complete({
                    status: update.status,
                    title: update.title,
                    ...(update.detail === undefined ? {} : { detail: update.detail }),
                    ...(update.output === undefined ? {} : { output: update.output }),
                    ...(update.diffs === undefined ? {} : { diffs: update.diffs }),
                  });
                  activities.delete(update.toolCallId);
                } else {
                  existingAct.update({
                    title: update.title,
                    ...(update.detail === undefined ? {} : { detail: update.detail }),
                    ...(update.output === undefined ? {} : { output: update.output }),
                    ...(update.diffs === undefined ? {} : { diffs: update.diffs }),
                    status: update.status,
                  });
                }
                return;
              }
              const handle = runCtx.startActivity({
                activityId: update.toolCallId,
                kind: update.kind,
                title: update.title,
                ...(update.detail !== undefined
                  ? { detail: update.detail }
                  : update.command !== undefined
                    ? { detail: update.command }
                    : {}),
              });
              activities.set(update.toolCallId, handle);
              if (update.output !== undefined || update.diffs !== undefined) {
                handle.update({
                  ...(update.output === undefined ? {} : { output: update.output }),
                  ...(update.diffs === undefined ? {} : { diffs: update.diffs }),
                });
              }
              if (update.status !== "running") {
                handle.complete({
                  status: update.status,
                  ...(update.output === undefined ? {} : { output: update.output }),
                  ...(update.diffs === undefined ? {} : { diffs: update.diffs }),
                });
                activities.delete(update.toolCallId);
              }
              return;
            }
            case "tool_call_update": {
              let handle = activities.get(update.toolCallId);
              if (handle === undefined) {
                handle = runCtx.startActivity({
                  activityId: update.toolCallId,
                  kind: "tool",
                  title: update.title ?? update.toolCallId,
                  ...(update.detail === undefined ? {} : { detail: update.detail }),
                });
                activities.set(update.toolCallId, handle);
              }
              const resolvedTitle = update.clearTitle ? update.toolCallId : update.title;
              const resolvedDetail = update.clearDetail ? "" : update.detail;
              const resolvedOutput = update.clearOutput ? "" : update.output;
              const resolvedDiffs = update.clearDiffs ? [] : update.diffs;
              if (update.status !== undefined && update.status !== "running") {
                handle.complete({
                  status: update.status,
                  ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
                  ...(resolvedDetail === undefined ? {} : { detail: resolvedDetail }),
                  ...(resolvedOutput === undefined ? {} : { output: resolvedOutput }),
                  ...(resolvedDiffs === undefined ? {} : { diffs: resolvedDiffs }),
                });
                activities.delete(update.toolCallId);
              } else {
                handle.update({
                  ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
                  ...(resolvedDetail === undefined ? {} : { detail: resolvedDetail }),
                  ...(resolvedOutput === undefined ? {} : { output: resolvedOutput }),
                  ...(update.appendOutput === undefined ? {} : { appendOutput: update.appendOutput }),
                  ...(resolvedDiffs === undefined ? {} : { diffs: resolvedDiffs }),
                  ...(update.status === undefined ? {} : { status: update.status }),
                });
              }
              return;
            }
            case "usage":
              latestUsage = { ...latestUsage, ...update.usage };
              return;
            case "notice":
              ensureMessage().appendThinking(`[Notice] ${update.text}\n`);
              return;
            case "state_update":
              if (update.usage !== undefined) latestUsage = { ...latestUsage, ...update.usage };
              return;
            case "mode_update":
            case "config_update":
              return;
          }
        };

        const promptResult = await client.prompt({
          sessionId: nativeThreadId,
          text: finalPrompt,
          signal: runCtx.signal,
          onUpdate: handleUpdate,
          onPermission: async (req, permSignal) => {
            // Re-read the active permission tier dynamically so mid-turn switches take effect immediately.
            const liveAgent = getAgent(agent.id) ?? agent;
            const liveTier = resolveEffectiveTier(runCtx.sessionId, liveAgent);
            const auto = evaluatePermissionTierAutoReply(liveTier, req, runCtx.cwd);
            if (auto !== null) return auto;
            const combined = AbortSignal.any([runCtx.signal, permSignal]);
            const isShell = req.command !== undefined || SHELL_LIKE_KINDS.has(req.kind.toLowerCase());
            const { choices, choiceToOptionId } = buildSurrogatePermissionChoices(req.options);
            const reply = await ctx.permissions.askExternal({
              sessionId: runCtx.sessionId,
              turnId: runCtx.turnId,
              toolName: req.toolName,
              title: req.title,
              ...(req.description === undefined ? {} : { description: req.description }),
              ...(req.command === undefined ? {} : { command: req.command }),
              ...(req.paths === undefined ? {} : { paths: req.paths }),
              riskLevel: isShell ? "high" : "medium",
              externalAgentName: liveAgent.name,
              choices,
              signal: combined,
            });
            if (reply.outcome !== "selected") {
              // On user/turn abort keep `cancelled`; otherwise decline gracefully via reject option (`codex-acp` fix).
              return combined.aborted ? { outcome: "cancelled" } : selectRejectOption(req.options);
            }
            const realOptionId = choiceToOptionId.get(reply.choiceId);
            return realOptionId !== undefined
              ? { outcome: "selected", optionId: realOptionId }
              : selectRejectOption(req.options);
          },
        });

        if (promptResult.dirty === true && pooled !== null) {
          await closePooledEntry(pooled);
          pooled = null;
        }

        const finalUsage =
          latestUsage === undefined && promptResult.usage === undefined
            ? undefined
            : { ...latestUsage, ...promptResult.usage };
        const aborted = runCtx.signal.aborted || promptResult.stopReason === "cancelled";
        const failed = !aborted && (promptResult.stopReason === "error" || promptResult.error !== undefined);

        // Close any lingering running activities honestly.
        for (const handle of activities.values()) {
          handle.complete({ status: aborted ? "interrupted" : failed ? "error" : "completed" });
        }
        activities.clear();

        if (aborted) {
          msgState.handle?.complete({
            outcome: "interrupted",
            ...(finalUsage === undefined ? {} : { usage: finalUsage }),
          });
          msgState.handle = null;
          // Leave `"inline"` intact if handoff was sent mid-flight so the next turn recovers with a fresh thread!
          return { status: "interrupted" };
        }

        if (failed) {
          const message = promptResult.error ?? `ACP agent stopped with error (${promptResult.stopReason}).`;
          ensureMessage().complete({
            outcome: "failed",
            error: message,
            ...(finalUsage === undefined ? {} : { usage: finalUsage }),
          });
          msgState.handle = null;
          const failure: AcpFailureState = {
            sessionId: runCtx.sessionId,
            turnId: runCtx.turnId,
            agentId: agent.id,
            agentName: agent.name,
            message,
            at: Date.now(),
          };
          lastFailures.set(runCtx.sessionId, failure);
          safeNotify("ext/acp/failure", { failure });
          return { status: "failed", error: message };
        }

        // Clean completion: mark handoff `"delivered"` (unless deferred on leading `/command`, which records dedupe ID).
        if (handoffDeferred) {
          let set = deferredThreadTurns.get(currentThreadKey);
          if (set === undefined) {
            set = new Set<string>();
            deferredThreadTurns.set(currentThreadKey, set);
          }
          set.add(runCtx.turnId);
        } else {
          deferredThreadTurns.delete(currentThreadKey);
          stmtUpdateThreadDelivered.run("delivered", runCtx.turnId, Date.now(), runCtx.sessionId, agent.id);
        }
        msgState.handle?.complete({
          outcome: "completed",
          ...(finalUsage === undefined ? {} : { usage: finalUsage }),
        });
        msgState.handle = null;
        return { status: "completed" };
      } catch (error: unknown) {
        const aborted = runCtx.signal.aborted;
        const message = error instanceof Error ? error.message : String(error);
        for (const handle of activities.values()) {
          handle.complete({ status: aborted ? "interrupted" : "error" });
        }
        activities.clear();
        if (msgState.handle !== null) {
          msgState.handle.complete({
            outcome: aborted ? "interrupted" : "failed",
            ...(aborted ? {} : { error: message }),
            ...(latestUsage === undefined ? {} : { usage: latestUsage }),
          });
          msgState.handle = null;
        }
        if (aborted) {
          if (pooled !== null) {
            await closePooledEntry(pooled);
            pooled = null;
          }
          return { status: "interrupted" };
        }
        if (pooled !== null && !pooled.client.isAlive) {
          await closePooledEntry(pooled);
          pooled = null;
        }
        const failure: AcpFailureState = {
          sessionId: runCtx.sessionId,
          turnId: runCtx.turnId,
          agentId: agent.id,
          agentName: agent.name,
          message,
          at: Date.now(),
        };
        lastFailures.set(runCtx.sessionId, failure);
        safeNotify("ext/acp/failure", { failure });
        return { status: "failed", error: message };
      } finally {
        if (pooled !== null) {
          pooled.busy = false;
          const latestAgent = disposed ? null : getAgent(agent.id);
          if (
            !disposed &&
            pooled.client.isAlive &&
            latestAgent !== null &&
            latestAgent.revision === pooled.agentRevision
          ) {
            scheduleIdleClose(pooled);
          } else {
            await closePooledEntry(pooled);
          }
        }
      }
    },
    async forget(sessionId) {
      lastFailures.delete(sessionId);
      clearDeferredForPrefix(`${sessionId}:`);
      await closePoolForSession(sessionId);
      stmtDeleteThreadsBySession.run(sessionId);
    },
  });

  // Register `ext/acp/*` RPC endpoints.
  ctx.rpc.method("ext/acp/list", {
    params: z.strictObject({}),
    handler: () => ({ agents: listAgents() }),
  });

  ctx.rpc.method("ext/acp/catalog", {
    params: z.strictObject({}),
    handler: () => ({ presets: ACP_AGENT_CATALOG }),
  });

  ctx.rpc.method("ext/acp/create", {
    params: createAgentSchema,
    handler: async (params: z.output<typeof createAgentSchema>) => {
      const now = Date.now();
      const id = newId("agt", now);
      const revision = randomUUID();
      const tier: AcpPermissionTier = params.defaultPermissionTier ?? getGlobalDefaultTier();
      const enabled = params.enabled ?? true;
      const { stored, createdIds } = await persistEnvSecrets(params.env);
      try {
        stmtInsertAgent.run(
          id,
          params.profile,
          params.name,
          params.command,
          JSON.stringify(params.args),
          JSON.stringify(stored),
          params.model ?? null,
          params.mode ?? null,
          tier,
          enabled ? 1 : 0,
          revision,
          now,
          now,
        );
      } catch (error) {
        await deleteCredentialsSafe(createdIds);
        throw error;
      }
      const agent = sanitizeAgentForRpc(requireAgent(id));
      notifyAgentsChanged();
      return { agent };
    },
  });

  ctx.rpc.method("ext/acp/update", {
    params: updateAgentSchema,
    handler: async (params: z.output<typeof updateAgentSchema>) => {
      const current = requireAgent(params.id);
      if (current.revision !== params.revision) {
        throw new SokamiError(AcpErrorCode.conflict, "Agent was modified concurrently; reload and retry.", {
          details: { id: params.id, expected: current.revision, got: params.revision },
        });
      }
      const nextName = params.name ?? current.name;
      const nextCommand = params.command ?? current.command;
      const nextArgs = params.args ?? current.args;
      const envUpdate =
        params.env !== undefined
          ? await persistEnvSecrets(params.env, current.env)
          : { stored: current.env, createdIds: [] as string[], obsoleteIds: [] as string[] };
      const nextModel = params.model !== undefined ? params.model : current.model;
      const nextMode = params.mode !== undefined ? params.mode : current.mode;
      const nextTier = params.defaultPermissionTier ?? current.defaultPermissionTier;
      const nextEnabled = params.enabled ?? current.enabled;
      const nextRev = randomUUID();
      const now = Date.now();
      let res: { changes: number | bigint };
      try {
        res = stmtUpdateAgent.run(
          nextName,
          nextCommand,
          JSON.stringify(nextArgs),
          JSON.stringify(envUpdate.stored),
          nextModel,
          nextMode,
          nextTier,
          nextEnabled ? 1 : 0,
          nextRev,
          now,
          params.id,
          params.revision,
        );
      } catch (error) {
        await deleteCredentialsSafe(envUpdate.createdIds);
        throw error;
      }
      if (res.changes === 0) {
        await deleteCredentialsSafe(envUpdate.createdIds);
        throw new SokamiError(AcpErrorCode.conflict, "Agent was modified concurrently; reload and retry.");
      }
      await deleteCredentialsSafe(envUpdate.obsoleteIds);
      // Close only idle child processes; busy ones recycle automatically when their active turn finishes.
      await closeIdlePoolForAgent(params.id);
      const agent = sanitizeAgentForRpc(requireAgent(params.id));
      notifyAgentsChanged();
      return { agent };
    },
  });

  ctx.rpc.method("ext/acp/delete", {
    params: agentIdSchema,
    handler: async (params: z.output<typeof agentIdSchema>) => {
      const target = requireAgent(params.id);
      if (hasBusyPoolForAgent(params.id)) {
        throw new SokamiError(AcpErrorCode.busy, `Stop the active turn before deleting ACP agent "${target.name}".`, {
          details: { id: params.id },
        });
      }
      await closeIdlePoolForAgent(params.id);
      for (const key of deferredThreadTurns.keys()) {
        if (key.includes(`:${params.id}:`)) deferredThreadTurns.delete(key);
      }
      stmtDeleteThreadsByAgent.run(params.id);
      stmtDeleteAgent.run(params.id);
      const credIds = Object.values(target.env)
        .map(extractSecretCredId)
        .filter((cid): cid is string => cid !== null);
      await deleteCredentialsSafe(credIds);
      notifyAgentsChanged();
      return {};
    },
  });

  ctx.rpc.method("ext/acp/detect", {
    params: z.strictObject({}),
    handler: () => ({ entries: detectProfiles() }),
  });

  ctx.rpc.method("ext/acp/check", {
    params: checkSchema,
    handler: async (params: z.output<typeof checkSchema>): Promise<AcpCheckResult> => {
      const started = Date.now();
      let command: string;
      let args: string[];
      let env: Record<string, string>;
      if (params.id !== undefined) {
        const agent = requireAgent(params.id);
        command = params.command ?? agent.command;
        args = params.args ?? agent.args;
        env = params.env ?? (await resolveAgentEnv(agent));
      } else if (params.command !== undefined) {
        command = params.command;
        args = params.args ?? [];
        env = params.env ?? {};
      } else {
        return { ok: false, reason: "missingTarget", error: "Expected a command or an agent ID.", durationMs: 0 };
      }
      const cwd = params.cwd ?? ctx.platform.paths().data;
      let client: AcpClient | null = null;
      try {
        if (disposed) {
          return { ok: false, reason: "unloading", error: "The ACP plugin is unloading.", durationMs: 0 };
        }
        client = AcpClient.spawn({ command, args, cwd, env, logger: ctx.logger });
        probeClients.add(client);
        const info = await client.initialize(10_000);
        return {
          ok: true,
          dialect: info.dialect,
          protocolVersion: info.protocolVersion,
          ...(info.agentName === undefined ? {} : { agentName: info.agentName }),
          ...(info.agentVersion === undefined ? {} : { agentVersion: info.agentVersion }),
          supportsResume: info.supportsResume,
          supportsLoad: info.supportsLoad,
          durationMs: Math.max(0, Date.now() - started),
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          durationMs: Math.max(0, Date.now() - started),
        };
      } finally {
        if (client !== null) {
          probeClients.delete(client);
          await client.close().catch(() => {});
        }
      }
    },
  });

  ctx.rpc.method("ext/acp/options", {
    params: optionsSchema,
    handler: async (params: z.output<typeof optionsSchema>): Promise<AcpOptionsResult> => {
      if (disposed) {
        throw new Error("ACP plugin is unloading.");
      }
      const agent = requireAgent(params.id);
      const cwd = params.cwd ?? ctx.platform.paths().data;
      let client: AcpClient | null = null;
      try {
        const resolvedEnv = await resolveAgentEnv(agent);
        client = AcpClient.spawn({
          command: agent.command,
          args: agent.args,
          cwd,
          env: resolvedEnv,
          logger: ctx.logger,
        });
        probeClients.add(client);
        const info = await client.initialize(10_000);
        let modes = info.modes;
        let models = info.models;
        let configOptions = info.configOptions;
        if (!disposed && modes.length === 0 && models.length === 0 && configOptions.length === 0) {
          const probe = await client.createSession(cwd).catch(() => null);
          if (probe !== null) {
            modes = probe.modes;
            models = probe.models;
            configOptions = probe.configOptions;
          }
        }
        return { dialect: info.dialect, modes, models, configOptions };
      } finally {
        if (client !== null) {
          probeClients.delete(client);
          await client.close().catch(() => {});
        }
      }
    },
  });

  ctx.rpc.method("ext/acp/installAdapter", {
    params: installAdapterSchema,
    handler: (params: z.output<typeof installAdapterSchema>) => {
      for (const active of runningInstalls.values()) {
        if (active.profile === params.profile) {
          throw new SokamiError(AcpErrorCode.installRunning, `Adapter "${params.profile}" is already installing.`);
        }
      }
      const meta = getBuiltinProfile(params.profile);
      const installId = randomUUID();
      const emit = (payload: AcpInstallProgress): void => {
        safeNotify("ext/acp/installProgress", payload);
      };
      const fail = (error: AcpInstallFailure) => {
        emit({ installId, profile: meta.profile, stage: "failed", error });
        return { installId };
      };
      const pnpmBin = availableCommand(findExecutableOnPath("pnpm"));
      const toolBin = pnpmBin ?? availableCommand(findExecutableOnPath("npm"));
      if (toolBin === null) return fail({ kind: "managerMissing" });
      const start = () => {
        const targetDir = join(adaptersRoot, meta.profile);
        mkdirSync(targetDir, { recursive: true });
        const pkgPath = join(targetDir, "package.json");
        if (!existsSync(pkgPath)) {
          writeFileSync(
            pkgPath,
            `${JSON.stringify({ name: `sokami-acp-adapter-${meta.profile}`, private: true }, null, 2)}\n`,
            "utf8",
          );
        }
        const args =
          pnpmBin !== null
            ? ["add", "--ignore-scripts", meta.adapterPackage]
            : ["install", "--ignore-scripts", "--no-audit", "--no-fund", meta.adapterPackage];
        const launch = resolveSafeSubprocessLaunch(toolBin, args);
        if ("error" in launch) {
          throw new Error(launch.error);
        }
        const env = scrubbedChildEnv({ npm_config_manage_package_manager_versions: "false" }, launch.env);

        return spawn(launch.command, [...launch.args], {
          cwd: targetDir,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          ...(launch.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
          detached: process.platform !== "win32",
          shell: false,
        });
      };
      let child: ReturnType<typeof start>;
      try {
        child = start();
      } catch (error) {
        return fail({ kind: "launch", detail: error instanceof Error ? error.message : String(error) });
      }
      const done = Promise.withResolvers<void>();
      let exited = false;
      let cancelled = false;
      let timedOut = false;
      const guard =
        child.pid !== undefined
          ? attachProcessTreeGuard(child.pid, { isExited: () => exited })
          : {
              terminate() {
                if (!exited) child.kill();
              },
              close() {},
            };
      const timer = setTimeout(() => {
        if (!exited) {
          timedOut = true;
          guard.terminate();
        }
      }, INSTALL_TIMEOUT_MS);
      timer.unref?.();

      const MAX_LINE_BUFFER_CHARS = 16_384;
      const createLineForwarder = (): { push(chunk: string): void; flush(): void } => {
        let buffer = "";
        const emitLine = (raw: string): void => {
          const trimmed = raw.trim();
          if (trimmed !== "") {
            emit({
              installId,
              profile: meta.profile,
              stage: "running",
              step: { kind: "output", line: sliceSuffixSafe(trimmed, 400) },
            });
          }
        };
        return {
          push(chunk: string): void {
            buffer += chunk;
            const lastNl = buffer.lastIndexOf("\n");
            if (lastNl === -1) {
              if (buffer.length > MAX_LINE_BUFFER_CHARS) {
                emitLine(buffer);
                buffer = "";
              }
              return;
            }
            const complete = buffer.slice(0, lastNl);
            buffer = buffer.slice(lastNl + 1);
            if (buffer.length > MAX_LINE_BUFFER_CHARS) {
              buffer = sliceSuffixSafe(buffer, MAX_LINE_BUFFER_CHARS);
            }
            for (const line of complete.split(/\r?\n/)) {
              emitLine(line);
            }
          },
          flush(): void {
            if (buffer !== "") {
              emitLine(buffer);
              buffer = "";
            }
          },
        };
      };
      const stdoutForwarder = createLineForwarder();
      const stderrForwarder = createLineForwarder();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => stdoutForwarder.push(chunk));
      child.stderr.on("data", (chunk: string) => stderrForwarder.push(chunk));

      emit({
        installId,
        profile: meta.profile,
        stage: "running",
        step: { kind: "starting", packageName: meta.adapterPackage },
      });

      const finish = (code: number | null, signal: string | null, err?: Error): void => {
        if (exited) return;
        exited = true;
        clearTimeout(timer);
        stdoutForwarder.flush();
        stderrForwarder.flush();
        guard.close();
        runningInstalls.delete(installId);
        done.resolve();
        ctx.platform.notifyActivityChanged?.();
        if (timedOut) {
          fail({ kind: "timeout", minutes: INSTALL_TIMEOUT_MS / 60000 });
        } else if (cancelled) {
          emit({ installId, profile: meta.profile, stage: "cancelled" });
        } else if (err) {
          fail({ kind: "launch", detail: err.message });
        } else if (code !== 0 || signal !== null) {
          fail({ kind: "exit", code, signal });
        } else {
          emit({
            installId,
            profile: meta.profile,
            stage: "running",
            step: { kind: "checking", bin: meta.adapterBin },
          });
          const adapterPath = managedAdapterBin(adaptersRoot, meta);
          if (!adapterPath) fail({ kind: "entry", bin: meta.adapterBin });
          else emit({ installId, profile: meta.profile, stage: "completed", adapterPath });
        }
      };
      child.on("error", (err) => {
        if (child.pid === undefined) finish(null, null, err);
        else ctx.logger.warn("Adapter install process error", { installId, error: err.message });
      });
      child.on("close", (code, signal) => finish(code, signal));

      runningInstalls.set(installId, {
        installId,
        done: done.promise,
        profile: meta.profile,
        cancel() {
          cancelled = true;
          if (!exited) guard.terminate();
        },
      });
      ctx.platform.notifyActivityChanged?.();
      return { installId };
    },
  });

  ctx.rpc.method("ext/acp/cancelInstall", {
    params: cancelInstallSchema,
    handler: (params: z.output<typeof cancelInstallSchema>) => {
      const running = runningInstalls.get(params.installId);
      if (running === undefined) {
        throw new SokamiError(AcpErrorCode.installNotFound, "Install task is not running.");
      }
      running.cancel();
      return {};
    },
  });

  ctx.rpc.method("ext/acp/getSessionState", {
    params: sessionStateSchema,
    handler: (params: z.output<typeof sessionStateSchema>): AcpSessionState => {
      const summary = ctx.sessions.getSummary(params.sessionId);
      const agentId = params.agentId ?? (summary?.executor?.kind === EXECUTOR_KIND ? summary.executor.id : undefined);
      const agentRow = agentId !== undefined ? stmtGetAgent.get(agentId) : undefined;
      const agent = agentRow !== undefined ? decodeAgentRow(agentRow) : null;
      const thread = agentId !== undefined ? getThread(params.sessionId, agentId) : null;
      return {
        sessionId: params.sessionId,
        permissionTier: agent !== null ? resolveEffectiveTier(params.sessionId, agent) : getGlobalDefaultTier(),
        nativeThreadId: thread?.nativeThreadId ?? null,
        handoffState: thread?.handoffState ?? null,
        dialect: thread?.dialect ?? null,
        lastFailure: lastFailures.get(params.sessionId) ?? null,
      };
    },
  });

  ctx.rpc.method("ext/acp/setSessionPermissionTier", {
    params: setSessionTierSchema,
    handler: (params: z.output<typeof setSessionTierSchema>) => {
      if (ctx.sessions.getSummary(params.sessionId) === undefined) {
        throw new SokamiError(AcpErrorCode.sessionNotFound, `Session "${params.sessionId}" not found.`, {
          details: { sessionId: params.sessionId },
        });
      }
      requireAgent(params.agentId);
      stmtUpsertThreadTier.run(params.sessionId, params.agentId, params.permissionTier, Date.now());
      safeNotify("ext/acp/sessionTierChanged", {
        sessionId: params.sessionId,
        agentId: params.agentId,
        permissionTier: params.permissionTier,
      });
      return { permissionTier: params.permissionTier };
    },
  });

  ctx.rpc.method("ext/acp/clearFailure", {
    params: clearFailureSchema,
    handler: (params: z.output<typeof clearFailureSchema>) => {
      if (lastFailures.delete(params.sessionId)) {
        safeNotify("ext/acp/failureCleared", { sessionId: params.sessionId });
      }
      return {};
    },
  });

  // Dispose every pooled child process, active probe, & active install cleanly on plugin unload / HMR reload.
  ctx.effect(() => async () => {
    disposed = true;
    const installs = [...runningInstalls.values()];
    for (const active of installs) active.cancel();
    const probes = [...probeClients];
    probeClients.clear();
    const entries = [...pool.values()];
    pool.clear();
    deferredThreadTurns.clear();
    await Promise.allSettled([
      ...installs.map((install) => install.done),
      ...probes.map((probe) => probe.close().catch(() => {})),
      ...entries.map((entry) => closePooledEntry(entry)),
    ]);
  });
}
