// PermissionService (`ctx.permissions`): 5-mode ToolGuard, per-session approval/clarification/plan queue,
// syntax command analysis, persistent rules, Guardian integration, and audit event recording.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import {
  type ApprovalId,
  type ClarificationId,
  type ItemId,
  isId,
  type JsonObject,
  type ModelId,
  newId,
  type PermissionRuleId,
  type ProjectId,
  type ResourceId,
  redactText,
  type SessionId,
  SokamiError,
  type TurnId,
} from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { ModelUsage, ReasoningLevel } from "@sokami/host-models/protocol";
import type { ResourceService } from "@sokami/host-resources";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SettingsService } from "@sokami/host-settings";
import type { ToolGuard, ToolGuardDecision, ToolService } from "@sokami/host-tools";
import {
  analyzeCommand,
  extractCommandPathArgs,
  isBannedPrefix,
  type ParsedCommandSegment,
  type ShellFlavor,
  unescapeCommandForShell,
} from "./command-parser.ts";
import { createGuardianReviewer, type GuardianContextItem, type GuardianReviewer } from "./guardian.ts";
import {
  type ApprovalDecision,
  type ClarificationAnswer,
  type ClarificationQuestion,
  type ExternalApprovalChoice,
  type GuardianReviewSummary,
  PERMISSION_MODES,
  type PendingApproval,
  type PendingClarification,
  type PendingPlan,
  type PermissionCapabilities,
  PermissionErrorCode,
  type PermissionMode,
  type PermissionRule,
  type PermissionRuleDecision,
  type PermissionRulePattern,
  type PermissionRuleScope,
  PermissionSettingsKey,
  type PlanDecision,
  type RiskLevel,
} from "./protocol.ts";
import { isRootPathPrefix, type PermissionStore } from "./rules.ts";

/** Match an RPC response against the still-pending questions before recording or resolving it. */
function clarificationAnswers(
  questions: readonly ClarificationQuestion[],
  answers: readonly ClarificationAnswer[],
  skipAll: boolean,
): ClarificationAnswer[] {
  const invalid = (reason: string): never => {
    throw new SokamiError(PermissionErrorCode.invalidClarification, reason);
  };
  if (skipAll && !answers.length) return questions.map((q) => ({ questionId: q.id, selected: [], skipped: true }));
  const byId = new Map(answers.map((answer) => [answer.questionId, answer]));
  if (byId.size !== answers.length || answers.length !== questions.length)
    return invalid("Provide one answer per question.");
  return questions.map((question) => {
    const answer = byId.get(question.id);
    if (!answer) return invalid("The answer does not match a pending question.");
    const selected = answer.selected;
    const custom = answer.customText?.trim();
    if (answer.skipped || skipAll) {
      if (selected.length || custom) return invalid("A skipped question cannot contain an answer.");
      if (!skipAll && question.required) return invalid("A required question was skipped.");
    }
    if (!selected.length && !custom) {
      if (!skipAll && question.required) return invalid("A required question has no answer.");
      return { questionId: question.id, selected: [], skipped: true };
    }
    if (custom && question.allowCustom === false) return invalid("This question does not accept a custom answer.");
    if (!question.multiple && selected.length > 1) return invalid("This question allows one selection.");
    const allowed = new Set(question.options?.map((option) => option.value));
    if (new Set(selected).size !== selected.length || selected.some((value) => !allowed.has(value)))
      return invalid("Selections must be distinct options of this question.");
    return { questionId: question.id, selected, ...(custom ? { customText: custom } : {}) };
  });
}

function combineAbortSignals(signal: AbortSignal, steerSignal?: AbortSignal): AbortSignal {
  if (steerSignal === undefined) return signal;
  return AbortSignal.any([signal, steerSignal]);
}

function isSteeredAbort(signal: AbortSignal, steerSignal?: AbortSignal): boolean {
  return steerSignal?.aborted === true && !signal.aborted;
}

const VALID_REASONING_LEVELS = new Set<ReasoningLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function isBroadHomeDir(candidate: string): boolean {
  const norm = (p: string): string => {
    const cleaned = p.replaceAll("\\", "/").replace(/\/+$/, "");
    return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
  };
  const home = homedir();
  return home !== "" && norm(candidate) === norm(home);
}

function resolveDirectoryCandidate(targetPath: string): string {
  try {
    if (statSync(targetPath).isDirectory()) return targetPath;
  } catch {
    // Target does not exist yet (e.g. `write`); authorize its parent directory.
  }
  return dirname(targetPath);
}

/** Input for `ctx.permissions.askExternal(...)` used by external `TurnExecutor` plugins (e.g. ACP). */
export interface ExternalApprovalInput {
  sessionId: SessionId;
  turnId: TurnId;
  toolName: string;
  title: string;
  description?: string;
  command?: string;
  paths?: string[];
  riskLevel?: RiskLevel;
  externalAgentName: string;
  choices: readonly ExternalApprovalChoice[];
  signal?: AbortSignal;
}

/** Result returned by `ctx.permissions.askExternal(...)`. */
export type ExternalApprovalResult = { outcome: "selected"; choiceId: string } | { outcome: "cancelled" };

interface ApprovalWaiter {
  pending: PendingApproval;
  sessionKey: string;
  projectId: ProjectId | null;
  externalChoices?: readonly ExternalApprovalChoice[];
  sessionAllowDirs?: { dirs: string[]; access: "read" | "write" | "any" };
  pathAccess?: "read" | "write";
  commandTokens?: readonly string[];
  resolve(result: { decision: ApprovalDecision | "cancelled"; choiceId?: string; reason?: string }): void;
}

interface ClarificationWaiter {
  pending: PendingClarification;
  resolve(result: { cancelled: boolean; skippedAll: boolean; answers: ClarificationAnswer[] }): void;
}

interface PlanWaiter {
  pending: PendingPlan;
  itemId: ItemId | null;
  resolve(result: {
    decision: PlanDecision | "cancelled";
    feedback?: string;
    nextMode?: Exclude<PermissionMode, "plan">;
  }): void;
}

/** Optional audit hooks provided by `SessionService` so approvals, clarifications, and mode switches persist to `sessions_event`. */
export interface PermissionSessionsBridge
  extends Pick<
    SessionService,
    "getSummary" | "appendContextMessage" | "recordPlanProposed" | "recordPlanResolved" | "adoptPlan"
  > {
  list?(): SessionSummary[];
  recentContextForGuardian(sessionId: SessionId, afterSeq?: number): GuardianContextItem[];
  recordPermissionModeChanged?(
    sessionId: SessionId,
    input: { previousMode: PermissionMode; mode: PermissionMode; reason?: string },
  ): void;
  recordApprovalRequested?(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      approvalId: ApprovalId;
      toolName: string;
      summary: string;
      riskLevel: RiskLevel;
      reason: string;
      command?: string;
      paths?: string[];
    },
  ): void;
  recordApprovalResolved?(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      approvalId: ApprovalId;
      decision: ApprovalDecision | "cancelled";
      reason?: string;
    },
  ): void;
  recordClarificationRequested?(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      clarificationId: ClarificationId;
      questionCount: number;
      titles: string[];
    },
  ): void;
  recordClarificationResolved?(
    sessionId: SessionId,
    turnId: TurnId,
    input: {
      clarificationId: ClarificationId;
      cancelled: boolean;
      skippedAll: boolean;
      answerCount: number;
      answers?: ClarificationAnswer[];
    },
  ): void;
}

export interface PermissionServiceDeps {
  store: PermissionStore;
  tools: Pick<ToolService, "validatePath" | "isWithinRoot" | "classifyProtectedPath">;
  rpc: Pick<RpcService, "notify">;
  settings: Pick<SettingsService, "get" | "set">;
  getModels: () => Pick<ModelService, "stream" | "getModel" | "getProvider" | "resolveProtocols"> | undefined;
  getSessions: () => PermissionSessionsBridge | undefined;
  getResources: () =>
    | Pick<ResourceService, "createFromBuffer" | "isOwnedBySession" | "isBlobOwnedBySession">
    | undefined;
  onApprovalRequested?: (approval: PendingApproval) => void;
  onPendingChanged?: (sessionId: SessionId) => void;
  now?: () => number;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

const GUARDIAN_WRITE_PREVIEW_MAX_CHARS = 4096;
const GUARDIAN_TOOL_ARGS_PREVIEW_MAX_CHARS = 2048;

function buildWriteContentPreview(args: JsonObject | undefined): string | undefined {
  if (args === undefined) return undefined;
  let raw: string | undefined;
  if (typeof args.patch === "string" && args.patch !== "") {
    raw = args.patch;
  } else if (typeof args.input === "string" && args.input !== "") {
    raw = args.input;
  } else if (typeof args.content === "string") {
    raw = args.content;
  } else if (typeof args.old_string === "string" || typeof args.new_string === "string") {
    const oldStr = typeof args.old_string === "string" ? args.old_string : "";
    const newStr = typeof args.new_string === "string" ? args.new_string : "";
    raw = `--- old\n${oldStr}\n+++ new\n${newStr}`;
  } else if (typeof args.oldText === "string" || typeof args.newText === "string") {
    const oldStr = typeof args.oldText === "string" ? args.oldText : "";
    const newStr = typeof args.newText === "string" ? args.newText : "";
    raw = `--- old\n${oldStr}\n+++ new\n${newStr}`;
  } else if (Array.isArray(args.edits) && args.edits.length > 0) {
    const parts: string[] = [];
    for (const edit of args.edits) {
      if (edit === null || typeof edit !== "object" || Array.isArray(edit)) continue;
      const e = edit as Record<string, unknown>;
      const oldStr = typeof e.oldText === "string" ? e.oldText : typeof e.old_string === "string" ? e.old_string : "";
      const newStr = typeof e.newText === "string" ? e.newText : typeof e.new_string === "string" ? e.new_string : "";
      if (oldStr !== "" || newStr !== "") {
        parts.push(`--- old\n${oldStr}\n+++ new\n${newStr}`);
      }
    }
    if (parts.length > 0) raw = parts.join("\n");
  }
  if (raw === undefined) {
    try {
      const serialized = JSON.stringify(args);
      if (serialized !== undefined && serialized !== "{}") raw = serialized;
    } catch {
      return undefined;
    }
  }
  if (raw === undefined || raw === "") return undefined;
  return redactText(raw, { maxLength: GUARDIAN_WRITE_PREVIEW_MAX_CHARS });
}

function buildToolArgumentsPreview(args: JsonObject | undefined): string | undefined {
  if (args === undefined) return undefined;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(args);
  } catch {
    return undefined;
  }
  if (serialized === undefined || serialized === "" || serialized === "{}") return undefined;
  return redactText(serialized, { maxLength: GUARDIAN_TOOL_ARGS_PREVIEW_MAX_CHARS });
}

const FULL_ACCESS_SHELL_TAMPER_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  {
    re: /(?:^|[\s"'=><;(\\/])(?:\.sokami[\\/])?hooks\.json(?=$|[\s"'`;|&)])/i,
    reason: 'Shell command references protected hooks configuration ("hooks.json")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])\.git[\\/]hooks(?:[\\/]|$|\s|["'`;|&)])/i,
    reason: 'Shell command references protected Git hooks directory (".git/hooks")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])\.git[\\/]config(?=$|[\s"'`;|&)])/i,
    reason: 'Shell command references protected Git config (".git/config")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])\.claude[\\/]settings\.json(?=$|[\s"'`;|&)])/i,
    reason: 'Shell command references protected Claude hooks/settings (".claude/settings.json")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])\.mcp\.json(?=$|[\s"'`;|&)])/i,
    reason: 'Shell command references protected MCP configuration (".mcp.json")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])\.sokami(?:[\\/]|$|\s|["'`;|&)])/i,
    reason: 'Shell command references protected Sokami directory (".sokami")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])sokami\.db(?=$|[\s"'`;|&)])/i,
    reason: 'Shell command references protected Sokami database ("sokami.db")',
  },
  {
    re: /(?:^|[\s"'=><;(\\/])\.(?:ssh|aws|gnupg)(?:[\\/]|$|\s|["'`;|&)])/i,
    reason: "Shell command references protected OS credential directory",
  },
];

function extractShellRedirectionTargets(command: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s0-9*])>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&"'<>]+))/g;
  for (const m of command.matchAll(re)) {
    const target = m[1] ?? m[2] ?? m[3];
    if (target !== undefined && target.trim() !== "" && !target.startsWith("&")) {
      out.push(target.trim());
    }
  }
  return out;
}

function detectFullAccessShellTamper(input: {
  rawCommand: string;
  shell: ShellFlavor;
  effectiveCwd: string;
  protectedCwdReason: string | undefined;
  segments: readonly ParsedCommandSegment[];
  execCtx: Parameters<ToolGuard>[0]["ctx"];
  tools: Pick<ToolService, "validatePath" | "isWithinRoot" | "classifyProtectedPath">;
}): string | undefined {
  if (input.protectedCwdReason !== undefined) {
    return input.protectedCwdReason;
  }

  const unescaped = unescapeCommandForShell(input.rawCommand, input.shell);
  const texts = unescaped === input.rawCommand ? [input.rawCommand] : [input.rawCommand, unescaped];

  for (const text of texts) {
    for (const { re, reason } of FULL_ACCESS_SHELL_TAMPER_PATTERNS) {
      if (re.test(text)) return reason;
    }
  }

  // Check explicit reference to `sokamiDataRoot` (excluding the session's own scratch workspace `execCtx.cwd`).
  const dataRoot = input.execCtx.sokamiDataRoot;
  if (dataRoot !== undefined && dataRoot.trim() !== "") {
    const normRoot = dataRoot.replaceAll("\\", "/").replace(/\/+$/u, "");
    const normRootLower = normRoot.toLowerCase();
    const normAllowedCwd = input.execCtx.cwd.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
    const cwdInDataRoot = normAllowedCwd === normRootLower || normAllowedCwd.startsWith(`${normRootLower}/`);
    for (const text of texts) {
      const normText = text.replaceAll("\\", "/").toLowerCase();
      let idx = normText.indexOf(normRootLower);
      while (idx !== -1) {
        const after = normText.slice(idx);
        const insideOwnScratch =
          cwdInDataRoot &&
          (after.startsWith(`${normAllowedCwd}/`) ||
            after === normAllowedCwd ||
            /^["'\s;|&)]/.test(after.slice(normAllowedCwd.length)));
        if (!insideOwnScratch) {
          return "Shell command references Sokami's internal data directory";
        }
        idx = normText.indexOf(normRootLower, idx + normRootLower.length);
      }
    }
  }

  // Validate redirection targets and parsed command path arguments against `classifyProtectedPath`.
  const candidatePaths = new Set<string>();
  for (const text of texts) {
    for (const t of extractShellRedirectionTargets(text)) candidatePaths.add(t);
  }
  for (const seg of input.segments) {
    for (let i = 1; i < seg.tokens.length; i += 1) {
      const tok = seg.tokens[i] ?? "";
      if (tok === "" || tok.startsWith("-")) continue;
      if (/[\\/]|^\.(?:git|sokami|claude|mcp|ssh|aws|gnupg|env)|hooks\.json|sokami\.db/i.test(tok)) {
        candidatePaths.add(tok);
      }
    }
  }
  for (const rawTarget of candidatePaths) {
    const validated = input.tools.validatePath(rawTarget, input.effectiveCwd);
    if (!validated.ok) continue;
    const prot = input.tools.classifyProtectedPath(validated.lexicalPath, validated.realPath, {
      workspaceRoot: input.execCtx.workspaceRoot,
      sokamiDataRoot: input.execCtx.sokamiDataRoot,
      allowedSessionWorkspace: input.execCtx.cwd,
    });
    if (prot.protected) {
      return `Shell command targets protected path ("${rawTarget}": ${prot.reason ?? "protected"})`;
    }
  }
  return undefined;
}

const META_EXEMPT_TOOLS = new Set(["ask_user", "propose_plan", "todo_write"]);
const SESSION_JOB_READ_TOOLS = new Set(["shell_status", "shell_wait"]);

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  ask: 1,
  workspace_auto: 2,
  auto_review: 3,
  full_access: 4,
};

function clampPermissionMode(requested: PermissionMode, ceiling: PermissionMode): PermissionMode {
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[ceiling] ? requested : ceiling;
}

function initialMode(mode: PermissionMode, remote: boolean): PermissionMode {
  return remote && mode === "full_access" ? "workspace_auto" : mode;
}

const MODE_LABELS_FOR_MODEL: Record<PermissionMode, string> = {
  plan: "Plan (read-only planning — file writes and mutating shell commands are blocked; use propose_plan when ready)",
  ask: "Ask (manual confirmation required for file writes and non-readonly shell commands)",
  workspace_auto:
    "Workspace Auto (workspace file edits auto-allowed; sensitive paths, external paths, and non-readonly shell commands require approval)",
  auto_review: "Auto Review (Guardian automatically reviews sensitive actions and shell commands)",
  full_access: "Full Access (broad workspace and command access enabled)",
};

const RISK_LEVEL_RANK: Readonly<Record<RiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function maxRiskLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_LEVEL_RANK[a] >= RISK_LEVEL_RANK[b] ? a : b;
}

/** Strips glob wildcards from a path argument so the base directory can still be boundary-checked cleanly. */
function stripTrailingWildcardPath(rawArg: string): string {
  const idx = rawArg.search(/[*?[\]]/);
  if (idx === -1) return rawArg;
  const prefix = rawArg.slice(0, idx);
  const lastSep = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
  if (lastSep === -1) return ".";
  if (lastSep === 0) return prefix[0] ?? ".";
  // Preserve `C:\`
  if (lastSep === 2 && /^[a-z]:/i.test(prefix)) return prefix.slice(0, 3);
  return prefix.slice(0, lastSep);
}

/** `ctx.permissions`: central authority for modes, rules, interactive approvals, clarifications and Plan mode. */
export class PermissionService extends Service {
  private readonly deps: PermissionServiceDeps;
  private readonly now: () => number;
  private readonly guardian: GuardianReviewer;
  private readonly pendingApprovals = new Map<ApprovalId, ApprovalWaiter>();
  private readonly pendingClarifications = new Map<ClarificationId, ClarificationWaiter>();
  private readonly pendingPlans = new Map<ApprovalId, PlanWaiter>();
  private readonly previousNonPlanModes = new Map<SessionId, Exclude<PermissionMode, "plan">>();
  private readonly sessionQueues = new Map<SessionId, Promise<void>>();
  private readonly sessionAbortControllers = new Map<SessionId, AbortController>();
  private readonly globalAbortController = new AbortController();

  constructor(ctx: Context, deps: PermissionServiceDeps) {
    super(ctx, "permissions");
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.guardian = createGuardianReviewer({
      getModels: deps.getModels,
      ...(deps.warn === undefined ? {} : { warn: deps.warn }),
    });
  }

  /** Invokes an optional observer callback without letting an observer error break or leak interactive waits. */
  private notifyObserver(callback: string, fn: (() => void) | undefined): void {
    if (fn === undefined) return;
    try {
      fn();
    } catch (error) {
      this.deps.warn?.("permissions observer callback failed", { callback, error });
    }
  }

  getDefaultMode(): PermissionMode {
    const val = this.deps.settings.get(PermissionSettingsKey.defaultMode);
    if (val === "plan" || val === "ask" || val === "workspace_auto" || val === "auto_review" || val === "full_access") {
      return val;
    }
    return "workspace_auto";
  }

  /** Walks `parentSessionId` ancestors (with cycle guard) to compute the strictest ancestor permission ceiling. */
  private resolveAncestorCeiling(sessionId: SessionId): PermissionMode | undefined {
    const sessions = this.deps.getSessions();
    if (sessions === undefined) return undefined;
    const visited = new Set<SessionId>([sessionId]);
    let cursor: SessionId | null | undefined = sessions.getSummary(sessionId)?.parentSessionId;
    let ceiling: PermissionMode | undefined;
    while (cursor !== undefined && cursor !== null && !visited.has(cursor)) {
      visited.add(cursor);
      const ancestorSummary = sessions.getSummary(cursor);
      const storedAncestorMode = this.deps.store.getSessionMode(cursor);
      if (ancestorSummary === undefined && storedAncestorMode === undefined) {
        // P1-11: Intermediate ancestor session was deleted and its mode row cleared.
        // Fail closed — NEVER fall back to a permissive global `defaultMode` that lets descendants escalate!
        const ownStored = this.deps.store.getSessionMode(sessionId) ?? "plan";
        ceiling = ceiling === undefined ? ownStored : clampPermissionMode(ceiling, ownStored);
        break;
      }
      const ancestorMode = storedAncestorMode ?? this.getDefaultMode();
      ceiling = ceiling === undefined ? ancestorMode : clampPermissionMode(ceiling, ancestorMode);
      cursor = ancestorSummary?.parentSessionId;
    }
    return ceiling;
  }

  getCeiling(sessionId?: SessionId): PermissionMode | undefined {
    return sessionId === undefined ? undefined : this.resolveAncestorCeiling(sessionId);
  }

  getMode(sessionId?: SessionId): PermissionMode {
    if (sessionId !== undefined) {
      const ownMode = this.deps.store.getSessionMode(sessionId) ?? this.getDefaultMode();
      const ceiling = this.resolveAncestorCeiling(sessionId);
      return ceiling === undefined ? ownMode : clampPermissionMode(ownMode, ceiling);
    }
    return this.getDefaultMode();
  }

  capabilities(sessionId: SessionId | undefined, origin: "local" | "remote"): PermissionCapabilities {
    const sessions = this.deps.getSessions();
    if (sessionId !== undefined && sessions !== undefined && sessions.getSummary(sessionId) === undefined) {
      throw new SokamiError("session.not_found", "Session does not exist", { details: { sessionId } });
    }
    const remote = origin === "remote";
    const defaultMode = initialMode(this.getDefaultMode(), remote);
    const ceiling = this.getCeiling(sessionId);
    const ownMode =
      sessionId === undefined ? defaultMode : (this.deps.store.getSessionMode(sessionId) ?? this.getDefaultMode());
    const mode = ceiling === undefined ? ownMode : clampPermissionMode(ownMode, ceiling);
    const allowedModes = PERMISSION_MODES.filter(
      (value) =>
        !(remote && value === "full_access") &&
        (ceiling === undefined || PERMISSION_RANK[value] <= PERMISSION_RANK[ceiling]),
    );
    const previous = sessionId === undefined ? undefined : this.previousNonPlanModes.get(sessionId);
    const suggested = mode === "plan" ? (previous ?? (defaultMode === "plan" ? "workspace_auto" : defaultMode)) : mode;
    const execution = initialMode(ceiling === undefined ? suggested : clampPermissionMode(suggested, ceiling), remote);
    return {
      mode,
      defaultMode,
      ...(ceiling === undefined ? {} : { ceiling }),
      allowedModes,
      planMode: execution === "plan" ? null : execution,
    };
  }

  /**
   * Snapshots the initial permission mode for a newly created session so later global `defaultMode` changes
   * NEVER silently escalate existing sessions! Enforces monotonic clamping against ancestor sessions.
   */
  initSessionMode(
    sessionId: SessionId,
    mode?: PermissionMode,
    options?: { override?: boolean; remoteOrigin?: boolean; sourceSessionId?: SessionId },
  ): PermissionMode {
    const existing = this.deps.store.getSessionMode(sessionId);
    if (existing !== undefined && options?.override !== true) {
      return this.getMode(sessionId);
    }
    const ancestorCeiling = this.resolveAncestorCeiling(sessionId);
    const sourceCeiling = options?.sourceSessionId !== undefined ? this.getMode(options.sourceSessionId) : undefined;
    const ceiling =
      ancestorCeiling === undefined
        ? sourceCeiling
        : sourceCeiling === undefined
          ? ancestorCeiling
          : clampPermissionMode(ancestorCeiling, sourceCeiling);
    const desired = mode ?? ceiling ?? this.getDefaultMode();
    const effective = initialMode(
      ceiling === undefined ? desired : clampPermissionMode(desired, ceiling),
      options?.remoteOrigin === true,
    );
    this.deps.store.setSessionMode(sessionId, effective, this.now());
    if (effective !== "plan") {
      this.previousNonPlanModes.set(sessionId, effective);
    }
    // When a remote fork clamps an inherited `full_access` mode down to `workspace_auto`,
    // record the transition in the forked session's event history so timeline & model stay aligned.
    if (options?.sourceSessionId !== undefined && effective !== desired) {
      this.deps.getSessions()?.recordPermissionModeChanged?.(sessionId, {
        previousMode: desired,
        mode: effective,
        reason: options.remoteOrigin === true ? "remote_fork_clamp" : "ancestor_ceiling",
      });
    }
    return effective;
  }

  setMode(mode: PermissionMode, sessionId?: SessionId, options?: { reason?: string }): PermissionMode {
    if (sessionId === undefined) {
      this.deps.settings.set(PermissionSettingsKey.defaultMode, mode);
      this.deps.rpc.notify("permission/modeChanged", { sessionId: null, mode });
      return mode;
    }
    const sessions = this.deps.getSessions();
    if (sessions !== undefined && sessions.getSummary(sessionId) === undefined) {
      throw new SokamiError("session.not_found", "Session does not exist", { details: { sessionId } });
    }
    const ceiling = this.resolveAncestorCeiling(sessionId);
    if (ceiling !== undefined && PERMISSION_RANK[mode] > PERMISSION_RANK[ceiling]) {
      throw new SokamiError(
        PermissionErrorCode.exceedsAncestorCeiling,
        `Subagent permission mode "${mode}" cannot exceed ancestor session mode "${ceiling}".`,
        { details: { sessionId, requestedMode: mode, ceiling } },
      );
    }
    const previous = this.getMode(sessionId);
    if (previous !== "plan") {
      this.previousNonPlanModes.set(sessionId, previous);
    }
    if (mode !== "plan") {
      this.previousNonPlanModes.set(sessionId, mode);
    }
    this.deps.store.setSessionMode(sessionId, mode, this.now());
    this.deps.rpc.notify("permission/modeChanged", {
      sessionId,
      mode,
      ...(ceiling === undefined ? {} : { ceiling }),
    });
    this.notifyDescendantCeilings(sessionId);
    if (previous !== mode) {
      sessions?.recordPermissionModeChanged?.(sessionId, {
        previousMode: previous,
        mode,
        ...(options?.reason === undefined ? {} : { reason: options.reason }),
      });
      sessions?.appendContextMessage(sessionId, {
        source: "permission-mode",
        text: `Permission mode switched from "${previous}" to "${mode}": ${MODE_LABELS_FOR_MODEL[mode]}.`,
      });
    }
    return mode;
  }

  /** Pushes updated effective mode and ancestor ceiling to every descendant subagent when a parent mode changes. */
  private notifyDescendantCeilings(rootSessionId: SessionId): void {
    const all = this.deps.getSessions()?.list?.();
    if (all === undefined || all.length === 0) return;
    const byParent = new Map<SessionId, SessionId[]>();
    for (const s of all) {
      if (s.parentSessionId === undefined) continue;
      let children = byParent.get(s.parentSessionId);
      if (children === undefined) {
        children = [];
        byParent.set(s.parentSessionId, children);
      }
      children.push(s.id);
    }
    const visited = new Set<SessionId>([rootSessionId]);
    const queue: SessionId[] = [rootSessionId];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      const children = byParent.get(current);
      if (children === undefined) continue;
      for (const childId of children) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        queue.push(childId);
        const childCeiling = this.resolveAncestorCeiling(childId);
        this.deps.rpc.notify("permission/modeChanged", {
          sessionId: childId,
          mode: this.getMode(childId),
          ...(childCeiling === undefined ? {} : { ceiling: childCeiling }),
        });
      }
    }
  }

  listRules(projectId?: ProjectId | null): PermissionRule[] {
    return this.deps.store.listRules(projectId);
  }

  addRule(input: {
    scope: PermissionRuleScope;
    projectId: ProjectId | null;
    toolName: string;
    pattern: PermissionRulePattern;
    decision: PermissionRuleDecision;
    note: string | null;
  }): PermissionRule {
    return this.deps.store.addRule(input, this.now());
  }

  removeRule(ruleId: PermissionRuleId): void {
    this.deps.store.removeRule(ruleId);
  }

  deleteProjectRules(projectId: ProjectId): number {
    return this.deps.store.deleteProjectRules(projectId);
  }

  listPending(sessionId?: SessionId): {
    approvals: PendingApproval[];
    clarifications: PendingClarification[];
    plans: PendingPlan[];
  } {
    const filter = <T extends { sessionId: SessionId }>(items: Iterable<T>): T[] => {
      const out: T[] = [];
      for (const item of items) {
        if (sessionId === undefined || item.sessionId === sessionId) out.push(item);
      }
      return out;
    };
    return {
      approvals: filter([...this.pendingApprovals.values()].map((w) => w.pending)),
      clarifications: filter([...this.pendingClarifications.values()].map((w) => w.pending)),
      plans: filter([...this.pendingPlans.values()].map((w) => w.pending)),
    };
  }

  respondApproval(
    input: {
      approvalId: ApprovalId;
      decision: ApprovalDecision;
      choiceId?: string;
      ruleScope?: PermissionRuleScope;
      customPrefix?: string[];
      reason?: string;
    },
    options?: { readonly origin?: "local" | "remote" },
  ): void {
    const isRemote = options?.origin === "remote";
    if (
      isRemote &&
      (input.decision === "allow_always" || input.ruleScope === "global" || input.customPrefix !== undefined)
    ) {
      throw new SokamiError(
        "permission.forbidden",
        "Permanent always-allow rules and custom command prefixes can only be created from local connections.",
      );
    }
    const waiter = this.pendingApprovals.get(input.approvalId);
    if (waiter === undefined) {
      throw new SokamiError(PermissionErrorCode.notFound, "Pending approval not found", {
        details: { approvalId: input.approvalId },
      });
    }

    const { pending, sessionKey, projectId } = waiter;
    if (input.decision === "allow_session" && !pending.canAllowSession) {
      throw new SokamiError(PermissionErrorCode.bannedPrefix, "This approval cannot grant session access.");
    }

    // External executor approvals forward the selected `choiceId` without mutating Sokami's internal rules table.
    if (waiter.externalChoices !== undefined) {
      let chosen: ExternalApprovalChoice | undefined;
      if (input.choiceId !== undefined) {
        chosen = waiter.externalChoices.find((c) => c.id === input.choiceId);
        if (chosen === undefined) {
          throw new SokamiError(PermissionErrorCode.invalidPattern, "Invalid external approval choice", {
            details: { approvalId: input.approvalId, choiceId: input.choiceId },
          });
        }
      } else if (input.decision === "deny") {
        chosen = waiter.externalChoices.find((c) => c.kind === "reject");
      } else if (input.decision === "allow_always") {
        chosen =
          waiter.externalChoices.find((c) => c.kind === "allow_always") ??
          waiter.externalChoices.find((c) => c.kind === "allow");
      } else {
        // Never escalate a one-shot/session allow decision to `allow_always`.
        chosen = waiter.externalChoices.find((c) => c.kind === "allow");
      }
      if (chosen === undefined) {
        throw new SokamiError(PermissionErrorCode.invalidPattern, "No matching external approval choice", {
          details: { approvalId: input.approvalId, decision: input.decision },
        });
      }
      if (isRemote && chosen.kind === "allow_always") {
        throw new SokamiError(
          "permission.forbidden",
          "Permanent external approval choices can only be granted from local connections.",
        );
      }
      const auditDecision: ApprovalDecision =
        chosen.kind === "reject" ? "deny" : chosen.kind === "allow_always" ? "allow_always" : "allow_once";
      this.deps.getSessions()?.recordApprovalResolved?.(pending.sessionId, pending.turnId, {
        approvalId: input.approvalId,
        decision: auditDecision,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      this.pendingApprovals.delete(input.approvalId);
      this.deps.rpc.notify("approval/resolved", {
        approvalId: input.approvalId,
        sessionId: pending.sessionId,
        decision: auditDecision,
        choiceId: chosen.id,
      });
      this.notifyObserver("onPendingChanged", () => this.deps.onPendingChanged?.(pending.sessionId));
      waiter.resolve({
        decision: auditDecision,
        choiceId: chosen.id,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      return;
    }

    if (input.decision === "allow_always") {
      if (!pending.canAlwaysAllow) {
        throw new SokamiError(
          PermissionErrorCode.bannedPrefix,
          "This action is not eligible to be saved as a permanent always-allow rule.",
        );
      }
      const prefix = input.customPrefix ?? pending.suggestedPrefix;
      if (pending.toolName === "shell") {
        if (prefix === undefined || prefix.length === 0 || isBannedPrefix(prefix)) {
          throw new SokamiError(
            PermissionErrorCode.bannedPrefix,
            "This command cannot be saved as an overly broad always-allow rule.",
          );
        }
        if (input.customPrefix !== undefined) {
          const expectedTokens = waiter.commandTokens;
          const minLen = pending.suggestedPrefix?.length ?? 1;
          const matchesPending =
            expectedTokens !== undefined &&
            expectedTokens.length > 0 &&
            prefix.length >= minLen &&
            prefix.length <= expectedTokens.length &&
            prefix.every((tok, idx) => {
              const target = expectedTokens[idx];
              if (target === undefined) return false;
              return idx === 0 ? tok.toLowerCase() === target.toLowerCase() : tok === target;
            });
          if (!matchesPending) {
            throw new SokamiError(
              PermissionErrorCode.invalidPattern,
              "Custom command prefix must be a strict prefix of the pending command.",
            );
          }
        }
        const scope: PermissionRuleScope = input.ruleScope ?? (projectId !== null ? "project" : "global");
        this.deps.store.addRule(
          {
            scope,
            projectId: scope === "project" ? projectId : null,
            toolName: "shell",
            pattern: { kind: "command_prefix", tokens: prefix },
            decision: "allow",
            note: `Approved from prompt: ${prefix.join(" ")}`,
          },
          this.now(),
        );
      } else if (pending.domain !== undefined && pending.domain !== "") {
        const scope: PermissionRuleScope = input.ruleScope ?? (projectId !== null ? "project" : "global");
        this.deps.store.addRule(
          {
            scope,
            projectId: scope === "project" ? projectId : null,
            toolName: pending.toolName,
            pattern: { kind: "domain", domain: pending.domain },
            decision: "allow",
            note: `Approved domain: ${pending.domain}`,
          },
          this.now(),
        );
      } else if (pending.mcpServer !== undefined && pending.mcpServer !== "") {
        const scope: PermissionRuleScope = input.ruleScope ?? (projectId !== null ? "project" : "global");
        this.deps.store.addRule(
          {
            scope,
            projectId: scope === "project" ? projectId : null,
            toolName: pending.toolName,
            pattern: { kind: "mcp_server", server: pending.mcpServer, tool: pending.toolName },
            decision: "allow",
            note: `Approved MCP tool: ${pending.mcpServer}/${pending.toolName}`,
          },
          this.now(),
        );
      } else if (pending.paths !== undefined && pending.paths.length > 0) {
        const scope: PermissionRuleScope = input.ruleScope ?? (projectId !== null ? "project" : "global");
        const grantedAccess: "read" | "write" = waiter.pathAccess ?? "read";
        for (const p of pending.paths) {
          this.deps.store.addRule(
            {
              scope,
              projectId: scope === "project" ? projectId : null,
              toolName: "*",
              pattern: { kind: "path_prefix", path: p, access: grantedAccess },
              decision: "allow",
              note: `Approved ${grantedAccess} from prompt: ${pending.toolName}`,
            },
            this.now(),
          );
        }
      }
      this.deps.store.addSessionAllowKey(pending.sessionId, sessionKey);
    } else if (input.decision === "allow_session") {
      this.deps.store.addSessionAllowKey(pending.sessionId, sessionKey);
      if (waiter.sessionAllowDirs !== undefined) {
        for (const dir of waiter.sessionAllowDirs.dirs) {
          this.deps.store.addSessionAllowDir(pending.sessionId, dir, waiter.sessionAllowDirs.access);
        }
      }
    }

    if (input.decision !== "deny") {
      this.guardian.recordManualApproval(pending.sessionId);
    } else if (
      pending.guardian !== undefined &&
      (pending.guardian.fallbackReason === "policy_escalation" || pending.guardian.fallbackToManual !== true)
    ) {
      this.guardian.recordManualDenial(pending.sessionId);
    }

    this.deps.getSessions()?.recordApprovalResolved?.(pending.sessionId, pending.turnId, {
      approvalId: input.approvalId,
      decision: input.decision,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    this.pendingApprovals.delete(input.approvalId);
    this.deps.rpc.notify("approval/resolved", {
      approvalId: input.approvalId,
      sessionId: pending.sessionId,
      decision: input.decision,
    });
    this.notifyObserver("onPendingChanged", () => this.deps.onPendingChanged?.(pending.sessionId));
    waiter.resolve({
      decision: input.decision,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
  }

  respondClarification(input: {
    clarificationId: ClarificationId;
    answers: ClarificationAnswer[];
    skippedAll?: boolean;
  }): void {
    const waiter = this.pendingClarifications.get(input.clarificationId);
    if (waiter === undefined) {
      throw new SokamiError(PermissionErrorCode.notFound, "Pending clarification not found", {
        details: { clarificationId: input.clarificationId },
      });
    }
    const answers = clarificationAnswers(waiter.pending.questions, input.answers, input.skippedAll === true);
    this.deps.getSessions()?.recordClarificationResolved?.(waiter.pending.sessionId, waiter.pending.turnId, {
      clarificationId: input.clarificationId,
      cancelled: false,
      skippedAll: input.skippedAll === true,
      answerCount: answers.length,
      answers,
    });
    this.pendingClarifications.delete(input.clarificationId);
    this.deps.rpc.notify("clarification/resolved", {
      clarificationId: input.clarificationId,
      sessionId: waiter.pending.sessionId,
    });
    this.notifyObserver("onPendingChanged", () => this.deps.onPendingChanged?.(waiter.pending.sessionId));
    waiter.resolve({
      cancelled: false,
      skippedAll: input.skippedAll === true,
      answers,
    });
  }

  respondPlan(
    input: {
      planId: ApprovalId;
      decision: PlanDecision;
      feedback?: string;
      nextMode?: Exclude<PermissionMode, "plan">;
    },
    options?: { origin?: "local" | "remote" },
  ): void {
    const waiter = this.pendingPlans.get(input.planId);
    if (waiter === undefined) {
      throw new SokamiError(PermissionErrorCode.notFound, "Pending plan not found", {
        details: { planId: input.planId },
      });
    }
    const { pending, itemId } = waiter;

    const status =
      input.decision === "execute_keep_context"
        ? "approved_keep"
        : input.decision === "execute_clear_context"
          ? "approved_clear"
          : "revised";

    const sessions = this.deps.getSessions();
    const { ceiling, allowedModes, planMode } = this.capabilities(pending.sessionId, options?.origin ?? "local");
    const nextMode = input.decision === "revise" ? null : (input.nextMode ?? planMode);
    if (input.decision !== "revise" && (nextMode === null || !allowedModes.includes(nextMode))) {
      // Reject a stale choice before recording approval or adopting the plan. The client can re-read and choose again.
      throw new SokamiError(
        nextMode === "full_access" && options?.origin === "remote"
          ? "permission.forbidden"
          : PermissionErrorCode.exceedsAncestorCeiling,
        "The requested plan execution mode is unavailable.",
        { details: { sessionId: pending.sessionId, ceiling: ceiling ?? null, requestedMode: nextMode } },
      );
    }

    // Persist DB updates BEFORE deleting from pendingPlans so a storage failure never silently drops the waiter!
    if (sessions !== undefined && itemId !== null) {
      sessions.recordPlanResolved(pending.sessionId, pending.turnId, {
        itemId,
        planId: pending.id,
        title: pending.title,
        markdown: pending.markdown,
        resourceId: pending.resourceId,
        startedAt: pending.createdAt,
        status,
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      });
    }

    if (nextMode !== null) {
      // Adopt plan BEFORE setMode so when `clearContext: true`, `plan.adopted` resets context FIRST
      // and the new `permission-mode` message lands right AFTER the clear (never wiped!).
      sessions?.adoptPlan(pending.sessionId, {
        planId: pending.id,
        title: pending.title,
        markdown: pending.markdown,
        clearContext: input.decision === "execute_clear_context",
        turnId: pending.turnId,
      });
      this.setMode(nextMode, pending.sessionId, { reason: "plan_approved" });
    }

    this.pendingPlans.delete(input.planId);
    this.deps.rpc.notify("plan/resolved", {
      planId: input.planId,
      sessionId: pending.sessionId,
      decision: input.decision,
    });
    this.notifyObserver("onPendingChanged", () => this.deps.onPendingChanged?.(pending.sessionId));
    waiter.resolve({
      decision: input.decision,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      ...(nextMode === null ? {} : { nextMode }),
    });
  }

  private cancelPendingPrompts(options: { sessionId?: SessionId; notifyRpc: boolean; recordEvents: boolean }): void {
    const sessions = this.deps.getSessions();
    const matches = (sid: SessionId): boolean => options.sessionId === undefined || sid === options.sessionId;
    const ignore = (fn: () => void): void => {
      try {
        fn();
      } catch {
        // Ignore deleted-session / shutdown errors.
      }
    };
    for (const [id, waiter] of [...this.pendingApprovals.entries()]) {
      const sid = waiter.pending.sessionId;
      if (!matches(sid)) continue;
      this.pendingApprovals.delete(id);
      if (options.recordEvents) {
        ignore(() =>
          sessions?.recordApprovalResolved?.(sid, waiter.pending.turnId, { approvalId: id, decision: "cancelled" }),
        );
      }
      if (options.notifyRpc) {
        this.deps.rpc.notify("approval/resolved", { approvalId: id, sessionId: sid, decision: "cancelled" });
      }
      waiter.resolve({ decision: "cancelled" });
    }
    for (const [id, waiter] of [...this.pendingClarifications.entries()]) {
      const sid = waiter.pending.sessionId;
      if (!matches(sid)) continue;
      this.pendingClarifications.delete(id);
      if (options.recordEvents) {
        ignore(() =>
          sessions?.recordClarificationResolved?.(sid, waiter.pending.turnId, {
            clarificationId: id,
            cancelled: true,
            skippedAll: false,
            answerCount: 0,
          }),
        );
      }
      if (options.notifyRpc) {
        this.deps.rpc.notify("clarification/resolved", { clarificationId: id, sessionId: sid, cancelled: true });
      }
      waiter.resolve({ cancelled: true, skippedAll: false, answers: [] });
    }
    for (const [id, waiter] of [...this.pendingPlans.entries()]) {
      const sid = waiter.pending.sessionId;
      if (!matches(sid)) continue;
      this.pendingPlans.delete(id);
      if (sessions !== undefined && waiter.itemId !== null) {
        ignore(() =>
          sessions.recordPlanResolved(sid, waiter.pending.turnId, {
            itemId: waiter.itemId as NonNullable<typeof waiter.itemId>,
            planId: waiter.pending.id,
            title: waiter.pending.title,
            markdown: waiter.pending.markdown,
            resourceId: waiter.pending.resourceId,
            startedAt: waiter.pending.createdAt,
            status: "cancelled",
          }),
        );
      }
      if (options.notifyRpc) {
        this.deps.rpc.notify("plan/resolved", { planId: id, sessionId: sid, decision: "cancelled" });
      }
      waiter.resolve({ decision: "cancelled" });
    }
  }

  private awaitAbortablePending<K, W extends { resolve: (res: never) => void }, A>(
    map: Map<K, W>,
    id: K,
    sessionId: SessionId,
    signal: AbortSignal,
    options: {
      makeWaiter: (resolve: W["resolve"]) => W;
      onAbort: () => A;
      onRequested: () => void;
    },
  ): Promise<Parameters<W["resolve"]>[0] | A> {
    return new Promise<Parameters<W["resolve"]>[0] | A>((resolve) => {
      const handleAbort = (): void => {
        if (!map.delete(id)) return;
        const result = options.onAbort();
        this.notifyObserver("onPendingChanged", () => this.deps.onPendingChanged?.(sessionId));
        resolve(result);
      };
      signal.addEventListener("abort", handleAbort, { once: true });
      const onResolved = ((res: Parameters<W["resolve"]>[0]) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(res);
      }) as W["resolve"];
      map.set(id, options.makeWaiter(onResolved));
      options.onRequested();
      this.notifyObserver("onPendingChanged", () => this.deps.onPendingChanged?.(sessionId));
    });
  }

  /** Cancels every pending prompt for `sessionId` and cleans up its mode, session allowlist, and Guardian cache. */
  /** Clears Guardian conversation history on session rewind while preserving circuit-breaker counters (F-P1-92). */
  resetGuardianHistory(sessionId: SessionId): void {
    this.guardian.resetHistory(sessionId);
  }

  clearSession(sessionId: SessionId): void {
    const controller = this.sessionAbortControllers.get(sessionId);
    if (controller !== undefined) {
      this.sessionAbortControllers.delete(sessionId);
      controller.abort();
    }
    this.cancelPendingPrompts({ sessionId, notifyRpc: true, recordEvents: false });
    this.deps.store.deleteSessionState(sessionId);
    this.previousNonPlanModes.delete(sessionId);
    this.guardian.clearSession(sessionId);
    this.sessionQueues.delete(sessionId);
  }

  /** Cancels all pending interactive prompts across all sessions (used on Host dispose). */
  cancelAllPending(): void {
    this.globalAbortController.abort();
    for (const controller of this.sessionAbortControllers.values()) {
      controller.abort();
    }
    this.sessionAbortControllers.clear();
    this.cancelPendingPrompts({ notifyRpc: false, recordEvents: true });
  }

  private getSessionAbortSignal(sessionId: SessionId): AbortSignal {
    let controller = this.sessionAbortControllers.get(sessionId);
    if (controller === undefined) {
      controller = new AbortController();
      this.sessionAbortControllers.set(sessionId, controller);
    }
    return controller.signal;
  }

  /** Used by `ask_user` meta-tool to pause until the user submits or skips answers (wakes on steerSignal too). */
  requestClarification(input: {
    sessionId: SessionId;
    turnId: TurnId;
    questions: ClarificationQuestion[];
    signal: AbortSignal;
    steerSignal?: AbortSignal;
  }): Promise<{
    clarificationId: ClarificationId;
    cancelled: boolean;
    steered?: boolean;
    skippedAll: boolean;
    answers: ClarificationAnswer[];
  }> {
    const effectiveSignal = combineAbortSignals(input.signal, input.steerSignal);
    const makeCancelled = (clarificationId: ClarificationId) => ({
      clarificationId,
      cancelled: true,
      ...(isSteeredAbort(input.signal, input.steerSignal) ? { steered: true } : {}),
      skippedAll: false,
      answers: [] as ClarificationAnswer[],
    });
    return this.enqueueInteractive(
      input.sessionId,
      effectiveSignal,
      () => makeCancelled(newId("clr", this.now())),
      async () => {
        const clarificationId = newId("clr", this.now());
        if (effectiveSignal.aborted) {
          return makeCancelled(clarificationId);
        }
        const pending: PendingClarification = {
          id: clarificationId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          questions: input.questions,
          createdAt: this.now(),
        };
        const sessions = this.deps.getSessions();
        sessions?.recordClarificationRequested?.(input.sessionId, input.turnId, {
          clarificationId,
          questionCount: input.questions.length,
          titles: input.questions.map((q) => q.title),
        });
        const outcome = await this.awaitAbortablePending(
          this.pendingClarifications,
          clarificationId,
          input.sessionId,
          effectiveSignal,
          {
            makeWaiter: (resolve) => ({ pending, resolve }),
            onAbort: () => {
              sessions?.recordClarificationResolved?.(input.sessionId, input.turnId, {
                clarificationId,
                cancelled: true,
                skippedAll: false,
                answerCount: 0,
              });
              this.deps.rpc.notify("clarification/resolved", {
                clarificationId,
                sessionId: input.sessionId,
                cancelled: true,
              });
              return {
                cancelled: true,
                ...(isSteeredAbort(input.signal, input.steerSignal) ? { steered: true } : {}),
                skippedAll: false,
                answers: [] as ClarificationAnswer[],
              };
            },
            onRequested: () => this.deps.rpc.notify("clarification/requested", { clarification: pending }),
          },
        );
        return { clarificationId, ...outcome };
      },
    );
  }

  /** Used by `propose_plan` meta-tool to save, present, and await user review of a Markdown plan (wakes on steerSignal too). */
  requestPlanReview(input: {
    sessionId: SessionId;
    turnId: TurnId;
    title: string;
    markdown: string;
    resourceId: ResourceId | null;
    signal: AbortSignal;
    steerSignal?: AbortSignal;
  }): Promise<{
    planId: ApprovalId;
    decision: PlanDecision | "cancelled";
    steered?: boolean;
    feedback?: string;
    nextMode?: Exclude<PermissionMode, "plan">;
  }> {
    const effectiveSignal = combineAbortSignals(input.signal, input.steerSignal);
    const makeCancelled = (planId: ApprovalId) => ({
      planId,
      decision: "cancelled" as const,
      ...(isSteeredAbort(input.signal, input.steerSignal) ? { steered: true } : {}),
    });
    return this.enqueueInteractive(
      input.sessionId,
      effectiveSignal,
      () => makeCancelled(newId("apr", this.now())),
      async () => {
        const planId = newId("apr", this.now());
        if (effectiveSignal.aborted) {
          return makeCancelled(planId);
        }
        const createdAt = this.now();
        const pending: PendingPlan = {
          id: planId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          title: input.title,
          markdown: input.markdown,
          resourceId: input.resourceId,
          createdAt,
        };
        const sessions = this.deps.getSessions();
        const itemId =
          sessions?.recordPlanProposed(input.sessionId, input.turnId, {
            planId,
            title: input.title,
            markdown: input.markdown,
            resourceId: input.resourceId,
          }) ?? null;

        const outcome = await this.awaitAbortablePending(this.pendingPlans, planId, input.sessionId, effectiveSignal, {
          makeWaiter: (resolve) => ({ pending, itemId, resolve }),
          onAbort: () => {
            if (sessions !== undefined && itemId !== null) {
              sessions.recordPlanResolved(input.sessionId, input.turnId, {
                itemId,
                planId,
                title: input.title,
                markdown: input.markdown,
                resourceId: input.resourceId,
                startedAt: createdAt,
                status: "cancelled",
              });
            }
            this.deps.rpc.notify("plan/resolved", { planId, sessionId: input.sessionId, decision: "cancelled" });
            return {
              decision: "cancelled" as const,
              ...(isSteeredAbort(input.signal, input.steerSignal) ? { steered: true } : {}),
            };
          },
          onRequested: () => this.deps.rpc.notify("plan/proposed", { plan: pending }),
        });
        return { planId, ...outcome };
      },
    );
  }

  /** Saves a plan Markdown document in `@sokami/host-resources` if available. */
  async savePlanResource(sessionId: SessionId, title: string, markdown: string): Promise<ResourceId | null> {
    const resources = this.deps.getResources();
    if (resources === undefined) return null;
    const saved = await resources.createFromBuffer({
      data: Buffer.from(markdown, "utf8"),
      kind: "plan",
      mimeType: "text/markdown",
      filename: `${title.replace(/[<>:"/\\|?*]/g, "_").slice(0, 60)}.md`,
      sessionId,
    });
    return saved.id;
  }

  /**
   * Queues an interactive approval prompt on behalf of an external `TurnExecutor` (e.g. ACP agent), reusing
   * Sokami's per-session queue, RPC notifications, cancellation, and session audit log without touching internal rules.
   */
  async askExternal(input: ExternalApprovalInput): Promise<ExternalApprovalResult> {
    if (input.choices.length === 0) {
      throw new SokamiError(PermissionErrorCode.invalidPattern, "External approval requires at least one choice.");
    }
    const seenChoiceIds = new Set<string>();
    const normalizedChoices: ExternalApprovalChoice[] = input.choices.map((choice) => {
      if (choice.id.length === 0 || choice.id.length > 128) {
        throw new SokamiError(
          PermissionErrorCode.invalidPattern,
          `External approval choice id must be 1–128 characters (got length ${choice.id.length}).`,
        );
      }
      if (seenChoiceIds.has(choice.id)) {
        throw new SokamiError(
          PermissionErrorCode.invalidPattern,
          `Duplicate external approval choice id "${choice.id}".`,
        );
      }
      seenChoiceIds.add(choice.id);
      return {
        id: choice.id,
        label: choice.label,
        kind: choice.kind,
      };
    });
    if (this.globalAbortController.signal.aborted || input.signal?.aborted === true) {
      return { outcome: "cancelled" };
    }
    const signals: AbortSignal[] = [this.globalAbortController.signal, this.getSessionAbortSignal(input.sessionId)];
    if (input.signal !== undefined) signals.push(input.signal);
    const signal = AbortSignal.any(signals);
    const riskLevel: RiskLevel = input.riskLevel ?? "medium";
    const reason = input.description !== undefined && input.description.trim() !== "" ? input.description : input.title;

    const outcome = await this.enqueueInteractive(
      input.sessionId,
      signal,
      () => ({ decision: "cancelled" as const }),
      async () => {
        if (signal.aborted) {
          return { decision: "cancelled" as const };
        }
        const approvalId = newId("apr", this.now());
        const pending: PendingApproval = {
          id: approvalId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolName: input.toolName,
          summary: input.title,
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(input.paths === undefined ? {} : { paths: input.paths }),
          riskLevel,
          reason,
          canAllowSession: false,
          canAlwaysAllow: false,
          externalAgentName: input.externalAgentName,
          choices: normalizedChoices,
          createdAt: this.now(),
        };

        const sessions = this.deps.getSessions();
        sessions?.recordApprovalRequested?.(input.sessionId, input.turnId, {
          approvalId,
          toolName: input.toolName,
          summary: input.title,
          riskLevel,
          reason,
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(input.paths === undefined ? {} : { paths: input.paths }),
        });

        return this.awaitAbortablePending(this.pendingApprovals, approvalId, input.sessionId, signal, {
          makeWaiter: (resolve) => ({
            pending,
            sessionKey: `external:${input.externalAgentName}:${input.toolName}`,
            projectId: null,
            externalChoices: normalizedChoices,
            resolve,
          }),
          onAbort: () => {
            try {
              sessions?.recordApprovalResolved?.(input.sessionId, input.turnId, {
                approvalId,
                decision: "cancelled",
              });
            } catch (error) {
              this.deps.warn?.("failed to record aborted external approval", { approvalId, error });
            }
            this.deps.rpc.notify("approval/resolved", {
              approvalId,
              sessionId: input.sessionId,
              decision: "cancelled",
            });
            return { decision: "cancelled" as const };
          },
          onRequested: () => {
            this.deps.rpc.notify("approval/requested", { approval: pending });
            this.notifyObserver("onApprovalRequested", () => this.deps.onApprovalRequested?.(pending));
          },
        });
      },
    );

    if (outcome.decision === "cancelled" || outcome.choiceId === undefined) {
      return { outcome: "cancelled" };
    }
    return { outcome: "selected", choiceId: outcome.choiceId };
  }

  /** Re-validates a cross-origin HTTP redirect target against `host-permissions` rules, Guardian, or manual approval. */
  async checkNetworkRedirect(input: {
    toolName: string;
    url: string;
    summary: string;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
  }): Promise<ToolGuardDecision> {
    const mode = this.getMode(input.execCtx.sessionId);
    const summary = this.deps.getSessions()?.getSummary(input.execCtx.sessionId);
    const projectId = summary?.projectId ?? null;
    return this.guardNetworkFetch({
      toolName: input.toolName,
      url: input.url,
      summary: input.summary,
      forceAsk: false,
      mode,
      projectId,
      sessionModelId: summary?.modelId,
      execCtx: input.execCtx,
    });
  }

  /** Creates the `ToolGuard` registered on `ctx.tools.addGuard(...)`. */
  createGuard(): ToolGuard {
    return async ({ tool, args, target, ctx: execCtx }): Promise<ToolGuardDecision> => {
      if (META_EXEMPT_TOOLS.has(tool.name)) {
        return { decision: "allow" };
      }

      const mode = this.getMode(execCtx.sessionId);
      const summary = this.deps.getSessions()?.getSummary(execCtx.sessionId);
      const projectId = summary?.projectId ?? null;
      const lockedWorktreeRoot =
        summary?.kind === "subagent" && summary.worktree?.path !== undefined && summary.worktree.path.trim() !== ""
          ? summary.worktree.path
          : undefined;
      const base = {
        toolName: tool.name,
        summary: target.summary,
        forceAsk: target.forceAsk === true,
        ...(target.forceAskReason === undefined ? {} : { forceAskReason: target.forceAskReason }),
        mode,
        projectId,
        execCtx,
      };
      const sessionModelId = summary?.modelId;

      // Read-only background-job inspection (`shell_status`, `shell_wait`) and `shell_kill` reuse internal-meta guard rules.
      if (SESSION_JOB_READ_TOOLS.has(tool.name)) {
        return this.guardInternalMeta({ ...base, isWrite: false });
      }
      if (tool.name === "shell_kill") {
        return this.guardInternalMeta({
          ...base,
          isWrite: true,
          planDenyReason: "Permission denied: terminating background shell jobs is disabled in Plan mode.",
          askRiskLevel: "medium",
          askReason: 'Terminating a background shell job requires confirmation in "ask" mode',
        });
      }
      if (target.kind === "network_fetch") {
        return this.guardNetworkFetch({ ...base, sessionModelId, url: target.url ?? "", toolArgs: args });
      }
      if (target.kind === "mcp_tool") {
        return this.guardMcpTool({
          ...base,
          sessionModelId,
          category: tool.category,
          mcpServer: target.mcpServer ?? "unknown",
          ...(target.mcpAnnotations === undefined ? {} : { annotations: target.mcpAnnotations }),
          toolArgs: args,
        });
      }
      if (target.kind === "subagent") {
        return this.guardSubagent({
          ...base,
          sessionModelId,
          isolation: typeof args.isolation === "string" ? args.isolation : undefined,
          workspace: typeof args.workspace === "string" ? args.workspace : undefined,
          force: args.force === true,
          deleteBranch: typeof args.deleteBranch === "boolean" ? args.deleteBranch : undefined,
          toolArgs: args,
        });
      }
      if (target.kind === "meta" && (target.paths === undefined || target.paths.length === 0)) {
        const isExecute = tool.category === "execute";
        const isFullscreenDesktopShot =
          tool.name === "desktop_screenshot" &&
          !(typeof args.app === "string" && args.app.trim() !== "") &&
          !(typeof args.windowId === "string" && args.windowId.trim() !== "");
        const swarmAction = tool.name === "swarm_manage" && typeof args.action === "string" ? args.action : undefined;
        const isSwarmGitMutation =
          swarmAction === "integrate" || (swarmAction === "kill" && args.cleanupWorktree !== false);
        const defaultSearchScope =
          tool.name === "session_search"
            ? (this.deps.settings.get as (key: string) => unknown)("search.modelToolDefaultScope")
            : undefined;
        const effectiveSearchScope = typeof args.scope === "string" ? args.scope : defaultSearchScope;
        const isBroadenedSessionSearch =
          tool.name === "session_search" &&
          (base.forceAsk ||
            effectiveSearchScope === "all" ||
            args.includeToolOutputs === true ||
            args.includeArchived === true ||
            args.includeSubagents === true);
        const isWrite =
          isFullscreenDesktopShot || isSwarmGitMutation || isBroadenedSessionSearch
            ? true
            : isExecute
              ? target.readOnly !== true
              : tool.category === "write"
                ? target.readOnly !== true
                : target.readOnly === false;
        const effectiveForceAsk = base.forceAsk || isFullscreenDesktopShot || isBroadenedSessionSearch;
        const effectiveForceAskReason =
          base.forceAskReason ??
          (isFullscreenDesktopShot
            ? "Full-display screenshot may capture sensitive windows (password managers, credentials, or Sokami itself) outside any bound target window"
            : isBroadenedSessionSearch
              ? 'Cross-project or broadened "session_search" (scope="all", tool outputs, archived, or subagent sessions) may expose data from other workspaces and requires user confirmation.'
              : undefined);
        return this.guardInternalMeta({
          ...base,
          forceAsk: effectiveForceAsk,
          ...(effectiveForceAskReason === undefined ? {} : { forceAskReason: effectiveForceAskReason }),
          sessionModelId,
          isWrite,
          toolArgs: args,
          ...(isExecute ||
          isFullscreenDesktopShot ||
          swarmAction === "integrate" ||
          (swarmAction === "kill" && args.force === true) ||
          (isBroadenedSessionSearch && effectiveSearchScope === "all")
            ? { forceAskRiskLevel: "high", askRiskLevel: "high" }
            : isSwarmGitMutation || isBroadenedSessionSearch
              ? { forceAskRiskLevel: "medium", askRiskLevel: "medium" }
              : {}),
          ...(isFullscreenDesktopShot
            ? {
                planDenyReason:
                  'Permission denied: full-display "desktop_screenshot" is blocked in Plan mode; specify a target `app` or `windowId`.',
              }
            : isBroadenedSessionSearch
              ? {
                  planDenyReason:
                    'Permission denied: cross-project or broadened "session_search" (scope="all", tool outputs, archived, or subagent sessions) is blocked in Plan mode.',
                }
              : isSwarmGitMutation
                ? {
                    planDenyReason: `Permission denied: swarm_manage action "${swarmAction}" modifies Git worktrees/branches and is disabled in Plan mode.`,
                  }
                : {}),
          ...(target.command === undefined ? {} : { command: target.command }),
        });
      }
      if (target.kind === "shell_command" || tool.category === "execute") {
        return this.guardShell({
          ...base,
          sessionModelId,
          command: target.command ?? "",
          // Fail closed as opaque `cmd` whenever a tool omits its shell flavor!
          shell: target.shell ?? "cmd",
          cwdPaths: target.paths ?? [execCtx.cwd],
          ...(lockedWorktreeRoot === undefined ? {} : { lockedWorktreeRoot }),
        });
      }
      return this.guardFileOrGeneral({
        ...base,
        sessionModelId,
        isWrite: tool.category === "write" || target.kind === "write_file",
        rawPaths: target.paths ?? [],
        toolArgs: args,
        ...(lockedWorktreeRoot === undefined ? {} : { lockedWorktreeRoot }),
        ...(target.resourceId === undefined ? {} : { resourceId: target.resourceId }),
      });
    };
  }

  private resolveGuardianModelId(sessionModelId: ModelId | undefined): ModelId | undefined {
    const rawGuardianModel = this.deps.settings.get(PermissionSettingsKey.guardianModel);
    if (typeof rawGuardianModel === "string" && isId("mdl", rawGuardianModel)) {
      return rawGuardianModel;
    }
    return sessionModelId;
  }

  private requestForceAsk(input: {
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    projectId: ProjectId | null;
    toolName: string;
    summary: string;
    sessionKey: string;
    reason: string;
    riskLevel?: RiskLevel;
    command?: string;
    paths?: string[];
    domain?: string;
    mcpServer?: string;
    dangerousReason?: string;
  }): Promise<ToolGuardDecision> {
    return this.requestManualApproval({
      ...input,
      riskLevel: input.riskLevel ?? "medium",
      canAlwaysAllow: false,
      isForceAsk: true,
    });
  }

  private async guardInternalMeta(input: {
    toolName: string;
    isWrite: boolean;
    summary: string;
    forceAsk: boolean;
    forceAskReason?: string;
    mode: PermissionMode;
    projectId: ProjectId | null;
    sessionModelId?: ModelId | undefined;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    planDenyReason?: string;
    forceAskRiskLevel?: RiskLevel;
    askRiskLevel?: RiskLevel;
    askReason?: string;
    command?: string;
    toolArgs?: JsonObject;
  }): Promise<ToolGuardDecision> {
    const { toolName, isWrite, summary, forceAsk, forceAskReason, mode, projectId, execCtx } = input;
    const sessionKey = `meta:${toolName}`;
    const ruleVerdict = this.deps.store.matchPath(
      toolName,
      [],
      isWrite ? "write" : "read",
      projectId,
      execCtx.sessionId,
      sessionKey,
    );
    if (ruleVerdict === "deny") {
      return { decision: "deny", reason: `Blocked by permission deny rule for ${toolName}.` };
    }
    if (mode === "plan" && isWrite) {
      return {
        decision: "deny",
        reason: input.planDenyReason ?? `Permission denied: "${toolName}" cannot modify state in Plan mode.`,
      };
    }
    if (forceAsk) {
      return this.requestForceAsk({
        execCtx,
        projectId,
        toolName,
        summary,
        reason: forceAskReason ?? `Hook requested manual confirmation for ${toolName}`,
        sessionKey,
        ...(input.forceAskRiskLevel === undefined ? {} : { riskLevel: input.forceAskRiskLevel }),
        ...(input.command === undefined ? {} : { command: input.command }),
      });
    }
    const isDesktopMutation = isWrite && (toolName === "desktop_act" || toolName === "desktop_batch");
    if (isDesktopMutation && ruleVerdict !== "allow") {
      if (mode === "auto_review" && this.resolveGuardianModelId(input.sessionModelId) !== undefined) {
        const toolArgumentsPreview = buildToolArgumentsPreview(input.toolArgs);
        return this.reviewWithGuardian({
          execCtx,
          sessionModelId: input.sessionModelId,
          toolName,
          summary,
          ...(toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview }),
          denyPrefix: "Guardian denied desktop automation",
          manualApproval: (guardianSummary) => ({
            execCtx,
            projectId,
            toolName,
            summary,
            riskLevel: maxRiskLevel("high", guardianSummary.riskLevel),
            reason: `Desktop automation "${summary}" requires confirmation (${guardianSummary.rationale})`,
            guardian: guardianSummary,
            sessionKey,
            canAlwaysAllow: false,
          }),
        });
      }
      if (mode === "ask" || mode === "workspace_auto" || mode === "auto_review") {
        return this.requestManualApproval({
          execCtx,
          projectId,
          toolName,
          summary,
          riskLevel: "high",
          reason: `Desktop automation "${summary}" interacts with OS applications outside the workspace and requires confirmation in "${mode}" mode`,
          sessionKey,
          canAlwaysAllow: false,
        });
      }
    }
    if (
      isWrite &&
      toolName === "browser_act" &&
      mode === "auto_review" &&
      ruleVerdict !== "allow" &&
      this.resolveGuardianModelId(input.sessionModelId) !== undefined
    ) {
      const toolArgumentsPreview = buildToolArgumentsPreview(input.toolArgs);
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId: input.sessionModelId,
        toolName,
        summary,
        ...(toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview }),
        denyPrefix: "Guardian denied browser interaction",
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          riskLevel: "medium",
          reason: `Browser interaction "${summary}" requires confirmation (${guardianSummary.rationale})`,
          guardian: guardianSummary,
          sessionKey,
          canAlwaysAllow: false,
        }),
      });
    }
    const swarmAction =
      toolName === "swarm_manage" && typeof input.toolArgs?.action === "string" ? input.toolArgs.action : undefined;
    if (
      toolName === "swarm_manage" &&
      (swarmAction === "integrate" || swarmAction === "kill") &&
      mode === "auto_review" &&
      ruleVerdict !== "allow" &&
      this.resolveGuardianModelId(input.sessionModelId) !== undefined
    ) {
      const toolArgumentsPreview = buildToolArgumentsPreview(input.toolArgs);
      const isForceKill = swarmAction === "kill" && input.toolArgs?.force === true;
      const dangerReasons =
        swarmAction === "integrate"
          ? ["Swarm integrate commits and merges a worker worktree branch into the target Git branch"]
          : isForceKill
            ? ["Force-killing a Swarm worker permanently discards uncommitted worktree edits and deletes its branch"]
            : ["Killing a Swarm worker permanently ends it and may delete its isolated worktree"];
      const baseRisk: RiskLevel = swarmAction === "integrate" || isForceKill ? "high" : "medium";
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId: input.sessionModelId,
        toolName,
        summary,
        ...(toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview }),
        dangerReasons,
        denyPrefix: `Guardian denied swarm_manage (${swarmAction})`,
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          riskLevel: maxRiskLevel(baseRisk, guardianSummary.riskLevel),
          reason: `Swarm action "${summary}" requires confirmation (${guardianSummary.rationale})`,
          guardian: guardianSummary,
          sessionKey,
          canAlwaysAllow: false,
        }),
      });
    }
    if (isWrite && mode === "ask" && ruleVerdict !== "allow") {
      return this.requestManualApproval({
        execCtx,
        projectId,
        toolName,
        summary,
        riskLevel: input.askRiskLevel ?? "low",
        reason: input.askReason ?? `Tool "${toolName}" modifies state and requires confirmation in "ask" mode`,
        sessionKey,
        canAlwaysAllow: false,
      });
    }
    return { decision: "allow" };
  }

  private async guardSubagent(input: {
    toolName: string;
    isolation?: string | undefined;
    workspace?: string | undefined;
    force?: boolean | undefined;
    deleteBranch?: boolean | undefined;
    summary: string;
    forceAsk: boolean;
    forceAskReason?: string;
    mode: PermissionMode;
    projectId: ProjectId | null;
    sessionModelId?: ModelId | undefined;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    toolArgs?: JsonObject;
  }): Promise<ToolGuardDecision> {
    const {
      toolName,
      isolation,
      workspace,
      force,
      deleteBranch,
      summary,
      forceAsk,
      forceAskReason,
      mode,
      projectId,
      execCtx,
      toolArgs,
    } = input;
    const createsWorktree =
      (toolName === "spawn_agent" && isolation === "worktree") ||
      (toolName === "swarm_manage" && (workspace === "worktree" || workspace === "share" || workspace === "branch"));
    const cleansWorktree = toolName === "cleanup_agent_worktree";
    const mutatesWorktree = createsWorktree || cleansWorktree;
    const isDestructiveCleanup = cleansWorktree && (force === true || deleteBranch !== false);
    const isBatchSwarmAdd =
      toolName === "swarm_manage" &&
      ((typeof toolArgs?.n === "number" && toolArgs.n > 1) ||
        (Array.isArray(toolArgs?.tasks) && toolArgs.tasks.length > 1));
    const sessionKey = `subagent:${toolName}`;
    const readVerdict = this.deps.store.matchPath(toolName, [], "read", projectId, execCtx.sessionId, sessionKey);
    if (readVerdict === "deny") {
      return { decision: "deny", reason: `Blocked by permission deny rule for ${toolName}.` };
    }
    const writeVerdict = mutatesWorktree
      ? this.deps.store.matchPath(toolName, [], "write", projectId, execCtx.sessionId, sessionKey)
      : null;
    if (writeVerdict === "deny") {
      return { decision: "deny", reason: `Blocked by permission write deny rule for ${toolName}.` };
    }
    if (mode === "plan" && mutatesWorktree) {
      return {
        decision: "deny",
        reason: cleansWorktree
          ? `Permission denied: removing a Git worktree or branch via ${toolName} is disabled in Plan mode.`
          : `Permission denied: creating a Git worktree via ${toolName} is disabled in Plan mode.`,
      };
    }
    if (forceAsk) {
      return this.requestForceAsk({
        execCtx,
        projectId,
        toolName,
        summary,
        riskLevel: isDestructiveCleanup ? "high" : "medium",
        reason: forceAskReason ?? `Hook requested confirmation for ${toolName}`,
        sessionKey,
      });
    }
    if (mode === "full_access") {
      const dangerConfirm = this.deps.settings.get(PermissionSettingsKey.fullAccessDangerConfirm) !== false;
      if (cleansWorktree && force === true && dangerConfirm) {
        return this.requestManualApproval({
          execCtx,
          projectId,
          toolName,
          summary,
          riskLevel: "high",
          dangerousReason: "Force-cleaning a subagent worktree removes dirty/unmerged edits and may delete its branch",
          reason: `Force worktree cleanup via "${toolName}" requires explicit confirmation even in Full Access mode`,
          sessionKey,
          canAlwaysAllow: false,
        });
      }
      return { decision: "allow" };
    }
    if (
      mode === "auto_review" &&
      (mutatesWorktree || isBatchSwarmAdd) &&
      writeVerdict !== "allow" &&
      this.resolveGuardianModelId(input.sessionModelId) !== undefined
    ) {
      const toolArgumentsPreview = buildToolArgumentsPreview(toolArgs);
      const dangerReasons = isDestructiveCleanup
        ? [
            force === true
              ? "Force-cleaning a subagent Git worktree removes dirty/unmerged changes and may delete its branch"
              : "Cleaning a subagent Git worktree removes the worktree and deletes its branch",
          ]
        : createsWorktree
          ? ["Creates an isolated Git worktree and branch"]
          : ["Spawns multiple concurrent Swarm workers"];
      const baseRisk: RiskLevel = isDestructiveCleanup ? "high" : "medium";
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId: input.sessionModelId,
        toolName,
        summary,
        ...(toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview }),
        dangerReasons,
        denyPrefix: `Guardian denied ${toolName}`,
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          riskLevel: maxRiskLevel(baseRisk, guardianSummary.riskLevel),
          reason: `Agent coordination action "${summary}" requires confirmation (${guardianSummary.rationale})`,
          guardian: guardianSummary,
          sessionKey,
          canAlwaysAllow: false,
        }),
      });
    }
    if (mutatesWorktree && mode === "ask" && writeVerdict !== "allow") {
      return this.requestManualApproval({
        execCtx,
        projectId,
        toolName,
        summary,
        riskLevel: isDestructiveCleanup ? "high" : "medium",
        reason: cleansWorktree
          ? `Removing a Git worktree${deleteBranch !== false ? " and deleting its branch" : ""} via "${toolName}" requires confirmation in "ask" mode`
          : `Creating a Git worktree via "${toolName}" requires confirmation in "ask" mode`,
        sessionKey,
        canAlwaysAllow: false,
      });
    }
    if (cleansWorktree && force === true && mode === "workspace_auto" && writeVerdict !== "allow") {
      return this.requestManualApproval({
        execCtx,
        projectId,
        toolName,
        summary,
        riskLevel: "high",
        dangerousReason: "Force-cleaning a subagent worktree removes dirty/unmerged edits and may delete its branch",
        reason: `Force worktree cleanup via "${toolName}" requires confirmation in "workspace_auto" mode`,
        sessionKey,
        canAlwaysAllow: false,
      });
    }
    return { decision: "allow" };
  }

  private async guardNetworkFetch(input: {
    toolName: string;
    url: string;
    summary: string;
    forceAsk: boolean;
    forceAskReason?: string;
    mode: PermissionMode;
    projectId: ProjectId | null;
    sessionModelId: ModelId | undefined;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    toolArgs?: JsonObject;
  }): Promise<ToolGuardDecision> {
    const { toolName, url, summary, forceAsk, forceAskReason, mode, projectId, sessionModelId, execCtx, toolArgs } =
      input;
    let domain = "";
    try {
      domain = new URL(url).hostname
        .replace(/^\[|\]$/g, "")
        .toLowerCase()
        .replace(/\.+$/, "");
    } catch {
      return { decision: "deny", reason: `Blocked invalid fetch URL: "${url}"` };
    }
    if (domain === "") {
      return { decision: "deny", reason: `Blocked invalid fetch URL: "${url}"` };
    }
    const sessionKey = `net:${toolName}:${domain}`;
    const ruleVerdict = this.deps.store.matchDomain(toolName, domain, projectId, execCtx.sessionId, sessionKey);
    if (ruleVerdict === "deny") {
      return { decision: "deny", reason: `Network fetch to "${domain}" blocked by permission deny rule.` };
    }
    if (forceAsk) {
      return this.requestForceAsk({
        execCtx,
        projectId,
        toolName,
        summary,
        domain,
        reason: forceAskReason ?? `Hook requested confirmation before fetching "${domain}"`,
        sessionKey,
      });
    }
    if (mode === "full_access" || mode === "workspace_auto" || ruleVerdict === "allow") {
      return { decision: "allow" };
    }
    if (mode === "auto_review" && this.resolveGuardianModelId(sessionModelId) !== undefined) {
      const toolArgumentsPreview = buildToolArgumentsPreview(toolArgs ?? { url });
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId,
        toolName,
        summary,
        ...(toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview }),
        denyPrefix: "Guardian denied network fetch",
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          domain,
          riskLevel: guardianSummary.riskLevel,
          reason: `Fetching external URL (${domain}) requires confirmation`,
          guardian: guardianSummary,
          sessionKey,
          canAlwaysAllow: true,
        }),
      });
    }
    return this.requestManualApproval({
      execCtx,
      projectId,
      toolName,
      summary,
      domain,
      riskLevel: "low",
      reason: `Fetching external URL (${domain}) requires confirmation in "${mode}" mode`,
      sessionKey,
      canAlwaysAllow: true,
    });
  }

  private async guardMcpTool(input: {
    toolName: string;
    category: "read" | "write" | "execute" | "meta";
    mcpServer: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
    };
    summary: string;
    forceAsk: boolean;
    forceAskReason?: string;
    mode: PermissionMode;
    projectId: ProjectId | null;
    sessionModelId: ModelId | undefined;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    toolArgs?: JsonObject;
  }): Promise<ToolGuardDecision> {
    const {
      toolName,
      category,
      mcpServer,
      annotations,
      summary,
      forceAsk,
      forceAskReason,
      mode,
      projectId,
      sessionModelId,
      execCtx,
      toolArgs,
    } = input;
    const sessionKey = `mcp:${mcpServer}:${toolName}`;
    const ruleVerdict = this.deps.store.matchMcpTool(toolName, mcpServer, projectId, execCtx.sessionId, sessionKey);
    if (ruleVerdict === "deny") {
      return { decision: "deny", reason: `MCP tool "${toolName}" blocked by permission deny rule.` };
    }
    const isDestructive = annotations?.destructiveHint === true;
    const isReadOnlyHint = annotations?.readOnlyHint === true && !isDestructive && category === "read";

    if (forceAsk) {
      return this.requestForceAsk({
        execCtx,
        projectId,
        toolName,
        summary,
        mcpServer,
        riskLevel: isDestructive ? "high" : "medium",
        reason: forceAskReason ?? `Hook requested confirmation for MCP tool "${toolName}"`,
        sessionKey,
      });
    }

    if (mode === "plan") {
      if (!isReadOnlyHint) {
        return {
          decision: "deny",
          reason: `Permission denied: MCP tool "${toolName}" (server "${mcpServer}") is not annotated read-only and is blocked in Plan mode.`,
        };
      }
      // MCP annotations are untrusted server-declared hints: require explicit allow rule or user confirmation in Plan mode.
      if (ruleVerdict === "allow") {
        return { decision: "allow" };
      }
      return this.requestManualApproval({
        execCtx,
        projectId,
        toolName,
        summary,
        mcpServer,
        riskLevel: "medium",
        reason: `MCP tool "${toolName}" on server "${mcpServer}" claims readOnlyHint (untrusted) and requires confirmation in Plan mode`,
        sessionKey,
        canAlwaysAllow: true,
      });
    }

    if (mode === "full_access") {
      const dangerConfirm = this.deps.settings.get(PermissionSettingsKey.fullAccessDangerConfirm) !== false;
      if (isDestructive && dangerConfirm) {
        return this.requestManualApproval({
          execCtx,
          projectId,
          toolName,
          summary,
          mcpServer,
          riskLevel: "high",
          dangerousReason: `MCP server "${mcpServer}" marked "${toolName}" as destructive`,
          reason: `Destructive MCP tool "${toolName}" requires explicit confirmation`,
          sessionKey,
          canAlwaysAllow: false,
        });
      }
      return { decision: "allow" };
    }

    // Never auto-allow solely from untrusted server-declared `readOnlyHint`; require explicit allow rule, Guardian, or approval.
    if (ruleVerdict === "allow" && !isDestructive) {
      return { decision: "allow" };
    }

    const riskLevel: RiskLevel = isDestructive ? "high" : annotations?.openWorldHint === true ? "medium" : "low";
    const reason = isDestructive
      ? `Destructive MCP tool on server "${mcpServer}" requires confirmation`
      : `MCP tool "${toolName}" on server "${mcpServer}" requires confirmation in "${mode}" mode`;

    if (mode === "auto_review" && this.resolveGuardianModelId(sessionModelId) !== undefined) {
      const toolArgumentsPreview = buildToolArgumentsPreview(toolArgs);
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId,
        toolName,
        summary,
        ...(toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview }),
        ...(isDestructive ? { dangerReasons: [`Destructive MCP tool on server "${mcpServer}"`] } : {}),
        denyPrefix: "Guardian denied MCP tool",
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          mcpServer,
          riskLevel: maxRiskLevel(riskLevel, guardianSummary.riskLevel),
          ...(isDestructive ? { dangerousReason: `Destructive MCP tool on server "${mcpServer}"` } : {}),
          reason,
          guardian: guardianSummary,
          sessionKey,
          canAlwaysAllow: !isDestructive,
        }),
      });
    }

    return this.requestManualApproval({
      execCtx,
      projectId,
      toolName,
      summary,
      mcpServer,
      riskLevel,
      ...(isDestructive ? { dangerousReason: `Destructive MCP tool on server "${mcpServer}"` } : {}),
      reason,
      sessionKey,
      canAlwaysAllow: !isDestructive,
    });
  }

  private async guardFileOrGeneral(input: {
    toolName: string;
    isWrite: boolean;
    rawPaths: readonly string[];
    resourceId?: ResourceId;
    summary: string;
    forceAsk?: boolean;
    forceAskReason?: string;
    mode: PermissionMode;
    projectId: ProjectId | null;
    sessionModelId: ModelId | undefined;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    toolArgs?: JsonObject;
    lockedWorktreeRoot?: string;
  }): Promise<ToolGuardDecision> {
    const {
      toolName,
      isWrite,
      rawPaths,
      resourceId,
      summary,
      forceAsk,
      forceAskReason,
      mode,
      projectId,
      sessionModelId,
      execCtx,
      toolArgs,
      lockedWorktreeRoot,
    } = input;
    const access: "read" | "write" = isWrite ? "write" : "read";

    // Direct session-owned resource read (`read({ resourceId })`): allowed in all modes (including Plan) unless denied or forceAsk!
    if (resourceId !== undefined && toolName === "read" && !isWrite) {
      const resSessionKey = `res:${resourceId}`;
      const ruleVerdict = this.deps.store.matchPath(toolName, [], "read", projectId, execCtx.sessionId, resSessionKey);
      if (ruleVerdict === "deny") {
        return { decision: "deny", reason: `Blocked by permission deny rule for ${toolName}.` };
      }
      const resources = this.deps.getResources();
      if (resources?.isOwnedBySession(resourceId, execCtx.sessionId) === true) {
        if (forceAsk === true) {
          return this.requestForceAsk({
            execCtx,
            projectId,
            toolName,
            summary,
            reason: forceAskReason ?? `Hook requested manual confirmation for ${toolName}`,
            sessionKey: resSessionKey,
          });
        }
        return { decision: "allow" };
      }
      return {
        decision: "deny",
        reason: `Blocked resource read: resource "${resourceId}" does not belong to this session.`,
      };
    }

    const resources = this.deps.getResources();
    const resolvedPaths: string[] = [];
    let outsideWorkspace = false;
    let protectedReason: string | undefined;

    for (const raw of rawPaths) {
      const validated = this.deps.tools.validatePath(raw, execCtx.cwd);
      if (!validated.ok) {
        return { decision: "deny", reason: `Blocked unsafe path: ${validated.message}` };
      }
      resolvedPaths.push(validated.realPath);

      // Exempt this session's own offloaded tool outputs & attachment blobs when called via `read({ path })`!
      if (
        !isWrite &&
        toolName === "read" &&
        resources?.isBlobOwnedBySession(validated.realPath, execCtx.sessionId) === true
      ) {
        continue;
      }

      if (
        lockedWorktreeRoot !== undefined &&
        isWrite &&
        !this.deps.tools.isWithinRoot(validated.realPath, lockedWorktreeRoot)
      ) {
        return {
          decision: "deny",
          reason: `Worktree isolation boundary: subagent/worker write to "${raw}" escapes its assigned worktree ("${lockedWorktreeRoot}").`,
        };
      }

      if (!this.deps.tools.isWithinRoot(validated.realPath, execCtx.workspaceRoot)) {
        outsideWorkspace = true;
      }
      const prot = this.deps.tools.classifyProtectedPath(validated.lexicalPath, validated.realPath, {
        workspaceRoot: execCtx.workspaceRoot,
        sokamiDataRoot: execCtx.sokamiDataRoot,
        allowedSessionWorkspace: execCtx.cwd,
      });
      if (prot.protected) {
        protectedReason = prot.reason ?? "Sensitive path";
      }
    }

    const sessionKey = `file:${toolName}:${isWrite ? "w" : "r"}:${resolvedPaths.join("|")}`;
    const ruleVerdict = this.deps.store.matchPath(
      toolName,
      resolvedPaths,
      access,
      projectId,
      execCtx.sessionId,
      sessionKey,
    );
    if (ruleVerdict === "deny") {
      return { decision: "deny", reason: `Blocked by permission deny rule for ${toolName}.` };
    }

    // Fail closed when a non-exempt tool reports zero target paths!
    if (resolvedPaths.length === 0) {
      if (mode === "plan") {
        return {
          decision: "deny",
          reason: `Permission denied: "${toolName}" declared no verifiable target path in Plan mode.`,
        };
      }
      if (forceAsk === true) {
        return this.requestForceAsk({
          execCtx,
          projectId,
          toolName,
          summary,
          riskLevel: "high",
          reason: forceAskReason ?? `Hook requested manual confirmation for ${toolName}`,
          sessionKey,
        });
      }
      if (mode === "full_access" || ruleVerdict === "allow") {
        return { decision: "allow" };
      }
      return this.requestManualApproval({
        execCtx,
        projectId,
        toolName,
        summary,
        riskLevel: "high",
        reason: `Tool "${toolName}" has no verifiable target path and requires confirmation`,
        sessionKey,
        canAlwaysAllow: false,
      });
    }

    const isNormalWorkspaceRead = !isWrite && !outsideWorkspace && protectedReason === undefined;
    const isNormalWorkspaceWrite = isWrite && !outsideWorkspace && protectedReason === undefined;

    if (mode === "plan") {
      if (isWrite) {
        return {
          decision: "deny",
          reason:
            "Permission denied: session is in Plan (read-only) mode. Modifying files is disabled; finish analyzing and call propose_plan instead.",
        };
      }
      if (outsideWorkspace) {
        return {
          decision: "deny",
          reason: "Permission denied: reading files outside the active workspace is disabled in Plan mode.",
        };
      }
      if (protectedReason !== undefined) {
        if (ruleVerdict === "allow" && !forceAsk) return { decision: "allow" };
        return this.requestManualApproval({
          execCtx,
          projectId,
          toolName,
          summary,
          paths: resolvedPaths,
          riskLevel: "high",
          reason: forceAsk
            ? (forceAskReason ?? `Hook requested confirmation for ${toolName}`)
            : `Protected path read in Plan mode (${protectedReason})`,
          sessionKey,
          canAlwaysAllow: !forceAsk,
          pathAccess: "read",
          ...(forceAsk ? { isForceAsk: true } : {}),
        });
      }
      if (forceAsk) {
        return this.requestForceAsk({
          execCtx,
          projectId,
          toolName,
          summary,
          paths: resolvedPaths,
          reason: forceAskReason ?? `Hook requested confirmation for ${toolName}`,
          sessionKey,
        });
      }
      return { decision: "allow" };
    }

    if (forceAsk) {
      return this.requestForceAsk({
        execCtx,
        projectId,
        toolName,
        summary,
        paths: resolvedPaths,
        riskLevel: protectedReason !== undefined ? "high" : "medium",
        reason: forceAskReason ?? `Hook requested confirmation for ${toolName}`,
        sessionKey,
      });
    }

    if (mode === "full_access") {
      const dangerConfirm = this.deps.settings.get(PermissionSettingsKey.fullAccessDangerConfirm) !== false;
      if (isWrite && protectedReason !== undefined && dangerConfirm) {
        return this.requestManualApproval({
          execCtx,
          projectId,
          toolName,
          summary,
          paths: resolvedPaths,
          riskLevel: "high",
          dangerousReason: protectedReason,
          reason: `Protected path write (${protectedReason}) requires explicit confirmation even in Full Access mode`,
          sessionKey,
          canAlwaysAllow: false,
          pathAccess: "write",
        });
      }
      return { decision: "allow" };
    }

    if (isNormalWorkspaceRead) {
      return { decision: "allow" };
    }

    if ((mode === "workspace_auto" || mode === "auto_review") && isNormalWorkspaceWrite) {
      return { decision: "allow" };
    }

    if (ruleVerdict === "allow") {
      return { decision: "allow" };
    }
    if (protectedReason === undefined && this.deps.store.hasSessionAllowDir(execCtx.sessionId, resolvedPaths, access)) {
      return { decision: "allow" };
    }

    const sessionAllowDirs =
      protectedReason === undefined && outsideWorkspace
        ? (() => {
            const dirs: string[] = [];
            for (const p of resolvedPaths) {
              if (this.deps.tools.isWithinRoot(p, execCtx.workspaceRoot)) continue;
              const candidate = resolveDirectoryCandidate(p);
              if (isRootPathPrefix(candidate) || isBroadHomeDir(candidate)) continue;
              const prot = this.deps.tools.classifyProtectedPath(candidate, candidate, {
                workspaceRoot: execCtx.workspaceRoot,
                sokamiDataRoot: execCtx.sokamiDataRoot,
                allowedSessionWorkspace: execCtx.cwd,
              });
              if (prot.protected) continue;
              if (!dirs.includes(candidate)) dirs.push(candidate);
            }
            return dirs.length > 0 ? { dirs, access } : undefined;
          })()
        : undefined;

    const reason =
      protectedReason !== undefined
        ? `Protected path ${access} (${protectedReason})`
        : outsideWorkspace
          ? `Path ${access} outside workspace`
          : `File ${access} requires confirmation in "${mode}" mode`;
    const riskLevel: RiskLevel = protectedReason !== undefined ? "high" : outsideWorkspace ? "high" : "medium";

    if (mode === "auto_review" && this.resolveGuardianModelId(sessionModelId) !== undefined) {
      const contentPreview = isWrite ? buildWriteContentPreview(toolArgs) : undefined;
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId,
        toolName,
        summary,
        paths: resolvedPaths,
        ...(contentPreview === undefined ? {} : { contentPreview }),
        ...(protectedReason === undefined ? {} : { dangerReasons: [protectedReason] }),
        denyPrefix: `Guardian denied ${toolName}`,
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          paths: resolvedPaths,
          riskLevel: maxRiskLevel(riskLevel, guardianSummary.riskLevel),
          reason,
          guardian: guardianSummary,
          sessionKey,
          canAlwaysAllow: true,
          pathAccess: access,
          ...(sessionAllowDirs === undefined ? {} : { sessionAllowDirs }),
        }),
      });
    }

    return this.requestManualApproval({
      execCtx,
      projectId,
      toolName,
      summary,
      paths: resolvedPaths,
      riskLevel,
      reason,
      sessionKey,
      canAlwaysAllow: true,
      pathAccess: access,
      ...(sessionAllowDirs === undefined ? {} : { sessionAllowDirs }),
    });
  }

  private async guardShell(input: {
    toolName: string;
    command: string;
    shell: ShellFlavor;
    cwdPaths: readonly string[];
    summary: string;
    forceAsk?: boolean;
    forceAskReason?: string;
    mode: PermissionMode;
    projectId: ProjectId | null;
    sessionModelId: ModelId | undefined;
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    lockedWorktreeRoot?: string;
  }): Promise<ToolGuardDecision> {
    const {
      toolName,
      command,
      shell,
      cwdPaths,
      summary,
      forceAsk,
      forceAskReason,
      mode,
      projectId,
      sessionModelId,
      execCtx,
      lockedWorktreeRoot,
    } = input;

    let outsideWorkspaceCwd = false;
    let protectedCwdReason: string | undefined;
    let effectiveCwd = execCtx.cwd;
    for (const p of cwdPaths) {
      const v = this.deps.tools.validatePath(p, execCtx.cwd);
      if (!v.ok) return { decision: "deny", reason: `Blocked unsafe working directory: ${v.message}` };
      if (lockedWorktreeRoot !== undefined && !this.deps.tools.isWithinRoot(v.realPath, lockedWorktreeRoot)) {
        return {
          decision: "deny",
          reason: `Worktree isolation boundary: subagent/worker shell working directory "${p}" escapes its assigned worktree ("${lockedWorktreeRoot}").`,
        };
      }
      effectiveCwd = v.realPath;
      if (!this.deps.tools.isWithinRoot(v.realPath, execCtx.workspaceRoot)) {
        outsideWorkspaceCwd = true;
      }
      const prot = this.deps.tools.classifyProtectedPath(v.lexicalPath, v.realPath, {
        workspaceRoot: execCtx.workspaceRoot,
        sokamiDataRoot: execCtx.sokamiDataRoot,
        allowedSessionWorkspace: execCtx.cwd,
      });
      if (prot.protected) {
        protectedCwdReason = prot.reason ?? "Protected working directory";
      }
    }

    const analysis = await analyzeCommand(command, shell);
    const normalizedOutsideCwd = process.platform === "win32" ? effectiveCwd.toLowerCase() : effectiveCwd;
    const effectiveSessionKey = outsideWorkspaceCwd
      ? `${analysis.sessionKey}@outside:${normalizedOutsideCwd}`
      : analysis.sessionKey;

    // Opaque commands MUST still honor explicit user `deny` rules (with shell-specific unescaping)!
    let ruleVerdict: "allow" | "deny" | "none";
    if (analysis.opaque) {
      if (this.deps.store.matchOpaqueCommandDeny(command, projectId, shell)) {
        ruleVerdict = "deny";
      } else if (
        !analysis.danger.dangerous &&
        this.deps.store.hasSessionAllowKey(execCtx.sessionId, effectiveSessionKey)
      ) {
        ruleVerdict = "allow";
      } else {
        ruleVerdict = "none";
      }
    } else {
      ruleVerdict = this.deps.store.matchCommand(analysis.segments, projectId, execCtx.sessionId, effectiveSessionKey);
    }

    if (ruleVerdict === "deny") {
      return { decision: "deny", reason: "Command blocked by a permission deny rule." };
    }

    // Validate every path argument of safe read-only commands against workspace containment & protected paths!
    let safeReadPathIssue: string | undefined;
    if (analysis.allSafeReadOnly) {
      for (const seg of analysis.segments) {
        const extracted = extractCommandPathArgs(seg);
        if (extracted.blockedReason !== undefined) {
          safeReadPathIssue = extracted.blockedReason;
          break;
        }
        for (const rawArg of extracted.paths) {
          const checkArg = stripTrailingWildcardPath(rawArg);
          const validated = this.deps.tools.validatePath(checkArg, effectiveCwd);
          if (!validated.ok) {
            safeReadPathIssue = `Unsafe command path argument ("${rawArg}"): ${validated.message}`;
            break;
          }
          if (!this.deps.tools.isWithinRoot(validated.realPath, execCtx.workspaceRoot)) {
            safeReadPathIssue = `Command targets path outside workspace ("${rawArg}")`;
            break;
          }
          const prot = this.deps.tools.classifyProtectedPath(validated.lexicalPath, validated.realPath, {
            workspaceRoot: execCtx.workspaceRoot,
            sokamiDataRoot: execCtx.sokamiDataRoot,
            allowedSessionWorkspace: execCtx.cwd,
          });
          if (prot.protected) {
            safeReadPathIssue = `Command targets protected path ("${rawArg}": ${prot.reason ?? "protected"})`;
            break;
          }
        }
        if (safeReadPathIssue !== undefined) break;
      }
    }

    // Verified safe read-only command strictly inside non-protected workspace -> auto-allowed in all 5 modes unless forceAsk!
    if (
      !forceAsk &&
      analysis.allSafeReadOnly &&
      !outsideWorkspaceCwd &&
      protectedCwdReason === undefined &&
      safeReadPathIssue === undefined
    ) {
      return { decision: "allow" };
    }

    if (mode === "plan") {
      if (
        forceAsk &&
        analysis.allSafeReadOnly &&
        !outsideWorkspaceCwd &&
        protectedCwdReason === undefined &&
        safeReadPathIssue === undefined
      ) {
        return this.requestForceAsk({
          execCtx,
          projectId,
          toolName,
          summary,
          command,
          reason: forceAskReason ?? "Hook requested confirmation for shell command",
          sessionKey: effectiveSessionKey,
        });
      }
      const detail =
        safeReadPathIssue !== undefined
          ? ` (${safeReadPathIssue})`
          : protectedCwdReason !== undefined
            ? ` (${protectedCwdReason})`
            : "";
      return {
        decision: "deny",
        reason: `Permission denied: only verified workspace read-only shell commands are allowed in Plan mode${detail}. Complete your plan and call propose_plan to switch to execution.`,
      };
    }

    if (forceAsk) {
      return this.requestForceAsk({
        execCtx,
        projectId,
        toolName,
        summary,
        command,
        riskLevel: analysis.danger.dangerous ? analysis.danger.severity : "medium",
        ...(analysis.danger.dangerous ? { dangerousReason: analysis.danger.reasons.join("; ") } : {}),
        reason: forceAskReason ?? "Lifecycle hook requested manual confirmation",
        sessionKey: effectiveSessionKey,
      });
    }

    if (mode === "full_access") {
      const dangerConfirm = this.deps.settings.get(PermissionSettingsKey.fullAccessDangerConfirm) !== false;
      if (analysis.danger.dangerous && analysis.danger.severity === "critical" && dangerConfirm) {
        return this.requestManualApproval({
          execCtx,
          projectId,
          toolName,
          summary,
          command,
          riskLevel: "critical",
          dangerousReason: analysis.danger.reasons.join("; "),
          reason: "Critical destructive command requires explicit confirmation even in Full Access mode",
          sessionKey: effectiveSessionKey,
          canAlwaysAllow: false,
        });
      }
      if (dangerConfirm && !analysis.allSafeReadOnly) {
        const tamperReason = detectFullAccessShellTamper({
          rawCommand: command,
          shell,
          effectiveCwd,
          protectedCwdReason,
          segments: analysis.segments,
          execCtx,
          tools: this.deps.tools,
        });
        if (tamperReason !== undefined) {
          return this.requestManualApproval({
            execCtx,
            projectId,
            toolName,
            summary,
            command,
            riskLevel: "high",
            dangerousReason: tamperReason,
            reason: `Protected target modification (${tamperReason}) requires explicit confirmation even in Full Access mode`,
            sessionKey: effectiveSessionKey,
            canAlwaysAllow: false,
          });
        }
      }
      return { decision: "allow" };
    }

    // Only honor saved allow rules inside the workspace (never bypass `outsideWorkspaceCwd` with a saved `command_prefix`!).
    // An explicit session-scoped approval for this exact outside-workspace command+cwd is still honored via `effectiveSessionKey`.
    const hasExactOutsideSessionAllow =
      outsideWorkspaceCwd && this.deps.store.hasSessionAllowKey(execCtx.sessionId, effectiveSessionKey);
    if (
      ((ruleVerdict === "allow" && !outsideWorkspaceCwd) || hasExactOutsideSessionAllow) &&
      !analysis.danger.dangerous &&
      protectedCwdReason === undefined &&
      safeReadPathIssue === undefined
    ) {
      return { decision: "allow" };
    }

    const riskLevel: RiskLevel = analysis.danger.dangerous
      ? analysis.danger.severity
      : analysis.opaque || outsideWorkspaceCwd || protectedCwdReason !== undefined || safeReadPathIssue !== undefined
        ? "high"
        : "medium";
    const reason = analysis.danger.dangerous
      ? `High-risk command detected: ${analysis.danger.reasons.join("; ")}`
      : safeReadPathIssue !== undefined
        ? safeReadPathIssue
        : protectedCwdReason !== undefined
          ? `Protected working directory (${protectedCwdReason})`
          : analysis.opaque
            ? `Command contains complex/opaque shell syntax (${analysis.opaqueReason ?? "opaque"}) and requires confirmation`
            : outsideWorkspaceCwd
              ? "Shell command targets a working directory outside the workspace"
              : "Shell command may modify state and requires confirmation";

    const canSuggestPrefix =
      analysis.suggestedPrefix !== null &&
      safeReadPathIssue === undefined &&
      protectedCwdReason === undefined &&
      !outsideWorkspaceCwd;

    const commandTokens =
      canSuggestPrefix && !analysis.opaque && analysis.segments.length === 1
        ? (() => {
            const seg = analysis.segments[0];
            if (seg === undefined || seg.tokens.length === 0) return undefined;
            return [seg.executable, ...seg.tokens.slice(1)];
          })()
        : undefined;

    // Static `critical` destructive commands NEVER auto-allow via Guardian; force mandatory manual approval.
    if (
      mode === "auto_review" &&
      riskLevel !== "critical" &&
      this.resolveGuardianModelId(sessionModelId) !== undefined
    ) {
      const extraReasons = [
        ...analysis.danger.reasons,
        ...(safeReadPathIssue === undefined ? [] : [safeReadPathIssue]),
        ...(protectedCwdReason === undefined ? [] : [protectedCwdReason]),
      ];
      return this.reviewWithGuardian({
        execCtx,
        sessionModelId,
        toolName,
        summary,
        command,
        paths: cwdPaths,
        ...(extraReasons.length > 0 ? { dangerReasons: extraReasons } : {}),
        denyPrefix: "Guardian denied command",
        manualApproval: (guardianSummary) => ({
          execCtx,
          projectId,
          toolName,
          summary,
          command,
          riskLevel: maxRiskLevel(riskLevel, guardianSummary.riskLevel),
          ...(analysis.danger.dangerous ? { dangerousReason: analysis.danger.reasons.join("; ") } : {}),
          reason,
          guardian: guardianSummary,
          ...(canSuggestPrefix && analysis.suggestedPrefix !== null
            ? { suggestedPrefix: analysis.suggestedPrefix }
            : {}),
          ...(commandTokens === undefined ? {} : { commandTokens }),
          sessionKey: effectiveSessionKey,
          canAlwaysAllow: canSuggestPrefix,
        }),
      });
    }

    return this.requestManualApproval({
      execCtx,
      projectId,
      toolName,
      summary,
      command,
      riskLevel,
      ...(analysis.danger.dangerous ? { dangerousReason: analysis.danger.reasons.join("; ") } : {}),
      reason,
      ...(canSuggestPrefix && analysis.suggestedPrefix !== null ? { suggestedPrefix: analysis.suggestedPrefix } : {}),
      ...(commandTokens === undefined ? {} : { commandTokens }),
      sessionKey: effectiveSessionKey,
      canAlwaysAllow: canSuggestPrefix,
    });
  }

  private serializeGuardianUsage(usage: ModelUsage | undefined): JsonObject | undefined {
    if (usage === undefined) return undefined;
    const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    const inputTokens = nonNeg(usage.inputTokens);
    const outputTokens = nonNeg(usage.outputTokens);
    const cacheReadTokens = nonNeg(usage.cacheReadTokens);
    const cacheWriteTokens = nonNeg(usage.cacheWriteTokens);
    const reasoningTokens = nonNeg(usage.reasoningTokens);
    if (
      inputTokens === 0 &&
      outputTokens === 0 &&
      cacheReadTokens === 0 &&
      cacheWriteTokens === 0 &&
      reasoningTokens === 0
    ) {
      return undefined;
    }
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    };
  }

  private buildGuardianDetails(
    verdict: "approved" | "denied" | "fallback",
    summary: GuardianReviewSummary,
    extra?: {
      manualDecision?: "allow" | "deny";
      circuitTripped?: boolean;
      modelName?: string;
      usage?: ModelUsage;
    },
  ): JsonObject {
    const serializedUsage = this.serializeGuardianUsage(extra?.usage);
    return {
      guardian: {
        verdict,
        riskLevel: summary.riskLevel,
        userAuthorization: summary.userAuthorization,
        rationale: summary.rationale,
        ...(summary.fallbackToManual === true ? { fallbackToManual: true } : {}),
        ...(summary.fallbackReason === undefined ? {} : { fallbackReason: summary.fallbackReason }),
        ...(extra?.circuitTripped === true ? { circuitTripped: true } : {}),
        ...(extra?.manualDecision === undefined ? {} : { manualDecision: extra.manualDecision }),
        ...(extra?.modelName === undefined ? {} : { modelName: extra.modelName }),
        ...(serializedUsage === undefined ? {} : { usage: serializedUsage }),
      },
    };
  }

  private async reviewWithGuardian(input: {
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    sessionModelId: ModelId | undefined;
    toolName: string;
    summary: string;
    command?: string;
    paths?: readonly string[];
    dangerReasons?: readonly string[];
    contentPreview?: string;
    toolArgumentsPreview?: string;
    denyPrefix: string;
    manualApproval: (guardian: GuardianReviewSummary) => Parameters<PermissionService["requestManualApproval"]>[0];
  }): Promise<ToolGuardDecision> {
    const reviewed = await this.runGuardian({
      execCtx: input.execCtx,
      sessionModelId: input.sessionModelId,
      toolName: input.toolName,
      summary: input.summary,
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.paths === undefined ? {} : { paths: input.paths }),
      ...(input.dangerReasons === undefined ? {} : { dangerReasons: input.dangerReasons }),
      ...(input.contentPreview === undefined ? {} : { contentPreview: input.contentPreview }),
      ...(input.toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview: input.toolArgumentsPreview }),
    });
    const telemetry = {
      ...(reviewed.modelName === undefined ? {} : { modelName: reviewed.modelName }),
      ...(reviewed.usage === undefined ? {} : { usage: reviewed.usage }),
    };
    if (reviewed.cancelled) {
      const serializedUsage = this.serializeGuardianUsage(reviewed.usage);
      const steered = isSteeredAbort(input.execCtx.signal, input.execCtx.steerSignal);
      return {
        decision: "deny",
        reason: steered ? "Guardian review interrupted by user steering message." : "Guardian review cancelled.",
        outcome: "interrupted",
        ...(serializedUsage === undefined
          ? {}
          : {
              details: {
                guardian: {
                  ...(reviewed.modelName === undefined ? {} : { modelName: reviewed.modelName }),
                  usage: serializedUsage,
                },
              },
            }),
      };
    }
    if (reviewed.action === "allow") {
      return {
        decision: "allow",
        details: this.buildGuardianDetails("approved", reviewed.summary, telemetry),
      };
    }
    if (reviewed.action === "deny") {
      return {
        decision: "deny",
        reason: `${input.denyPrefix}: ${reviewed.summary.rationale}`,
        details: this.buildGuardianDetails("denied", reviewed.summary, {
          ...telemetry,
          ...(reviewed.circuitTripped === true ? { circuitTripped: true } : {}),
        }),
      };
    }
    const manual = await this.requestManualApproval(input.manualApproval(reviewed.summary));
    if (manual.decision === "deny" && manual.outcome === "interrupted") {
      return {
        ...manual,
        details: this.buildGuardianDetails("fallback", reviewed.summary, telemetry),
      };
    }
    return {
      ...manual,
      details: this.buildGuardianDetails("fallback", reviewed.summary, {
        ...telemetry,
        manualDecision: manual.decision,
      }),
    };
  }

  private async runGuardian(input: {
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    sessionModelId: ModelId | undefined;
    toolName: string;
    summary: string;
    command?: string;
    paths?: readonly string[];
    dangerReasons?: readonly string[];
    contentPreview?: string;
    toolArgumentsPreview?: string;
  }) {
    const rawGuardianModel = this.deps.settings.get(PermissionSettingsKey.guardianModel);
    const guardianModelId =
      typeof rawGuardianModel === "string" && isId("mdl", rawGuardianModel) ? rawGuardianModel : null;
    const rawReasoning = this.deps.settings.get(PermissionSettingsKey.guardianReasoning);
    const reasoning: ReasoningLevel =
      typeof rawReasoning === "string" && VALID_REASONING_LEVELS.has(rawReasoning as ReasoningLevel)
        ? (rawReasoning as ReasoningLevel)
        : "off";
    const rawTimeout = this.deps.settings.get(PermissionSettingsKey.guardianTimeoutMs);
    const timeoutMs = typeof rawTimeout === "number" && rawTimeout >= 5_000 ? rawTimeout : 90_000;
    const afterSeq = this.guardian.getLastEventSeq(input.execCtx.sessionId);
    const contextItems = this.deps.getSessions()?.recentContextForGuardian(input.execCtx.sessionId, afterSeq) ?? [];
    const effectiveSignal = combineAbortSignals(input.execCtx.signal, input.execCtx.steerSignal);

    input.execCtx.onPhase?.("guardian_reviewing");
    try {
      return await this.guardian.review({
        sessionId: input.execCtx.sessionId,
        turnId: input.execCtx.turnId,
        ...(input.sessionModelId === undefined ? {} : { sessionModelId: input.sessionModelId }),
        guardianModelId,
        reasoning,
        timeoutMs,
        contextItems,
        toolName: input.toolName,
        summary: input.summary,
        ...(input.command === undefined ? {} : { command: input.command }),
        ...(input.paths === undefined ? {} : { paths: input.paths }),
        ...(input.dangerReasons === undefined ? {} : { dangerReasons: input.dangerReasons }),
        ...(input.contentPreview === undefined ? {} : { contentPreview: input.contentPreview }),
        ...(input.toolArgumentsPreview === undefined ? {} : { toolArgumentsPreview: input.toolArgumentsPreview }),
        signal: effectiveSignal,
      });
    } finally {
      input.execCtx.onPhase?.(null);
    }
  }

  private async requestManualApproval(input: {
    execCtx: Parameters<ToolGuard>[0]["ctx"];
    projectId: ProjectId | null;
    toolName: string;
    summary: string;
    command?: string;
    paths?: string[];
    domain?: string;
    mcpServer?: string;
    riskLevel: RiskLevel;
    dangerousReason?: string;
    reason: string;
    guardian?: GuardianReviewSummary;
    suggestedPrefix?: string[];
    commandTokens?: readonly string[];
    sessionKey: string;
    canAlwaysAllow: boolean;
    isForceAsk?: boolean;
    sessionAllowDirs?: { dirs: string[]; access: "read" | "write" | "any" };
    pathAccess?: "read" | "write";
  }): Promise<ToolGuardDecision> {
    const effectiveSignal = combineAbortSignals(input.execCtx.signal, input.execCtx.steerSignal);
    const outcome = await this.enqueueInteractive(
      input.execCtx.sessionId,
      effectiveSignal,
      () => ({ decision: "cancelled" as const }),
      async () => {
        if (effectiveSignal.aborted) {
          return { decision: "cancelled" as const };
        }
        // Re-check session allowlist & session directory grants (never bypass critical destructive commands or forced-ask hooks!).
        if (input.canAlwaysAllow && input.riskLevel !== "critical" && input.isForceAsk !== true) {
          if (this.deps.store.hasSessionAllowKey(input.execCtx.sessionId, input.sessionKey)) {
            return { decision: "allow_session" as const };
          }
          if (
            input.sessionAllowDirs !== undefined &&
            input.paths !== undefined &&
            input.paths.length > 0 &&
            input.sessionAllowDirs.access !== "any" &&
            this.deps.store.hasSessionAllowDir(input.execCtx.sessionId, input.paths, input.sessionAllowDirs.access)
          ) {
            return { decision: "allow_session" as const };
          }
        }
        const approvalId = newId("apr", this.now());
        const pending: PendingApproval = {
          id: approvalId,
          sessionId: input.execCtx.sessionId,
          turnId: input.execCtx.turnId,
          toolName: input.toolName,
          summary: input.summary,
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(input.paths === undefined ? {} : { paths: input.paths }),
          ...(input.domain === undefined ? {} : { domain: input.domain }),
          ...(input.mcpServer === undefined ? {} : { mcpServer: input.mcpServer }),
          riskLevel: input.riskLevel,
          ...(input.dangerousReason === undefined ? {} : { dangerousReason: input.dangerousReason }),
          reason: input.reason,
          ...(input.guardian === undefined ? {} : { guardian: input.guardian }),
          ...(input.suggestedPrefix === undefined ? {} : { suggestedPrefix: input.suggestedPrefix }),
          canAllowSession: input.isForceAsk !== true && input.riskLevel !== "critical",
          canAlwaysAllow: input.canAlwaysAllow && input.isForceAsk !== true && input.riskLevel !== "critical",
          createdAt: this.now(),
        };

        const sessions = this.deps.getSessions();
        sessions?.recordApprovalRequested?.(input.execCtx.sessionId, input.execCtx.turnId, {
          approvalId,
          toolName: input.toolName,
          summary: input.summary,
          riskLevel: input.riskLevel,
          reason: input.reason,
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(input.paths === undefined ? {} : { paths: input.paths }),
        });

        input.execCtx.onPhase?.("awaiting_approval");
        try {
          return await this.awaitAbortablePending(
            this.pendingApprovals,
            approvalId,
            input.execCtx.sessionId,
            effectiveSignal,
            {
              makeWaiter: (resolve) => ({
                pending,
                sessionKey: input.sessionKey,
                projectId: input.projectId,
                ...(input.sessionAllowDirs === undefined ? {} : { sessionAllowDirs: input.sessionAllowDirs }),
                ...(input.pathAccess === undefined ? {} : { pathAccess: input.pathAccess }),
                ...(input.commandTokens === undefined ? {} : { commandTokens: input.commandTokens }),
                resolve,
              }),
              onAbort: () => {
                sessions?.recordApprovalResolved?.(input.execCtx.sessionId, input.execCtx.turnId, {
                  approvalId,
                  decision: "cancelled",
                });
                this.deps.rpc.notify("approval/resolved", {
                  approvalId,
                  sessionId: input.execCtx.sessionId,
                  decision: "cancelled",
                });
                return { decision: "cancelled" as const };
              },
              onRequested: () => {
                this.deps.rpc.notify("approval/requested", { approval: pending });
                this.notifyObserver("onApprovalRequested", () => this.deps.onApprovalRequested?.(pending));
              },
            },
          );
        } finally {
          input.execCtx.onPhase?.(null);
        }
      },
    );

    if (outcome.decision === "cancelled") {
      const steered = isSteeredAbort(input.execCtx.signal, input.execCtx.steerSignal);
      return {
        decision: "deny",
        reason: steered ? "Approval interrupted by user steering message." : "Approval cancelled.",
        outcome: "interrupted",
      };
    }
    if (outcome.decision === "deny") {
      const extra = outcome.reason?.trim();
      return {
        decision: "deny",
        reason:
          extra !== undefined && extra !== ""
            ? `User denied ${input.toolName}: ${extra}`
            : `User denied ${input.toolName}.`,
        outcome: "denied",
      };
    }
    return { decision: "allow" };
  }

  /** Serializes interactive user prompts per session while allowing immediate abort even while queued! */
  private enqueueInteractive<T>(
    sessionId: SessionId,
    signal: AbortSignal,
    onAborted: () => T,
    task: () => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) {
      return Promise.resolve(onAborted());
    }
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();

    let releaseTurn!: () => void;
    const myTurnDone = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const nextTail = prev.catch(() => {}).then(() => myTurnDone);
    this.sessionQueues.set(sessionId, nextTail);
    void nextTail.finally(() => {
      if (this.sessionQueues.get(sessionId) === nextTail) {
        this.sessionQueues.delete(sessionId);
      }
    });

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        releaseTurn();
        resolve(value);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        releaseTurn();
        reject(error);
      };
      const handleAbort = (): void => {
        finish(onAborted());
      };
      signal.addEventListener("abort", handleAbort, { once: true });

      void prev
        .catch(() => {})
        .then(async () => {
          if (settled || signal.aborted) {
            finish(onAborted());
            return;
          }
          try {
            const result = await task();
            finish(result);
          } catch (error) {
            fail(error);
          }
        });
    });
  }
}
