// SwarmService (`ctx.swarm`): persistent multi-agent teams, shared `@mention` peer-to-peer message board,
// sharded task board, Git worktree isolation, live model switching, and stall watchdog.

import type { StatementSync } from "node:sqlite";
import { type Context, Service } from "@deepseek-ai/cordis";
import {
  isId,
  isSokamiError,
  type ModelId,
  newId,
  type ProjectId,
  type SessionId,
  SokamiError,
  type StepId,
  type SwarmId,
  type SwarmMessageId,
  type SwarmTaskId,
} from "@sokami/contracts";
import type { GitService } from "@sokami/host-git";
import type { ModelService } from "@sokami/host-models";
import type { ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { PermissionService } from "@sokami/host-permissions";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { HostActivitySummary } from "@sokami/host-platform/protocol";
import type { RpcService } from "@sokami/host-rpc";
import type { ExecutionTarget, SessionService } from "@sokami/host-sessions";
import type { ExecutionStopReceipt, SessionSummary, SessionWorktreeInfo } from "@sokami/host-sessions/protocol";
import type { SettingsService } from "@sokami/host-settings";
import type { StorageService } from "@sokami/host-storage";
import type { ToolDefinition, ToolResult, ToolScopeContext } from "@sokami/host-tools";
import { z } from "zod";
import { expandWorkerNames, normalizeMemberName, parseMentions, wouldCreateTaskCycle } from "./mentions.ts";
import { SWARM_MIGRATIONS } from "./migrations.ts";
import {
  SwarmErrorCode,
  type SwarmMember,
  type SwarmMemberState,
  type SwarmMessage,
  type SwarmSenderKind,
  SwarmSettingsKey,
  type SwarmSnapshot,
  type SwarmStats,
  type SwarmSummary,
  type SwarmTask,
  type SwarmTaskStatus,
  type SwarmTeam,
  type SwarmWorkspaceInput,
  type SwarmWorkspaceMode,
} from "./protocol.ts";

const DEFAULT_MAX_WORKERS = 8;
const MAX_WORKERS_HARD_CAP = 24;
const DEFAULT_MAX_DEPTH = 3;
const MAX_DEPTH_HARD_CAP = 8;
const DEFAULT_STALL_THRESHOLD_SEC = 180;
const WATCHDOG_INTERVAL_MS = 30_000;
const MAX_CONSECUTIVE_NUDGES = 2;
const MAX_CONSECUTIVE_AUTO_WAKEUPS = 30;
const DEFAULT_COALESCE_MS = 350;
const DEFAULT_MAX_COALESCE_MS = 1_500;
const MAX_DELIVERY_RETRIES = 12;
const MAX_COMPACTION_WAIT_MS = 120_000;
const MAX_DELIVERY_CHARS = 48_000;
const ACTIVITY_TOUCH_THROTTLE_MS = 10_000;
const DEFAULT_MESSAGE_LIMIT = 200;
const MAX_MESSAGE_BODY_CHARS = 32_000;

const PERMANENT_DELIVERY_ERROR_CODES = new Set([
  "session.not_found",
  "turn.executor_unavailable",
  "turn.model_unavailable",
  "turn.protocol_unsupported",
  "turn.reasoning_unsupported",
  "model.not_found",
  "model.unavailable",
]);

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  ask: 1,
  workspace_auto: 2,
  auto_review: 3,
  full_access: 4,
};

function strictestPermissionMode(
  a: PermissionMode | undefined,
  b: PermissionMode | undefined,
): PermissionMode | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

export interface SwarmServiceDeps {
  readonly storage: Pick<StorageService, "migrate" | "prepare" | "transaction">;
  readonly sessions: Pick<
    SessionService,
    | "getSummary"
    | "create"
    | "rename"
    | "setModel"
    | "stopTurn"
    | "stopExecutionSet"
    | "appendContextMessage"
    | "startTurn"
  > &
    Partial<
      Pick<
        SessionService,
        | "isRunning"
        | "isCompacting"
        | "startSystemTurn"
        | "deliverTurnContext"
        | "createSubagentFork"
        | "delete"
        | "updateMeta"
      >
    >;
  readonly getPermissions: () => Pick<PermissionService, "getMode" | "initSessionMode" | "listPending"> | undefined;
  readonly getModels: () => Pick<ModelService, "listProviders" | "getModel"> | undefined;
  readonly getGit: () =>
    | (Pick<GitService, "createManagedWorktree" | "cleanupManagedWorktree"> &
        Partial<Pick<GitService, "inspectWorktree" | "integrateWorktree">>)
    | undefined;
  readonly getSettings: () => Pick<SettingsService, "get"> | undefined;
  readonly getRpc: () => Pick<RpcService, "notify"> | undefined;
  readonly onActivityChanged?: () => void;
  readonly now?: () => number;
  readonly coalesceMs?: number;
  readonly maxCoalesceMs?: number;
  readonly watchdogIntervalMs?: number;
  readonly deferReplayUntilReady?: boolean;
}

interface TeamRow {
  id: string;
  root_session_id: string;
  project_id: string | null;
  title: string;
  status: string;
  stall_threshold_ms: number;
  last_nudge_at: number | null;
  last_nudge_seq: number;
  consecutive_nudges: number;
  consecutive_auto_wakeups: number;
  created_at: number;
  updated_at: number;
}

interface MemberRow {
  swarm_id: string;
  name: string;
  role: string;
  session_id: string;
  added_by: string;
  workspace_mode: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base_branch: string | null;
  brief: string;
  slice_target: string | null;
  state: string;
  last_activity_at: number;
  created_at: number;
  killed_at: number | null;
}

interface MessageRow {
  id: string;
  swarm_id: string;
  seq: number;
  sender_name: string;
  sender_kind: string;
  body: string;
  mentions_json: string;
  channel: string;
  thread_id: string | null;
  request_id: string | null;
  deleted_at: number | null;
  created_at: number;
}

interface OutboxRow {
  session_id: string;
  swarm_id: string;
  member_name: string;
  last_delivered_seq: number;
  pending_from_seq: number;
  pending_to_seq: number;
  intro_header: string | null;
  retry_count: number;
  updated_at: number;
}

interface TaskRow {
  id: string;
  swarm_id: string;
  title: string;
  description: string;
  slice_target: string | null;
  status: string;
  assignee: string | null;
  depends_on_json: string;
  note: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface PendingDelivery {
  readonly swarmId: SwarmId;
  readonly memberName: string;
  readonly messages: SwarmMessage[];
  introHeader?: string;
  firstQueuedAt: number;
  compactionSince: number | null;
  retries: number;
}

interface BufferedDelivery {
  readonly swarmId: SwarmId;
  readonly memberName: string;
  readonly messages: SwarmMessage[];
  readonly introHeader?: string;
}

function safeJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function toolErr(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true, outcome: "error" };
}

function normalizeWorkspaceMode(input?: SwarmWorkspaceInput): SwarmWorkspaceMode {
  if (input === "share" || input === "branch" || input === "worktree") return "worktree";
  return "inherit";
}

function asTaskStatus(raw: string): SwarmTaskStatus {
  if (raw === "pending" || raw === "in_progress" || raw === "blocked" || raw === "done" || raw === "failed") {
    return raw;
  }
  return "pending";
}

const manageToolSchema = z
  .strictObject({
    action: z.enum(["title", "status", "models", "add", "model", "stop", "kill", "close", "integrate"]),
    title: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(40).optional(),
    brief: z.string().min(1).max(16_000).optional(),
    model: z.string().min(1).max(160).optional(),
    reasoning: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    workspace: z.enum(["inherit", "share", "branch", "worktree"]).optional(),
    fork: z.string().min(1).max(40).optional(),
    n: z.number().int().min(1).max(16).optional(),
    tasks: z.array(z.string().min(1).max(400)).min(1).max(16).optional(),
    cleanupWorktree: z.boolean().optional(),
    force: z.boolean().optional(),
    resume: z.boolean().optional(),
    targetBranch: z.string().min(1).max(160).optional(),
    strategy: z.enum(["merge", "squash", "cherry_pick", "patch"]).optional(),
  })
  .refine((v) => !(v.n !== undefined && v.tasks !== undefined), {
    message: "Specify either `n` or `tasks`, not both.",
  });

const postToolSchema = z.strictObject({
  body: z.string().min(1).max(MAX_MESSAGE_BODY_CHARS),
  channel: z.string().min(1).max(64).optional(),
  threadId: z.string().min(1).max(128).optional(),
  requestId: z.string().min(1).max(128).optional(),
});

const readBoardToolSchema = z.strictObject({
  sinceSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  member: z.string().min(1).max(40).optional(),
  channel: z.string().min(1).max(64).optional(),
  threadId: z.string().min(1).max(128).optional(),
});

const taskToolSchema = z.strictObject({
  action: z.enum(["list", "create", "claim", "update", "delete"]).optional(),
  taskId: z.custom<SwarmTaskId>((v) => isId("stk", v)).optional(),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(8_000).optional(),
  sliceTarget: z.string().max(400).nullable().optional(),
  status: z.enum(["pending", "in_progress", "blocked", "done", "failed"]).optional(),
  assignee: z.string().max(40).nullable().optional(),
  dependsOn: z
    .array(z.custom<SwarmTaskId>((v) => isId("stk", v)))
    .max(24)
    .optional(),
  note: z.string().max(2_000).nullable().optional(),
});

/** `ctx.swarm`: manages multi-agent Swarm teams, shared message boards, tasks, worktrees, and watchdog checks. */
export class SwarmService extends Service {
  private readonly deps: SwarmServiceDeps;
  private readonly now: () => number;
  private readonly coalesceMs: number;
  private readonly maxCoalesceMs: number;
  private readonly pendingDeliveries = new Map<SessionId, PendingDelivery>();
  private readonly bufferedDeliveries = new Map<SessionId, BufferedDelivery>();
  private readonly deliveryTimers = new Map<SessionId, ReturnType<typeof setTimeout>>();
  private readonly pendingNames = new Map<SwarmId, Set<string>>();
  private readonly closingTeams = new Set<SwarmId>();
  private readonly killingSessions = new Map<SessionId, number>();
  private readonly lastActivityTouch = new Map<SessionId, number>();
  private readonly startedAt: number;
  private inFlightWorktreeOps = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  // Prepared statements
  private readonly stmtInsertTeam: StatementSync;
  private readonly stmtGetTeamById: StatementSync;
  private readonly stmtGetActiveTeamByRoot: StatementSync;
  private readonly stmtGetLatestTeamByRoot: StatementSync;
  private readonly stmtListTeamsByRoot: StatementSync;
  private readonly stmtListTeamsAll: StatementSync;
  private readonly stmtListTeamsActive: StatementSync;
  private readonly stmtListTeamsByProjectAll: StatementSync;
  private readonly stmtListTeamsByProjectActive: StatementSync;
  private readonly stmtListActiveTeams: StatementSync;
  private readonly stmtUpdateTeamTitle: StatementSync;
  private readonly stmtUpdateTeamStatus: StatementSync;
  private readonly stmtUpdateTeamNudge: StatementSync;
  private readonly stmtSetTeamAutoWakeups: StatementSync;
  private readonly stmtResetTeamUserBudget: StatementSync;
  private readonly stmtClearProject: StatementSync;
  private readonly stmtTouchTeam: StatementSync;
  private readonly stmtDeleteTeam: StatementSync;

  private readonly stmtInsertMember: StatementSync;
  private readonly stmtGetMember: StatementSync;
  private readonly stmtGetActiveMemberBySession: StatementSync;
  private readonly stmtGetLatestMemberBySession: StatementSync;
  private readonly stmtListMembers: StatementSync;
  private readonly stmtUpdateMemberState: StatementSync;
  private readonly stmtTouchMemberActivity: StatementSync;
  private readonly stmtKillMember: StatementSync;
  private readonly stmtClearMemberWorktree: StatementSync;
  private readonly stmtNormalizeStaleWorking: StatementSync;

  private readonly stmtNextSeq: StatementSync;
  private readonly stmtInsertMessage: StatementSync;
  private readonly stmtGetMessageByRequestId: StatementSync;
  private readonly stmtListMessages: StatementSync;
  private readonly stmtListMessagesBefore: StatementSync;
  private readonly stmtListMessagesSince: StatementSync;
  private readonly stmtListMessagesSinceBySender: StatementSync;
  private readonly stmtListMessagesInRange: StatementSync;
  private readonly stmtCountMessages: StatementSync;
  private readonly stmtLatestMessageMeta: StatementSync;

  private readonly stmtUpsertOutbox: StatementSync;
  private readonly stmtDeleteOutbox: StatementSync;
  private readonly stmtListOutbox: StatementSync;

  private readonly stmtInsertTask: StatementSync;
  private readonly stmtGetTask: StatementSync;
  private readonly stmtListTasks: StatementSync;
  private readonly stmtUpdateTask: StatementSync;
  private readonly stmtUpdateTaskDeps: StatementSync;
  private readonly stmtDeleteTask: StatementSync;

  constructor(ctx: Context, deps: SwarmServiceDeps) {
    super(ctx, "swarm");
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.coalesceMs = deps.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.maxCoalesceMs = deps.maxCoalesceMs ?? Math.max(this.coalesceMs * 4, DEFAULT_MAX_COALESCE_MS);

    deps.storage.migrate("swarm", SWARM_MIGRATIONS);

    this.stmtInsertTeam = deps.storage.prepare(
      `INSERT INTO swarm_team
        (id, root_session_id, project_id, title, status, stall_threshold_ms, last_nudge_at, last_nudge_seq, consecutive_nudges, consecutive_auto_wakeups, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, NULL, 0, 0, 0, ?, ?)`,
    );
    this.stmtGetTeamById = deps.storage.prepare(`SELECT * FROM swarm_team WHERE id = ?`);
    this.stmtGetActiveTeamByRoot = deps.storage.prepare(
      `SELECT * FROM swarm_team WHERE root_session_id = ? AND status = 'active' LIMIT 1`,
    );
    this.stmtGetLatestTeamByRoot = deps.storage.prepare(
      `SELECT * FROM swarm_team WHERE root_session_id = ? ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`,
    );
    this.stmtListTeamsByRoot = deps.storage.prepare(`SELECT * FROM swarm_team WHERE root_session_id = ?`);
    this.stmtListTeamsAll = deps.storage.prepare(`SELECT * FROM swarm_team ORDER BY updated_at DESC LIMIT 200`);
    this.stmtListTeamsActive = deps.storage.prepare(
      `SELECT * FROM swarm_team WHERE status = 'active' ORDER BY updated_at DESC LIMIT 200`,
    );
    this.stmtListTeamsByProjectAll = deps.storage.prepare(
      `SELECT * FROM swarm_team WHERE project_id = ? ORDER BY updated_at DESC LIMIT 200`,
    );
    this.stmtListTeamsByProjectActive = deps.storage.prepare(
      `SELECT * FROM swarm_team WHERE project_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 200`,
    );
    this.stmtListActiveTeams = deps.storage.prepare(`SELECT * FROM swarm_team WHERE status = 'active'`);
    this.stmtUpdateTeamTitle = deps.storage.prepare(`UPDATE swarm_team SET title = ?, updated_at = ? WHERE id = ?`);
    this.stmtUpdateTeamStatus = deps.storage.prepare(`UPDATE swarm_team SET status = ?, updated_at = ? WHERE id = ?`);
    this.stmtUpdateTeamNudge = deps.storage.prepare(
      `UPDATE swarm_team SET last_nudge_at = ?, last_nudge_seq = ?, consecutive_nudges = ?, updated_at = ? WHERE id = ?`,
    );
    this.stmtSetTeamAutoWakeups = deps.storage.prepare(
      `UPDATE swarm_team SET consecutive_auto_wakeups = ?, updated_at = ? WHERE id = ?`,
    );
    this.stmtResetTeamUserBudget = deps.storage.prepare(
      `UPDATE swarm_team SET consecutive_auto_wakeups = 0, consecutive_nudges = 0, updated_at = ? WHERE id = ?`,
    );
    this.stmtClearProject = deps.storage.prepare(
      `UPDATE swarm_team SET project_id = NULL, updated_at = ? WHERE project_id = ?`,
    );
    this.stmtTouchTeam = deps.storage.prepare(`UPDATE swarm_team SET updated_at = ? WHERE id = ?`);
    this.stmtDeleteTeam = deps.storage.prepare(`DELETE FROM swarm_team WHERE id = ?`);

    this.stmtInsertMember = deps.storage.prepare(
      `INSERT INTO swarm_member
        (swarm_id, name, role, session_id, added_by, workspace_mode, worktree_path, worktree_branch, worktree_base_branch, brief, slice_target, state, last_activity_at, created_at, killed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    this.stmtGetMember = deps.storage.prepare(`SELECT * FROM swarm_member WHERE swarm_id = ? AND name = ?`);
    this.stmtGetActiveMemberBySession = deps.storage.prepare(
      `SELECT m.* FROM swarm_member m
       JOIN swarm_team t ON t.id = m.swarm_id
       WHERE m.session_id = ? AND t.status = 'active'
       ORDER BY m.created_at DESC LIMIT 1`,
    );
    this.stmtGetLatestMemberBySession = deps.storage.prepare(
      `SELECT m.* FROM swarm_member m
       JOIN swarm_team t ON t.id = m.swarm_id
       WHERE m.session_id = ?
       ORDER BY CASE WHEN t.status = 'active' THEN 0 ELSE 1 END, t.created_at DESC LIMIT 1`,
    );
    this.stmtListMembers = deps.storage.prepare(
      `SELECT * FROM swarm_member WHERE swarm_id = ? ORDER BY CASE WHEN role = 'coordinator' THEN 0 ELSE 1 END, created_at ASC, name ASC`,
    );
    this.stmtUpdateMemberState = deps.storage.prepare(
      `UPDATE swarm_member SET state = ?, last_activity_at = ? WHERE swarm_id = ? AND name = ? AND state != 'killed'`,
    );
    this.stmtTouchMemberActivity = deps.storage.prepare(
      `UPDATE swarm_member SET last_activity_at = ? WHERE swarm_id = ? AND name = ? AND state != 'killed'`,
    );
    this.stmtKillMember = deps.storage.prepare(
      `UPDATE swarm_member SET state = 'killed', killed_at = ?, last_activity_at = ? WHERE swarm_id = ? AND name = ? AND state != 'killed'`,
    );
    this.stmtClearMemberWorktree = deps.storage.prepare(
      `UPDATE swarm_member SET worktree_path = NULL, worktree_branch = NULL, worktree_base_branch = NULL WHERE swarm_id = ? AND name = ?`,
    );
    this.stmtNormalizeStaleWorking = deps.storage.prepare(
      `UPDATE swarm_member SET state = 'stopped' WHERE state = 'working'`,
    );

    this.stmtNextSeq = deps.storage.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM swarm_message WHERE swarm_id = ?`,
    );
    this.stmtInsertMessage = deps.storage.prepare(
      `INSERT INTO swarm_message (id, swarm_id, seq, sender_name, sender_kind, body, mentions_json, channel, thread_id, request_id, deleted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    this.stmtGetMessageByRequestId = deps.storage.prepare(
      `SELECT * FROM swarm_message WHERE swarm_id = ? AND request_id = ? LIMIT 1`,
    );
    this.stmtListMessages = deps.storage.prepare(
      `SELECT * FROM (SELECT * FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`,
    );
    this.stmtListMessagesBefore = deps.storage.prepare(
      `SELECT * FROM (SELECT * FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL AND seq < ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`,
    );
    this.stmtListMessagesSince = deps.storage.prepare(
      `SELECT * FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?`,
    );
    this.stmtListMessagesSinceBySender = deps.storage.prepare(
      `SELECT * FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL AND seq > ? AND sender_name = ? ORDER BY seq ASC LIMIT ?`,
    );
    this.stmtListMessagesInRange = deps.storage.prepare(
      `SELECT * FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL AND seq >= ? AND seq <= ? ORDER BY seq ASC`,
    );
    this.stmtCountMessages = deps.storage.prepare(
      `SELECT COUNT(*) AS cnt FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL`,
    );
    this.stmtLatestMessageMeta = deps.storage.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq, COALESCE(MAX(created_at), 0) AS max_ts FROM swarm_message WHERE swarm_id = ? AND deleted_at IS NULL`,
    );

    this.stmtUpsertOutbox = deps.storage.prepare(
      `INSERT INTO swarm_delivery_outbox
        (session_id, swarm_id, member_name, last_delivered_seq, pending_from_seq, pending_to_seq, intro_header, retry_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         swarm_id = excluded.swarm_id,
         member_name = excluded.member_name,
         last_delivered_seq = MAX(swarm_delivery_outbox.last_delivered_seq, excluded.last_delivered_seq),
         pending_from_seq = MIN(swarm_delivery_outbox.pending_from_seq, excluded.pending_from_seq),
         pending_to_seq = MAX(swarm_delivery_outbox.pending_to_seq, excluded.pending_to_seq),
         intro_header = COALESCE(swarm_delivery_outbox.intro_header, excluded.intro_header),
         retry_count = excluded.retry_count,
         updated_at = excluded.updated_at`,
    );
    this.stmtDeleteOutbox = deps.storage.prepare(`DELETE FROM swarm_delivery_outbox WHERE session_id = ?`);
    this.stmtListOutbox = deps.storage.prepare(`SELECT * FROM swarm_delivery_outbox ORDER BY updated_at ASC`);

    this.stmtInsertTask = deps.storage.prepare(
      `INSERT INTO swarm_task (id, swarm_id, title, description, slice_target, status, assignee, depends_on_json, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?, ?)`,
    );
    this.stmtGetTask = deps.storage.prepare(`SELECT * FROM swarm_task WHERE swarm_id = ? AND id = ?`);
    this.stmtListTasks = deps.storage.prepare(
      `SELECT * FROM swarm_task WHERE swarm_id = ? ORDER BY created_at ASC, id ASC`,
    );
    this.stmtUpdateTask = deps.storage.prepare(
      `UPDATE swarm_task SET title = ?, description = ?, slice_target = ?, status = ?, assignee = ?, depends_on_json = ?, note = ?, updated_at = ? WHERE swarm_id = ? AND id = ?`,
    );
    this.stmtUpdateTaskDeps = deps.storage.prepare(
      `UPDATE swarm_task SET depends_on_json = ?, updated_at = ? WHERE swarm_id = ? AND id = ?`,
    );
    this.stmtDeleteTask = deps.storage.prepare(`DELETE FROM swarm_task WHERE swarm_id = ? AND id = ?`);

    // Recover after Host restart: no turn survives a Host exit, so any previously 'working' member starts 'stopped'.
    this.stmtNormalizeStaleWorking.run();
    if (deps.deferReplayUntilReady !== true) {
      this.replayPendingOutbox();
    }

    const intervalMs = deps.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS;
    if (intervalMs > 0) {
      this.watchdogTimer = setInterval(() => {
        if (!this.disposed) {
          try {
            this.runWatchdogTick();
          } catch (error) {
            this.ctx.logger.warn("swarm watchdog tick failed", { error });
          }
        }
      }, intervalMs);
      this.watchdogTimer.unref?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    for (const timer of this.deliveryTimers.values()) clearTimeout(timer);
    this.deliveryTimers.clear();
    this.pendingDeliveries.clear();
    this.bufferedDeliveries.clear();
    this.pendingNames.clear();
    this.killingSessions.clear();
    this.lastActivityTouch.clear();
    this.inFlightWorktreeOps = 0;
    this.deps.onActivityChanged?.();
  }

  private isKilling(sessionId: SessionId): boolean {
    return (this.killingSessions.get(sessionId) ?? 0) > 0;
  }

  private enterKill(sessionId: SessionId): void {
    this.killingSessions.set(sessionId, (this.killingSessions.get(sessionId) ?? 0) + 1);
  }

  private leaveKill(sessionId: SessionId): void {
    const next = (this.killingSessions.get(sessionId) ?? 1) - 1;
    if (next <= 0) this.killingSessions.delete(sessionId);
    else this.killingSessions.set(sessionId, next);
  }

  private notifyActivity(): void {
    this.deps.onActivityChanged?.();
  }

  /** Reports buffered board wakeup deliveries & in-flight worktree operations to the Host Activity Bus (P2-11). */
  getActivityContribution(): Partial<HostActivitySummary> {
    const activeWakeups = new Map<SessionId, string>();
    for (const [sid, pending] of this.pendingDeliveries) activeWakeups.set(sid, pending.memberName);
    for (const [sid, buffered] of this.bufferedDeliveries) activeWakeups.set(sid, buffered.memberName);
    const backgroundJobs = activeWakeups.size + this.inFlightWorktreeOps;
    if (backgroundJobs === 0) return {};
    const items: Array<{ readonly kind: "background_job"; readonly label: string }> = [];
    for (const memberName of activeWakeups.values()) {
      items.push({ kind: "background_job", label: `Swarm wakeup @${memberName}` });
    }
    if (this.inFlightWorktreeOps > 0) {
      items.push({ kind: "background_job", label: `Swarm worktree operation (${this.inFlightWorktreeOps})` });
    }
    return { backgroundJobs, items };
  }

  isEnabled(): boolean {
    return this.deps.getSettings()?.get(SwarmSettingsKey.enabled) !== false;
  }

  assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new SokamiError(SwarmErrorCode.forbidden, "Swarm collaboration is disabled (swarm.enabled = false).");
    }
  }

  getMaxWorkers(): number {
    const raw = this.deps.getSettings()?.get(SwarmSettingsKey.maxWorkers);
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
      return Math.min(MAX_WORKERS_HARD_CAP, raw);
    }
    return DEFAULT_MAX_WORKERS;
  }

  getMaxDepth(): number {
    const raw = this.deps.getSettings()?.get(SwarmSettingsKey.maxDepth);
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
      return Math.min(MAX_DEPTH_HARD_CAP, raw);
    }
    return DEFAULT_MAX_DEPTH;
  }

  getStallThresholdMs(): number {
    const raw = this.deps.getSettings()?.get(SwarmSettingsKey.stallThresholdSec);
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return raw === 0 ? 0 : Math.max(15, Math.min(3600, Math.round(raw))) * 1000;
    }
    return DEFAULT_STALL_THRESHOLD_SEC * 1000;
  }

  private isSessionRunning(sessionId: SessionId): boolean {
    if (this.deps.sessions.isRunning !== undefined) {
      return this.deps.sessions.isRunning(sessionId);
    }
    return this.deps.sessions.getSummary(sessionId)?.lastTurn?.status === "running";
  }

  private toTeam(row: TeamRow): SwarmTeam {
    return {
      id: row.id as SwarmId,
      rootSessionId: row.root_session_id as SessionId,
      projectId: row.project_id as ProjectId | null,
      title: row.title,
      status: row.status === "closed" ? "closed" : "active",
      stallThresholdMs: row.stall_threshold_ms,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toMember(row: MemberRow): SwarmMember {
    const sessionId = row.session_id as SessionId;
    const summary = this.deps.sessions.getSummary(sessionId);
    const modelId = summary?.modelId ?? null;
    const modelName = modelId !== null ? (this.deps.getModels()?.getModel(modelId)?.name ?? modelId) : "";
    const pending = this.deps.getPermissions()?.listPending(sessionId);
    const pendingApprovalCount =
      (pending?.approvals.length ?? 0) + (pending?.clarifications.length ?? 0) + (pending?.plans.length ?? 0);
    let state = row.state as SwarmMemberState;
    if (state !== "killed") {
      if (this.isSessionRunning(sessionId)) {
        state = "working";
      } else if (state === "working") {
        // P2-12: Guard against stale `working` state when a queued turn was blocked by a hook or failed to start.
        state = "waiting";
      }
    }
    return {
      swarmId: row.swarm_id as SwarmId,
      name: row.name,
      role: row.role === "coordinator" ? "coordinator" : "worker",
      sessionId,
      addedBy: row.added_by,
      modelId,
      modelName,
      reasoning: summary?.reasoning ?? null,
      workspaceMode: row.workspace_mode === "worktree" ? "worktree" : "inherit",
      worktreePath: row.worktree_path,
      worktreeBranch: row.worktree_branch,
      worktreeBaseBranch: row.worktree_base_branch,
      brief: row.brief,
      sliceTarget: row.slice_target,
      state,
      pendingApprovalCount,
      lastActivityAt: row.last_activity_at,
      createdAt: row.created_at,
      killedAt: row.killed_at,
    };
  }

  private toMessage(row: MessageRow): SwarmMessage {
    return {
      id: row.id as SwarmMessageId,
      swarmId: row.swarm_id as SwarmId,
      seq: row.seq,
      senderName: row.sender_name,
      senderKind: row.sender_kind === "user" ? "user" : row.sender_kind === "system" ? "system" : "agent",
      body: row.body,
      mentions: safeJsonStringArray(row.mentions_json),
      ...(row.channel !== undefined && row.channel !== "general" ? { channel: row.channel } : {}),
      ...(row.thread_id !== null && row.thread_id !== undefined ? { threadId: row.thread_id } : {}),
      ...(row.request_id !== null && row.request_id !== undefined ? { requestId: row.request_id } : {}),
      createdAt: row.created_at,
    };
  }

  private outboxHydrated = false;

  /** Replays any board wakeup deliveries persisted in `swarm_delivery_outbox` before a Host restart (idempotent). */
  replayPendingOutbox(): void {
    if (this.outboxHydrated || this.disposed) return;
    this.outboxHydrated = true;
    this.hydrateDeliveryOutbox();
  }

  private hydrateDeliveryOutbox(): void {
    const rows = this.stmtListOutbox.all() as unknown as OutboxRow[];
    for (const row of rows) {
      const sessionId = row.session_id as SessionId;
      const swarmId = row.swarm_id as SwarmId;
      const tRow = this.stmtGetTeamById.get(swarmId) as unknown as TeamRow | undefined;
      const mRow = this.stmtGetMember.get(swarmId, row.member_name) as unknown as MemberRow | undefined;
      if (
        tRow === undefined ||
        tRow.status !== "active" ||
        mRow === undefined ||
        mRow.state === "killed" ||
        this.deps.sessions.getSummary(sessionId) === undefined
      ) {
        this.stmtDeleteOutbox.run(sessionId);
        continue;
      }
      const msgRows = this.stmtListMessagesInRange.all(
        swarmId,
        row.pending_from_seq,
        row.pending_to_seq,
      ) as unknown as MessageRow[];
      const messages = msgRows
        .map((r) => this.toMessage(r))
        .filter((m) => {
          if (m.senderName === row.member_name) return false;
          if (m.mentions.includes(row.member_name) || m.mentions.includes("all")) return true;
          return m.senderKind === "user" && m.mentions.length === 0;
        });
      if (messages.length === 0) {
        this.stmtDeleteOutbox.run(sessionId);
        continue;
      }
      this.pendingDeliveries.set(sessionId, {
        swarmId,
        memberName: row.member_name,
        messages,
        ...(row.intro_header !== null ? { introHeader: row.intro_header } : {}),
        firstQueuedAt: this.now(),
        compactionSince: null,
        retries: row.retry_count,
      });
      this.scheduleDeliveryFlush(sessionId, Math.max(10, this.coalesceMs));
    }
  }

  private toTask(row: TaskRow): SwarmTask {
    return {
      id: row.id as SwarmTaskId,
      swarmId: row.swarm_id as SwarmId,
      title: row.title,
      description: row.description,
      sliceTarget: row.slice_target,
      status: asTaskStatus(row.status),
      assignee: row.assignee,
      dependsOn: safeJsonStringArray(row.depends_on_json).filter((id): id is SwarmTaskId => isId("stk", id)),
      note: row.note,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private computeStats(swarmId: SwarmId, members: readonly SwarmMember[], tasks: readonly SwarmTask[]): SwarmStats {
    let activeWorkers = 0;
    let workingCount = 0;
    let waitingCount = 0;
    let stoppedCount = 0;
    let killedCount = 0;
    for (const m of members) {
      if (m.state === "killed") {
        killedCount += 1;
        continue;
      }
      if (m.role === "worker") activeWorkers += 1;
      if (m.state === "working") workingCount += 1;
      else if (m.state === "stopped") stoppedCount += 1;
      else waitingCount += 1;
    }
    const taskCounts = { pending: 0, in_progress: 0, blocked: 0, done: 0, failed: 0 };
    for (const t of tasks) {
      taskCounts[t.status] += 1;
    }
    const cntRow = this.stmtCountMessages.get(swarmId) as { cnt?: number } | undefined;
    return {
      totalMembers: members.length,
      activeWorkers,
      workingCount,
      waitingCount,
      stoppedCount,
      killedCount,
      messageCount: typeof cntRow?.cnt === "number" ? cntRow.cnt : 0,
      taskCounts,
    };
  }

  private emitUpdated(swarmId: SwarmId, rootSessionId: SessionId): void {
    if (this.disposed) return;
    this.deps.getRpc()?.notify("swarm/updated", { swarmId, rootSessionId });
  }

  private requireTeam(swarmId: SwarmId): TeamRow {
    const row = this.stmtGetTeamById.get(swarmId) as unknown as TeamRow | undefined;
    if (row === undefined) {
      throw new SokamiError(SwarmErrorCode.notFound, `Swarm team not found: ${swarmId}`);
    }
    return row;
  }

  private requireActiveTeam(swarmId: SwarmId): TeamRow {
    const row = this.requireTeam(swarmId);
    if (row.status === "closed" || this.closingTeams.has(swarmId)) {
      throw new SokamiError(SwarmErrorCode.teamClosed, `Swarm team "${row.title}" is closed.`);
    }
    return row;
  }

  private requireRootSession(sessionId: SessionId): SessionSummary {
    const summary = this.deps.sessions.getSummary(sessionId);
    if (summary === undefined) {
      throw new SokamiError(SwarmErrorCode.notFound, `Session not found: ${sessionId}`);
    }
    if (summary.kind === "subagent" || summary.parentSessionId !== undefined) {
      throw new SokamiError(
        SwarmErrorCode.forbidden,
        "Only a root session may create a Swarm team; child sessions must belong to the team roster.",
      );
    }
    return summary;
  }

  /** Resolves the caller's swarm membership for `sessionId` (prefers active team; `null` if not a member). */
  getMembership(sessionId: SessionId): { readonly team: SwarmTeam; readonly member: SwarmMember } | null {
    const mRow = this.stmtGetLatestMemberBySession.get(sessionId) as unknown as MemberRow | undefined;
    if (mRow === undefined) return null;
    const tRow = this.stmtGetTeamById.get(mRow.swarm_id) as unknown as TeamRow | undefined;
    if (tRow === undefined) return null;
    return { team: this.toTeam(tRow), member: this.toMember(mRow) };
  }

  /** Creates a new active Swarm team attached to root `rootSessionId` or returns the currently active one. */
  ensureTeam(rootSessionId: SessionId, title?: string): SwarmSnapshot {
    const root = this.requireRootSession(rootSessionId);
    if (root.executor !== undefined && root.executor !== null) {
      throw new SokamiError(
        SwarmErrorCode.forbidden,
        "Cannot create a Swarm team on a session using an external executor.",
        { details: { sessionId: root.id, executorKind: root.executor.kind } },
      );
    }
    const existing = this.stmtGetActiveTeamByRoot.get(root.id) as unknown as TeamRow | undefined;
    if (existing !== undefined) {
      if (title !== undefined && title.trim() !== "") {
        this.stmtUpdateTeamTitle.run(title.trim().slice(0, 120), this.now(), existing.id);
        this.emitUpdated(existing.id as SwarmId, root.id);
      }
      return this.buildSnapshot(existing.id as SwarmId, DEFAULT_MESSAGE_LIMIT);
    }

    const time = this.now();
    const swarmId = newId("swm", time);
    const cleanTitle = (title ?? "").trim().slice(0, 120) || (root.title?.trim() || "Swarm Team").slice(0, 120);
    const threshold = this.getStallThresholdMs();
    const coordState: SwarmMemberState = this.isSessionRunning(root.id) ? "working" : "waiting";

    this.deps.storage.transaction(() => {
      this.stmtInsertTeam.run(swarmId, root.id, root.projectId, cleanTitle, threshold, time, time);
      this.stmtInsertMember.run(
        swarmId,
        "coordinator",
        "coordinator",
        root.id,
        "user",
        "inherit",
        root.worktree?.path ?? null,
        root.worktree?.branch ?? null,
        root.worktree?.baseBranch ?? null,
        "",
        null,
        coordState,
        time,
        time,
      );
    });
    this.emitUpdated(swarmId, root.id);
    return this.buildSnapshot(swarmId, DEFAULT_MESSAGE_LIMIT);
  }

  buildSnapshot(swarmId: SwarmId, messageLimit = DEFAULT_MESSAGE_LIMIT, beforeSeq?: number): SwarmSnapshot {
    const tRow = this.requireTeam(swarmId);
    const mRows = this.stmtListMembers.all(swarmId) as unknown as MemberRow[];
    const clampedLimit = Math.max(1, Math.min(500, messageLimit));
    const rawMsgRows = (beforeSeq !== undefined
      ? this.stmtListMessagesBefore.all(swarmId, beforeSeq, clampedLimit + 1)
      : this.stmtListMessages.all(swarmId, clampedLimit + 1)) as unknown as MessageRow[];
    const hasMoreMessages = rawMsgRows.length > clampedLimit;
    const msgRows = hasMoreMessages ? rawMsgRows.slice(rawMsgRows.length - clampedLimit) : rawMsgRows;
    const taskRows = this.stmtListTasks.all(swarmId) as unknown as TaskRow[];
    const members = mRows.map((r) => this.toMember(r));
    const tasks = taskRows.map((r) => this.toTask(r));
    return {
      team: this.toTeam(tRow),
      members,
      messages: msgRows.map((r) => this.toMessage(r)),
      hasMoreMessages,
      tasks,
      stats: this.computeStats(swarmId, members, tasks),
    };
  }

  getSnapshot(query: {
    readonly swarmId?: SwarmId;
    readonly rootSessionId?: SessionId;
    readonly messageLimit?: number;
    readonly beforeSeq?: number;
  }): SwarmSnapshot | null {
    const limit = query.messageLimit ?? DEFAULT_MESSAGE_LIMIT;
    if (query.swarmId !== undefined) {
      const row = this.stmtGetTeamById.get(query.swarmId) as unknown as TeamRow | undefined;
      return row === undefined ? null : this.buildSnapshot(row.id as SwarmId, limit, query.beforeSeq);
    }
    if (query.rootSessionId !== undefined) {
      const byRoot = this.stmtGetLatestTeamByRoot.get(query.rootSessionId) as unknown as TeamRow | undefined;
      if (byRoot !== undefined) {
        return this.buildSnapshot(byRoot.id as SwarmId, limit, query.beforeSeq);
      }
      const byMember = this.stmtGetLatestMemberBySession.get(query.rootSessionId) as unknown as MemberRow | undefined;
      if (byMember !== undefined) {
        return this.buildSnapshot(byMember.swarm_id as SwarmId, limit, query.beforeSeq);
      }
      return null;
    }
    return null;
  }

  listSwarms(filter: { readonly projectId?: ProjectId; readonly includeClosed?: boolean } = {}): SwarmSummary[] {
    const includeClosed = filter.includeClosed === true;
    const rows = (filter.projectId !== undefined
      ? includeClosed
        ? this.stmtListTeamsByProjectAll.all(filter.projectId)
        : this.stmtListTeamsByProjectActive.all(filter.projectId)
      : includeClosed
        ? this.stmtListTeamsAll.all()
        : this.stmtListTeamsActive.all()) as unknown as TeamRow[];
    const out: SwarmSummary[] = [];
    for (const row of rows) {
      const swarmId = row.id as SwarmId;
      const members = (this.stmtListMembers.all(swarmId) as unknown as MemberRow[]).map((r) => this.toMember(r));
      const tasks = (this.stmtListTasks.all(swarmId) as unknown as TaskRow[]).map((r) => this.toTask(r));
      out.push({ team: this.toTeam(row), stats: this.computeStats(swarmId, members, tasks) });
    }
    return out;
  }

  setTitle(swarmId: SwarmId, title: string, callerName: string): SwarmTeam {
    if (callerName !== "coordinator" && callerName !== "user") {
      throw new SokamiError(SwarmErrorCode.forbidden, "Only the coordinator or user can rename the swarm.");
    }
    const row = this.requireActiveTeam(swarmId);
    const clean = title.trim().slice(0, 120);
    if (clean === "") throw new SokamiError(SwarmErrorCode.invalidArgs, "Swarm title cannot be empty.");
    const time = this.now();
    this.stmtUpdateTeamTitle.run(clean, time, swarmId);
    this.emitUpdated(swarmId, row.root_session_id as SessionId);
    return this.toTeam(this.requireTeam(swarmId));
  }

  private resolveModelSelection(
    requested: string | undefined,
    fallback: SessionSummary,
    requestedReasoning?: ReasoningLevel,
  ): { readonly modelId: ModelId; readonly reasoning: ReasoningLevel; readonly protocol: ModelProtocol | null } {
    const modelsSvc = this.deps.getModels();
    let targetModelId = fallback.modelId;
    let resolvedSupported: readonly ReasoningLevel[] | undefined;

    if (requested !== undefined && requested.trim() !== "") {
      const q = requested.trim();
      if (isId("mdl", q)) {
        const found = modelsSvc?.getModel(q);
        if (found === undefined) {
          throw new SokamiError(SwarmErrorCode.invalidArgs, `Model not found: ${q}`);
        }
        targetModelId = found.id;
        resolvedSupported = found.reasoningLevels;
      } else {
        const providers = modelsSvc?.listProviders() ?? [];
        const lower = q.toLowerCase();
        const match = providers
          .flatMap((p) => p.models)
          .find((m) => m.modelId.toLowerCase() === lower || m.name.toLowerCase() === lower);
        if (match === undefined) {
          throw new SokamiError(SwarmErrorCode.invalidArgs, `Model "${q}" not found in configured providers.`);
        }
        targetModelId = match.id;
        resolvedSupported = match.reasoningLevels;
      }
    } else if (modelsSvc !== undefined) {
      resolvedSupported = modelsSvc.getModel(targetModelId)?.reasoningLevels;
    }

    let reasoning: ReasoningLevel = requestedReasoning ?? fallback.reasoning;
    if (resolvedSupported !== undefined) {
      if (resolvedSupported.length === 0) {
        if (requestedReasoning !== undefined && requestedReasoning !== "off") {
          throw new SokamiError(
            SwarmErrorCode.invalidArgs,
            `Model "${targetModelId}" does not support reasoning level "${requestedReasoning}".`,
          );
        }
        reasoning = "off";
      } else if (reasoning !== "off" && !resolvedSupported.includes(reasoning)) {
        if (requestedReasoning !== undefined) {
          throw new SokamiError(
            SwarmErrorCode.invalidArgs,
            `Model "${targetModelId}" does not support reasoning level "${requestedReasoning}" (supported: ${resolvedSupported.join(", ")}).`,
          );
        }
        reasoning = resolvedSupported[resolvedSupported.length - 1] ?? "off";
      }
    }

    const protocol: ModelProtocol | null = targetModelId === fallback.modelId ? (fallback.protocol ?? null) : null;
    return { modelId: targetModelId, reasoning, protocol };
  }

  /**
   * Three-phase atomic worker spawn (`n` copies or `tasks` slices):
   * 1) Allocate all managed worktrees (re-checking active team, caller liveness, dispose, and abort after each await).
   * 2) Create all sessions (with `parentSessionId = callerSessionId` & `{ override: true }` monotonic clamping) and
   *    insert all `swarm_member` + shard `swarm_task` rows in one SQLite transaction.
   * 3) Post targeted briefs (`explicitTargets: [spec.name]`) and schedule wakeups.
   * Any failure in phases 1–2 cleanly deletes created sessions and removes allocated worktrees.
   */
  async addMembers(input: {
    readonly swarmId: SwarmId;
    readonly addedBy: string;
    readonly callerSessionId: SessionId;
    readonly name: string;
    readonly brief: string;
    readonly model?: string;
    readonly reasoning?: ReasoningLevel;
    readonly workspace?: SwarmWorkspaceInput;
    readonly fork?: string;
    readonly beforeStepId?: StepId;
    readonly n?: number;
    readonly tasks?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<readonly SwarmMember[]> {
    if (this.disposed) {
      throw new SokamiError(SwarmErrorCode.teamClosed, "Swarm service is shutting down.");
    }
    if (input.signal?.aborted === true) {
      throw new SokamiError(SwarmErrorCode.invalidArgs, "Operation aborted.");
    }
    const teamRow = this.requireActiveTeam(input.swarmId);
    const expanded = expandWorkerNames(normalizeMemberName(input.name), {
      ...(input.n !== undefined ? { n: input.n } : {}),
      ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
    });
    if (!expanded.ok) {
      throw new SokamiError(SwarmErrorCode.invalidName, expanded.reason);
    }
    const cleanBrief = input.brief.trim();
    if (cleanBrief === "") {
      throw new SokamiError(SwarmErrorCode.invalidArgs, "Worker brief must be non-empty.");
    }

    const rootSessionId = teamRow.root_session_id as SessionId;
    const callerSummary = this.deps.sessions.getSummary(input.callerSessionId);
    const rootSummary = this.deps.sessions.getSummary(rootSessionId);
    if (rootSummary === undefined) {
      throw new SokamiError(SwarmErrorCode.notFound, "Coordinator session no longer exists.");
    }
    if (input.addedBy !== "user") {
      if (callerSummary === undefined) {
        throw new SokamiError(SwarmErrorCode.memberNotFound, "Caller session no longer exists.");
      }
      const callerMember = this.stmtGetMember.get(input.swarmId, input.addedBy) as unknown as MemberRow | undefined;
      if (callerMember === undefined || callerMember.state === "killed") {
        throw new SokamiError(SwarmErrorCode.memberKilled, `Member "@${input.addedBy}" cannot add helpers.`);
      }
    }
    const baseSummary = callerSummary ?? rootSummary;
    const baseDepth = baseSummary.delegationDepth ?? 0;
    const maxDepth = this.getMaxDepth();
    if (baseDepth >= maxDepth) {
      throw new SokamiError(
        SwarmErrorCode.limitReached,
        `Cannot spawn worker: delegation depth cap (${maxDepth}) reached.`,
      );
    }

    // Resolve fork source member (if requested).
    let forkSourceSessionId: SessionId | undefined;
    if (input.fork !== undefined && input.fork.trim() !== "") {
      if (this.deps.sessions.createSubagentFork === undefined) {
        throw new SokamiError(
          SwarmErrorCode.invalidArgs,
          "Session forking (`fork`) is unavailable in this Host environment.",
        );
      }
      const forkName = normalizeMemberName(input.fork);
      const forkRow = this.stmtGetMember.get(input.swarmId, forkName) as unknown as MemberRow | undefined;
      if (forkRow === undefined) {
        throw new SokamiError(SwarmErrorCode.memberNotFound, `Fork source member "@${forkName}" not found.`);
      }
      if (forkRow.state === "killed") {
        throw new SokamiError(SwarmErrorCode.memberKilled, `Fork source member "@${forkName}" has been killed.`);
      }
      forkSourceSessionId = forkRow.session_id as SessionId;
    }

    const wsMode = normalizeWorkspaceMode(input.workspace);
    const projectId = teamRow.project_id as ProjectId | null;
    if (wsMode === "worktree" && projectId === null) {
      throw new SokamiError(
        SwarmErrorCode.worktreeUnavailable,
        "Worktree isolation requires the root session to belong to a registered Git project.",
      );
    }
    if (wsMode === "worktree" && this.deps.getGit() === undefined) {
      throw new SokamiError(SwarmErrorCode.worktreeUnavailable, "Git service is unavailable.");
    }

    const selection = this.resolveModelSelection(input.model, baseSummary, input.reasoning);
    const maxWorkers = this.getMaxWorkers();

    // Validate capacity & name uniqueness BEFORE allocating entry in `pendingNames` (avoid leaking empty Sets).
    const existingRows = this.stmtListMembers.all(input.swarmId) as unknown as MemberRow[];
    const existingNames = new Set(existingRows.map((r) => r.name));
    const existingReserved = this.pendingNames.get(input.swarmId);
    let unpersistedReservedCount = 0;
    if (existingReserved !== undefined) {
      for (const name of existingReserved) {
        if (!existingNames.has(name)) unpersistedReservedCount += 1;
      }
    }
    const livingWorkerCount = existingRows.filter((r) => r.role === "worker" && r.state !== "killed").length;
    if (livingWorkerCount + unpersistedReservedCount + expanded.specs.length > maxWorkers) {
      throw new SokamiError(
        SwarmErrorCode.limitReached,
        `Cannot add ${expanded.specs.length} worker(s): active worker cap is ${maxWorkers} (current ${livingWorkerCount}).`,
      );
    }
    for (const spec of expanded.specs) {
      if (existingNames.has(spec.name) || existingReserved?.has(spec.name) === true) {
        throw new SokamiError(SwarmErrorCode.nameTaken, `Worker name "@${spec.name}" already exists in this swarm.`);
      }
    }

    let reserved = existingReserved;
    if (reserved === undefined) {
      reserved = new Set();
      this.pendingNames.set(input.swarmId, reserved);
    }
    for (const spec of expanded.specs) reserved.add(spec.name);

    const allocatedWorktrees: { readonly specIndex: number; readonly info: SessionWorktreeInfo }[] = [];
    const createdSessions: SessionSummary[] = [];
    const rollback = async (): Promise<void> => {
      if (this.deps.sessions.delete !== undefined && createdSessions.length > 0) {
        await Promise.allSettled(createdSessions.map((s) => this.deps.sessions.delete?.(s.id)));
      }
      if (projectId !== null && allocatedWorktrees.length > 0) {
        const git = this.deps.getGit();
        if (git !== undefined) {
          await Promise.allSettled(
            allocatedWorktrees.map((wt) =>
              git.cleanupManagedWorktree(projectId, {
                path: wt.info.path,
                deleteBranch: true,
                force: true,
              }),
            ),
          );
        }
      }
    };

    const assertStillValid = (): TeamRow => {
      if (this.disposed) {
        throw new SokamiError(SwarmErrorCode.teamClosed, "Swarm service is shutting down.");
      }
      if (input.signal?.aborted === true) {
        throw new SokamiError(SwarmErrorCode.invalidArgs, "Operation aborted.");
      }
      const liveTeam = this.requireActiveTeam(input.swarmId);
      if (liveTeam.project_id !== projectId) {
        throw new SokamiError(
          SwarmErrorCode.worktreeUnavailable,
          "Project binding changed while allocating Swarm worktrees.",
        );
      }
      if (input.addedBy !== "user") {
        const liveCaller = this.stmtGetMember.get(input.swarmId, input.addedBy) as unknown as MemberRow | undefined;
        if (liveCaller === undefined || liveCaller.state === "killed") {
          throw new SokamiError(SwarmErrorCode.memberKilled, `Member "@${input.addedBy}" was killed while spawning.`);
        }
      }
      return liveTeam;
    };

    const added: SwarmMember[] = [];
    const pendingPosts: { readonly spec: (typeof expanded.specs)[number]; readonly worktree?: SessionWorktreeInfo }[] =
      [];

    let committed = false;
    let liveTeamForPosts: TeamRow | undefined;
    try {
      // Phase 1: allocate all isolated Git worktrees first.
      const worktreeByIndex = new Map<number, SessionWorktreeInfo>();
      if (wsMode === "worktree" && projectId !== null) {
        const git = this.deps.getGit();
        if (git === undefined) {
          throw new SokamiError(SwarmErrorCode.worktreeUnavailable, "Git service is unavailable.");
        }
        this.inFlightWorktreeOps += 1;
        this.notifyActivity();
        try {
          for (let i = 0; i < expanded.specs.length; i += 1) {
            assertStillValid();
            const spec = expanded.specs[i];
            if (spec === undefined) continue;
            const createdWt = await git.createManagedWorktree(projectId, { slug: `swarm-${spec.name}` });
            const info: SessionWorktreeInfo = {
              id: createdWt.worktreeId,
              path: createdWt.path,
              branch: createdWt.branch,
              baseBranch: createdWt.baseBranch,
            };
            allocatedWorktrees.push({ specIndex: i, info });
            worktreeByIndex.set(i, info);
          }
        } finally {
          this.inFlightWorktreeOps = Math.max(0, this.inFlightWorktreeOps - 1);
          this.notifyActivity();
        }
      }

      const liveTeam = assertStillValid();
      liveTeamForPosts = liveTeam;
      const ownerParentId = callerSummary !== undefined ? callerSummary.id : rootSessionId;
      // P0-3: When `workspace` is `"inherit"` and caller lives inside a worktree, inherit that worktree path
      // with `inherited: true` so the child never escapes to the main repository root AND never deletes parent's worktree!
      const inheritedWorktree: SessionWorktreeInfo | undefined =
        wsMode === "inherit" && baseSummary.worktree !== undefined
          ? { ...baseSummary.worktree, inherited: true }
          : undefined;

      // Re-read permission ceiling synchronously right before creating sessions: strictest of caller & root!
      const perms = this.deps.getPermissions();
      const callerMode = callerSummary !== undefined ? perms?.getMode(callerSummary.id) : undefined;
      const rootMode = perms?.getMode(rootSessionId);
      const clampedMode = strictestPermissionMode(callerMode, rootMode);

      // Phase 2: create all backing sessions & persist member/task rows in a single atomic SQLite transaction.
      const preparedRows: {
        readonly spec: (typeof expanded.specs)[number];
        readonly session: SessionSummary;
        readonly worktree?: SessionWorktreeInfo;
      }[] = [];

      for (let i = 0; i < expanded.specs.length; i += 1) {
        const spec = expanded.specs[i];
        if (spec === undefined) continue;
        const ownedWorktree = worktreeByIndex.get(i);
        const sessionWorktree = ownedWorktree ?? inheritedWorktree;
        let workerSession: SessionSummary;
        if (forkSourceSessionId !== undefined && this.deps.sessions.createSubagentFork !== undefined) {
          const isSelfFork = forkSourceSessionId === input.callerSessionId;
          workerSession = this.deps.sessions.createSubagentFork({
            parentSessionId: ownerParentId,
            sourceSessionId: forkSourceSessionId,
            ...(isSelfFork && input.beforeStepId !== undefined ? { beforeStepId: input.beforeStepId } : {}),
            modelId: selection.modelId,
            protocol: selection.protocol,
            reasoning: selection.reasoning,
            agentRole: `swarm:${spec.name}`,
            delegationDepth: baseDepth + 1,
            ...(sessionWorktree !== undefined ? { worktree: sessionWorktree } : {}),
          });
        } else {
          workerSession = this.deps.sessions.create({
            projectId: liveTeam.project_id as ProjectId | null,
            modelId: selection.modelId,
            protocol: selection.protocol,
            reasoning: selection.reasoning,
            kind: "subagent",
            parentSessionId: ownerParentId,
            agentRole: `swarm:${spec.name}`,
            delegationDepth: baseDepth + 1,
            ...(sessionWorktree !== undefined ? { worktree: sessionWorktree } : {}),
          });
        }
        createdSessions.push(workerSession);
        this.deps.sessions.rename(workerSession.id, `@${spec.name} · ${liveTeam.title}`.slice(0, 100));
        if (perms !== undefined && clampedMode !== undefined) {
          // `{ override: true }` is mandatory because `sessions/created` already ran `initSessionMode`.
          perms.initSessionMode(workerSession.id, clampedMode, { override: true });
        }
        preparedRows.push({
          spec,
          session: workerSession,
          ...(ownedWorktree !== undefined ? { worktree: ownedWorktree } : {}),
        });
      }

      const time = this.now();
      this.deps.storage.transaction(() => {
        for (const item of preparedRows) {
          this.stmtInsertMember.run(
            input.swarmId,
            item.spec.name,
            "worker",
            item.session.id,
            input.addedBy,
            wsMode,
            item.worktree?.path ?? null,
            item.worktree?.branch ?? null,
            item.worktree?.baseBranch ?? null,
            cleanBrief,
            item.spec.sliceTarget,
            "waiting",
            time,
            time,
          );
          if (item.spec.sliceTarget !== null) {
            const taskId = newId("stk", time);
            this.stmtInsertTask.run(
              taskId,
              input.swarmId,
              item.spec.sliceTarget.slice(0, 200),
              cleanBrief.slice(0, 2000),
              item.spec.sliceTarget,
              item.spec.name,
              "[]",
              input.addedBy,
              time,
              time,
            );
          }
        }
        this.stmtTouchTeam.run(time, input.swarmId);
      });
      committed = true;

      for (const item of preparedRows) {
        const memberRow = this.stmtGetMember.get(input.swarmId, item.spec.name) as unknown as MemberRow;
        added.push(this.toMember(memberRow));
        pendingPosts.push({ spec: item.spec, ...(item.worktree !== undefined ? { worktree: item.worktree } : {}) });
      }
    } catch (error) {
      if (!committed) {
        await rollback();
      }
      throw error;
    } finally {
      for (const spec of expanded.specs) reserved.delete(spec.name);
      if (reserved.size === 0) this.pendingNames.delete(input.swarmId);
    }

    // Phase 3 (outside Phase 1–2 rollback so committed `swarm_member`/`swarm_task` rows never become ghost rows — P2-9):
    // post targeted briefs without waking unrelated `@mentions` embedded inside brief prose.
    const teamTitle = liveTeamForPosts?.title ?? teamRow.title;
    for (const item of pendingPosts) {
      const introHeader = [
        `You are Swarm worker "@${item.spec.name}" in team "${teamTitle}" (added by ${input.addedBy}).`,
        `Workspace mode: ${wsMode === "worktree" ? `isolated Git worktree (${item.worktree?.branch ?? ""} @ ${item.worktree?.path ?? ""})` : baseSummary.worktree !== undefined ? `inherited Git worktree (${baseSummary.worktree.branch} @ ${baseSummary.worktree.path})` : "shared workspace (inherit)"}.`,
        ...(item.spec.sliceTarget !== null ? [`Assigned shard slice: ${item.spec.sliceTarget}`] : []),
        `Collaboration protocol: use \`swarm_post\` with explicit \`@mentions\` (e.g. \`@${input.addedBy === "user" ? "coordinator" : input.addedBy}\`, \`@<peer>\`, or \`@all\`) to report findings or ask peers directly; use \`swarm_task\` to claim/update shared tasks; use \`swarm_read_board\` to catch up.`,
      ].join("\n");

      const briefPost =
        item.spec.sliceTarget !== null
          ? `@${item.spec.name} [Slice: ${item.spec.sliceTarget}]\n\n${cleanBrief}`
          : `@${item.spec.name}\n\n${cleanBrief}`;
      try {
        this.postMessageInternal({
          swarmId: input.swarmId,
          senderName: input.addedBy,
          senderKind: input.addedBy === "user" ? "user" : "agent",
          body: briefPost,
          explicitTargets: [item.spec.name],
          explicitIntroByMember: new Map([[item.spec.name, introHeader]]),
          emit: false,
        });
      } catch (postError) {
        this.ctx.logger.warn("failed to post initial brief for newly added swarm worker", {
          swarmId: input.swarmId,
          worker: item.spec.name,
          error: postError,
        });
      }
    }

    this.emitUpdated(input.swarmId, rootSessionId);
    return added;
  }

  /** Switches a waiting/stopped member's model (keeping conversation history) and posts a public board notice. */
  setMemberModel(input: {
    readonly swarmId: SwarmId;
    readonly name: string;
    readonly model: string;
    readonly reasoning?: ReasoningLevel;
    readonly callerName: string;
    readonly resume?: boolean;
  }): SwarmMember {
    const teamRow = this.requireActiveTeam(input.swarmId);
    const targetName = normalizeMemberName(input.name);
    const row = this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow | undefined;
    if (row === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Member "@${targetName}" not found.`);
    }
    if (
      input.callerName !== "user" &&
      input.callerName !== "coordinator" &&
      input.callerName !== targetName &&
      row.added_by !== input.callerName
    ) {
      throw new SokamiError(
        SwarmErrorCode.forbidden,
        `Worker "@${input.callerName}" cannot switch model of "@${targetName}".`,
      );
    }
    if (row.state === "killed") {
      throw new SokamiError(SwarmErrorCode.memberKilled, `Member "@${targetName}" has been killed.`);
    }
    const sessionId = row.session_id as SessionId;
    if (this.isSessionRunning(sessionId) || this.isKilling(sessionId)) {
      throw new SokamiError(
        SwarmErrorCode.memberBusy,
        `Member "@${targetName}" is currently working; stop it or wait until idle before switching model.`,
      );
    }
    const summary = this.deps.sessions.getSummary(sessionId);
    if (summary === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Backing session for "@${targetName}" is missing.`);
    }
    const selection = this.resolveModelSelection(input.model, summary, input.reasoning);
    this.deps.sessions.setModel(sessionId, selection.modelId, selection.reasoning, selection.protocol);
    const modelName = this.deps.getModels()?.getModel(selection.modelId)?.name ?? selection.modelId;

    const notice =
      input.resume === true
        ? `@${targetName} Model switched to "${modelName}" (reasoning: ${selection.reasoning}). Please resume any unfinished work.`
        : `Switched model of ${targetName} to "${modelName}" (reasoning: ${selection.reasoning}).`;
    this.postMessageInternal({
      swarmId: input.swarmId,
      senderName: "system",
      senderKind: "system",
      body: notice,
      skipWakeup: input.resume !== true,
      explicitTargets: input.resume === true ? [targetName] : [],
      emit: false,
    });
    this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
    return this.toMember(this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow);
  }

  private exitConfirmed(sessionId: SessionId, receipt: ExecutionStopReceipt) {
    return (
      receipt.status === "settled" &&
      !receipt.results.some((r) => r.sessionId === sessionId && (r.state === "failed" || r.state === "unconfirmed")) &&
      !this.isSessionRunning(sessionId) &&
      this.deps.sessions.getSummary(sessionId)?.lastTurn?.status !== "running"
    );
  }

  private async stopAndConfirm(sessionId: SessionId) {
    const receipt = await this.deps.sessions.stopExecutionSet(new Set([sessionId]));
    if (!this.exitConfirmed(sessionId, receipt))
      throw new SokamiError(SwarmErrorCode.memberBusy, "Member exit not confirmed", {
        details: { sessionId, operationId: receipt.operationId },
      });
  }

  /** Stop only the captured executions. A later mention can wake this member again. */
  async stopMember(input: {
    readonly swarmId: SwarmId;
    readonly name: string;
    readonly callerName: string;
  }): Promise<SwarmMember> {
    const teamRow = this.requireActiveTeam(input.swarmId);
    const targetName = normalizeMemberName(input.name);
    if (input.callerName !== "user" && input.callerName === targetName) {
      throw new SokamiError(
        SwarmErrorCode.invalidArgs,
        "A member cannot stop its own active turn (would deadlock); simply finish replying instead.",
      );
    }
    const row = this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow | undefined;
    if (row === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Member "@${targetName}" not found.`);
    }
    if (input.callerName !== "user" && input.callerName !== "coordinator" && row.added_by !== input.callerName) {
      throw new SokamiError(SwarmErrorCode.forbidden, `Worker "@${input.callerName}" cannot stop "@${targetName}".`);
    }
    if (row.state === "killed") return this.toMember(row);
    const sessionId = row.session_id as SessionId;
    await this.stopAndConfirm(sessionId);
    if (this.disposed) return this.toMember(row);
    const liveRow = this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow | undefined;
    if (liveRow === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Member "@${targetName}" not found.`);
    }
    if (liveRow.state !== "killed" && !this.isSessionRunning(sessionId)) {
      this.stmtUpdateMemberState.run("stopped", this.now(), input.swarmId, targetName);
    }
    this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
    return this.toMember(this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow);
  }

  /** Permanently kills a worker member, stops any running turn, and optionally deletes its managed worktree. */
  async killMember(input: {
    readonly swarmId: SwarmId;
    readonly name: string;
    readonly callerName: string;
    readonly cleanupWorktree?: boolean;
    readonly force?: boolean;
  }): Promise<{ readonly member: SwarmMember; readonly worktreeRemoved: boolean }> {
    const teamRow = this.requireTeam(input.swarmId);
    const targetName = normalizeMemberName(input.name);
    const row = this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow | undefined;
    if (row === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Member "@${targetName}" not found.`);
    }
    if (row.role === "coordinator") {
      throw new SokamiError(SwarmErrorCode.forbidden, "Cannot kill the coordinator; close the swarm instead.");
    }
    if (input.callerName !== "user" && input.callerName !== "coordinator" && row.added_by !== input.callerName) {
      throw new SokamiError(SwarmErrorCode.forbidden, `Worker "@${input.callerName}" may only kill helpers it added.`);
    }
    const alreadyKilled = row.state === "killed";
    // P2-15: Allow cleaning up a retained isolated worktree on ANY member of a closed team (not only alreadyKilled).
    if (
      teamRow.status === "closed" &&
      !(row.workspace_mode === "worktree" && row.worktree_path !== null && input.cleanupWorktree !== false)
    ) {
      throw new SokamiError(SwarmErrorCode.teamClosed, `Swarm team "${teamRow.title}" is closed.`);
    }

    const sessionId = row.session_id as SessionId;
    if (alreadyKilled && (row.worktree_path === null || input.cleanupWorktree === false)) {
      return { member: this.toMember(row), worktreeRemoved: false };
    }

    this.enterKill(sessionId);
    try {
      this.clearPendingDelivery(sessionId);
      await this.stopAndConfirm(sessionId);
      if (this.disposed) {
        return { member: this.toMember(row), worktreeRemoved: false };
      }

      let worktreeRemoved = false;
      const shouldCleanup = input.cleanupWorktree !== false;
      if (
        shouldCleanup &&
        row.workspace_mode === "worktree" &&
        row.worktree_path !== null &&
        teamRow.project_id !== null
      ) {
        // A force flag only permits discarding Git changes. It never revokes an active workspace binding.
        const allMembers = this.stmtListMembers.all(input.swarmId) as unknown as MemberRow[];
        const sharingHelpers = allMembers.filter((m) => {
          if (m.name === targetName || m.state === "killed") return false;
          const mSum = this.deps.sessions.getSummary(m.session_id as SessionId);
          return mSum?.worktree?.path === row.worktree_path;
        });
        if (sharingHelpers.length > 0) {
          throw new SokamiError(
            SwarmErrorCode.memberBusy,
            `Worktree "${row.worktree_path}" is shared by ${sharingHelpers.map((h) => `@${h.name}`).join(", ")}. Release their workspace bindings first.`,
          );
        }
        const git = this.deps.getGit();
        if (git !== undefined) {
          this.inFlightWorktreeOps += 1;
          this.notifyActivity();
          try {
            await git.cleanupManagedWorktree(teamRow.project_id as ProjectId, {
              ownerSessionId: sessionId,
              path: row.worktree_path,
              deleteBranch: true,
              force: input.force === true,
            });
            worktreeRemoved = true;
            this.stmtClearMemberWorktree.run(input.swarmId, targetName);
          } catch (err) {
            if (!alreadyKilled) throw err;
            this.ctx.logger.warn("failed to clean up swarm worker worktree", {
              swarmId: input.swarmId,
              name: targetName,
              path: row.worktree_path,
              error: err,
            });
          } finally {
            this.inFlightWorktreeOps = Math.max(0, this.inFlightWorktreeOps - 1);
            this.notifyActivity();
          }
        }
      }

      if (this.disposed) {
        return { member: this.toMember(row), worktreeRemoved };
      }

      // Stop again defensively in case anything started right before `killingSessions` took effect.
      this.clearPendingDelivery(sessionId);
      await this.stopAndConfirm(sessionId);

      const time = this.now();
      const killInfo = this.stmtKillMember.run(time, time, input.swarmId, targetName);
      const newlyKilled = Number(killInfo.changes) > 0;
      if (newlyKilled || worktreeRemoved) {
        this.stmtTouchTeam.run(time, input.swarmId);
      }
      if (newlyKilled && teamRow.status === "active") {
        this.postMessageInternal({
          swarmId: input.swarmId,
          senderName: "system",
          senderKind: "system",
          body: `Worker "${targetName}" was killed by ${input.callerName}${worktreeRemoved ? " (isolated worktree removed)" : ""}.`,
          skipWakeup: true,
          emit: false,
        });
      }
      this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
      const latest = this.stmtGetMember.get(input.swarmId, targetName) as unknown as MemberRow | undefined;
      return {
        member: this.toMember(latest ?? row),
        worktreeRemoved,
      };
    } finally {
      this.leaveKill(sessionId);
    }
  }

  /** Close only after worker exits are confirmed. The coordinator keeps its own session and jobs. */
  async closeSwarm(swarmId: SwarmId, options: { readonly callerName: string }): Promise<SwarmTeam> {
    if (options.callerName !== "user" && options.callerName !== "coordinator") {
      throw new SokamiError(SwarmErrorCode.forbidden, "Only the coordinator or user can close the swarm.");
    }
    const teamRow = this.requireTeam(swarmId);
    if (teamRow.status === "closed") {
      return this.toTeam(teamRow);
    }

    if (this.closingTeams.has(swarmId))
      throw new SokamiError(SwarmErrorCode.memberBusy, "Swarm shutdown is already in progress");
    const members = this.stmtListMembers.all(swarmId) as unknown as MemberRow[];
    const targets = members.filter((m) => m.role === "worker" && m.state !== "killed");
    this.closingTeams.add(swarmId);
    for (const m of members) this.enterKill(m.session_id as SessionId);
    try {
      // Cancel only the coordinator's team wakeup. Include worker wakeups in the same stop as their jobs.
      this.clearPendingDelivery(teamRow.root_session_id as SessionId);
      const receipt = await this.deps.sessions.stopExecutionSet(new Set(targets.map((m) => m.session_id as SessionId)));
      if (this.disposed) throw new SokamiError(SwarmErrorCode.memberBusy, "Swarm service stopped before confirmation");
      const failed: string[] = [];
      const time = this.now();
      this.deps.storage.transaction(() => {
        for (const m of targets) {
          if (!this.exitConfirmed(m.session_id as SessionId, receipt)) {
            failed.push(m.name);
            continue;
          }
          this.stmtUpdateMemberState.run("stopped", time, swarmId, m.name);
        }
        if (!failed.length) this.stmtUpdateTeamStatus.run("closed", time, swarmId);
      });
      this.emitUpdated(swarmId, teamRow.root_session_id as SessionId);
      if (failed.length)
        throw new SokamiError(SwarmErrorCode.memberBusy, `Worker exit not confirmed: ${failed.join(", ")}`, {
          details: { swarmId, failed, operationId: receipt.operationId },
        });
      return this.toTeam(this.requireTeam(swarmId));
    } finally {
      this.closingTeams.delete(swarmId);
      for (const m of members) this.leaveKill(m.session_id as SessionId);
    }
  }

  /** Integrates a worker's isolated Git worktree branch back into the target branch before killing the worker. */
  async integrateMemberWorktree(input: {
    readonly swarmId: SwarmId;
    readonly name: string;
    readonly targetBranch?: string;
    readonly strategy?: "merge" | "squash" | "cherry_pick" | "patch";
    readonly callerName: string;
  }): Promise<{
    readonly ok: boolean;
    readonly strategy: "merge" | "squash" | "cherry_pick" | "patch";
    readonly targetBranch: string;
    readonly mergedSha?: string;
    readonly autoCommitted?: boolean;
    readonly conflicts?: readonly string[];
    readonly message: string;
  }> {
    if (input.callerName !== "user" && input.callerName !== "coordinator") {
      throw new SokamiError(
        SwarmErrorCode.forbidden,
        `Only the coordinator or user may integrate a worker's worktree branch (caller: @${input.callerName}).`,
      );
    }
    const teamRow = this.requireTeam(input.swarmId);
    const normalized = normalizeMemberName(input.name);
    const mRow = this.stmtGetMember.get(input.swarmId, normalized) as unknown as MemberRow | undefined;
    if (mRow === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Member "@${normalized}" not found.`);
    }
    if (mRow.workspace_mode !== "worktree" || mRow.worktree_path === null) {
      throw new SokamiError(
        SwarmErrorCode.worktreeUnavailable,
        `Member "@${normalized}" does not have an isolated Git worktree to integrate.`,
      );
    }
    const memberSessionId = mRow.session_id as SessionId;
    if (this.isSessionRunning(memberSessionId) || mRow.state === "working") {
      throw new SokamiError(
        SwarmErrorCode.memberBusy,
        `Member "@${normalized}" is currently working; wait for it to finish or stop it before integrating its worktree.`,
      );
    }
    if (teamRow.project_id === null) {
      throw new SokamiError(SwarmErrorCode.worktreeUnavailable, "Swarm team is not bound to a Git project.");
    }
    const git = this.deps.getGit();
    if (git?.integrateWorktree === undefined) {
      throw new SokamiError(SwarmErrorCode.worktreeUnavailable, "Git integration service is unavailable.");
    }
    const strategy = input.strategy ?? "squash";
    const targetBranch = input.targetBranch ?? mRow.worktree_base_branch ?? undefined;
    this.inFlightWorktreeOps += 1;
    this.notifyActivity();
    try {
      const res = await git.integrateWorktree(teamRow.project_id as ProjectId, {
        path: mRow.worktree_path,
        ...(targetBranch !== undefined ? { targetBranch } : {}),
        strategy,
      });
      if (!this.disposed) {
        this.postMessageInternal({
          swarmId: input.swarmId,
          senderName: "system",
          senderKind: "system",
          body: res.ok
            ? `Integrated @${normalized}'s worktree branch (${mRow.worktree_branch ?? mRow.worktree_path}) into ${res.targetBranch} via ${res.strategy}${res.mergedSha !== undefined ? ` (${res.mergedSha})` : ""}.`
            : `Integration of @${normalized}'s worktree branch into ${res.targetBranch} via ${res.strategy} failed: ${res.message}`,
          skipWakeup: true,
        });
      }
      return res;
    } finally {
      this.inFlightWorktreeOps = Math.max(0, this.inFlightWorktreeOps - 1);
      this.notifyActivity();
    }
  }

  /** Public message post (from UI user interjection or agent `swarm_post`). */
  postMessage(input: {
    readonly swarmId: SwarmId;
    readonly senderName: string;
    readonly senderKind: SwarmSenderKind;
    readonly body: string;
    readonly channel?: string;
    readonly threadId?: string;
    readonly requestId?: string;
  }): { readonly message: SwarmMessage; readonly woken: readonly string[] } {
    const teamRow = this.requireActiveTeam(input.swarmId);
    const cleanBody = input.body.trim();
    if (cleanBody === "") {
      throw new SokamiError(SwarmErrorCode.invalidArgs, "Message body must be non-empty.");
    }
    if (cleanBody.length > MAX_MESSAGE_BODY_CHARS) {
      throw new SokamiError(
        SwarmErrorCode.invalidArgs,
        `Message body exceeds ${MAX_MESSAGE_BODY_CHARS} character limit.`,
      );
    }
    if (input.senderKind === "agent") {
      const senderRow = this.stmtGetMember.get(input.swarmId, input.senderName) as unknown as MemberRow | undefined;
      if (senderRow === undefined || senderRow.state === "killed") {
        throw new SokamiError(SwarmErrorCode.memberKilled, `Member "@${input.senderName}" cannot post to the board.`);
      }
    }
    const requestId = input.requestId?.trim();
    if (requestId !== undefined && requestId !== "") {
      const existing = this.stmtGetMessageByRequestId.get(input.swarmId, requestId) as unknown as
        | MessageRow
        | undefined;
      if (existing !== undefined) {
        return { message: this.toMessage(existing), woken: [] };
      }
    }
    const res = this.postMessageInternal({
      swarmId: input.swarmId,
      senderName: input.senderName,
      senderKind: input.senderKind,
      body: cleanBody,
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(requestId !== undefined && requestId !== "" ? { requestId } : {}),
      emit: false,
    });
    this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
    return res;
  }

  private postMessageInternal(input: {
    readonly swarmId: SwarmId;
    readonly senderName: string;
    readonly senderKind: SwarmSenderKind;
    readonly body: string;
    readonly channel?: string;
    readonly threadId?: string;
    readonly requestId?: string;
    readonly skipWakeup?: boolean;
    readonly explicitTargets?: readonly string[];
    readonly explicitIntroByMember?: ReadonlyMap<string, string>;
    readonly emit?: boolean;
  }): { readonly message: SwarmMessage; readonly woken: readonly string[] } {
    const teamRow = this.requireTeam(input.swarmId);
    const parsedMentions = input.explicitTargets !== undefined ? [...input.explicitTargets] : parseMentions(input.body);
    const time = this.now();
    const id = newId("smb", time);
    const channel = input.channel?.trim() || "general";
    const threadId = input.threadId?.trim() || null;
    const requestId = input.requestId?.trim() || null;

    let budgetReachedNotice = false;
    const txResult = this.deps.storage.transaction(() => {
      const nextRow = this.stmtNextSeq.get(input.swarmId) as { max_seq?: number } | undefined;
      const seq = (typeof nextRow?.max_seq === "number" ? nextRow.max_seq : 0) + 1;
      this.stmtInsertMessage.run(
        id,
        input.swarmId,
        seq,
        input.senderName,
        input.senderKind,
        input.body,
        JSON.stringify(parsedMentions),
        channel,
        threadId,
        requestId,
        time,
      );
      if (input.senderKind === "user") {
        this.stmtResetTeamUserBudget.run(time, input.swarmId);
      } else {
        this.stmtTouchTeam.run(time, input.swarmId);
      }
      const message = {
        id,
        swarmId: input.swarmId,
        seq,
        senderName: input.senderName,
        senderKind: input.senderKind,
        body: input.body,
        mentions: parsedMentions,
        ...(channel !== "general" ? { channel } : {}),
        ...(threadId !== null ? { threadId } : {}),
        ...(requestId !== null ? { requestId } : {}),
        createdAt: time,
      } satisfies SwarmMessage;

      const deliveries: Array<{ readonly member: MemberRow; readonly intro?: string }> = [];
      if (input.skipWakeup !== true && teamRow.status === "active") {
        const members = this.stmtListMembers.all(input.swarmId) as unknown as MemberRow[];
        const targetSet = new Set(parsedMentions);
        // User interjection without explicit `@mention` broadcasts to `@all` living members.
        const broadcastAll =
          input.explicitTargets === undefined &&
          (targetSet.has("all") || (input.senderKind === "user" && targetSet.size === 0));

        const candidates: MemberRow[] = [];
        for (const m of members) {
          if (m.state === "killed") continue;
          if (m.name === input.senderName) continue;
          if (this.isKilling(m.session_id as SessionId)) continue;
          if (broadcastAll || targetSet.has(m.name)) {
            candidates.push(m);
          }
        }

        if (input.senderKind === "agent" && candidates.length > 0 && input.explicitIntroByMember === undefined) {
          const currentBudget = teamRow.consecutive_auto_wakeups;
          if (currentBudget >= MAX_CONSECUTIVE_AUTO_WAKEUPS) {
            if (currentBudget === MAX_CONSECUTIVE_AUTO_WAKEUPS) {
              this.stmtSetTeamAutoWakeups.run(currentBudget + 1, time, input.swarmId);
              budgetReachedNotice = true;
            }
          } else {
            const remaining = MAX_CONSECUTIVE_AUTO_WAKEUPS - currentBudget;
            const allowed = candidates.slice(0, remaining);
            this.stmtSetTeamAutoWakeups.run(currentBudget + allowed.length, time, input.swarmId);
            for (const m of allowed) {
              deliveries.push({ member: m });
            }
          }
        } else {
          for (const m of candidates) {
            const intro = input.explicitIntroByMember?.get(m.name);
            deliveries.push(intro === undefined ? { member: m } : { member: m, intro });
          }
        }
      }

      // Persist outbox rows atomically inside the same SQLite transaction as `swarm_message` so no crash loses wakeups.
      for (const item of deliveries) {
        const sid = item.member.session_id as SessionId;
        this.stmtUpsertOutbox.run(
          sid,
          input.swarmId,
          item.member.name,
          Math.max(0, seq - 1),
          seq,
          seq,
          item.intro ?? null,
          0,
          time,
        );
      }

      return { message, deliveries };
    });

    const inserted = txResult.message;
    if (budgetReachedNotice) {
      this.postMessageInternal({
        swarmId: input.swarmId,
        senderName: "system",
        senderKind: "system",
        body: `Auto-wakeup rate cap (${MAX_CONSECUTIVE_AUTO_WAKEUPS} consecutive agent wakeups without user input) reached. Post a user message to reset and continue autonomous handoffs.`,
        skipWakeup: true,
        emit: false,
      });
    }

    const woken: string[] = [];
    for (const item of txResult.deliveries) {
      this.enqueueBoardDelivery(input.swarmId, item.member, inserted, item.intro);
      woken.push(item.member.name);
    }

    if (input.emit !== false) {
      this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
    }
    return { message: inserted, woken };
  }

  /** Capture the high-water mark, never the mutable length of a coalescing batch. */
  pendingExecutions(): ExecutionTarget[] {
    const targets: ExecutionTarget[] = [];
    const sessionIds = new Set<SessionId>([...this.pendingDeliveries.keys(), ...this.bufferedDeliveries.keys()]);
    for (const sessionId of sessionIds) {
      const pending = this.pendingDeliveries.get(sessionId);
      const buffered = this.bufferedDeliveries.get(sessionId);
      const combined = [...(buffered?.messages ?? []), ...(pending?.messages ?? [])];
      const through = combined.at(-1)?.seq;
      const owner = pending ?? buffered;
      if (through === undefined || owner === undefined) continue;
      const { swarmId, memberName } = owner;
      targets.push({
        sessionId,
        kind: "job",
        id: `swarm-wakeup/${swarmId}/${sessionId}/${through}`,
        stop: async () => {
          const curPending = this.pendingDeliveries.get(sessionId);
          const curBuffered = this.bufferedDeliveries.get(sessionId);
          const curOwner = curPending ?? curBuffered;
          if (!curOwner || curOwner.swarmId !== swarmId || curOwner.memberName !== memberName) return false;
          const prevCount = (curBuffered?.messages.length ?? 0) + (curPending?.messages.length ?? 0);
          if (curBuffered !== undefined && (curBuffered.messages.at(-1)?.seq ?? 0) <= through) {
            this.bufferedDeliveries.delete(sessionId);
          }
          const remaining = (curPending?.messages ?? []).filter((message) => message.seq > through);
          const remainingBuffered = this.bufferedDeliveries.get(sessionId)?.messages.length ?? 0;
          if (remaining.length + remainingBuffered === prevCount) return false;
          this.advanceOutbox(sessionId, curOwner, remaining, true);
          this.emitUpdated(swarmId, this.requireTeam(swarmId).root_session_id as SessionId);
          return true;
        },
      });
    }
    return targets;
  }

  /** Synchronizes `swarm_delivery_outbox` with the exact union of in-flight buffered + pending messages. */
  private syncOutboxRow(sessionId: SessionId): void {
    const buffered = this.bufferedDeliveries.get(sessionId);
    const pending = this.pendingDeliveries.get(sessionId);
    const combined = [...(buffered?.messages ?? []), ...(pending?.messages ?? [])];
    const owner = buffered ?? pending;
    if (combined.length === 0 || owner === undefined) {
      this.stmtDeleteOutbox.run(sessionId);
      return;
    }
    const fromSeq = combined[0]?.seq ?? 0;
    const toSeq = combined.at(-1)?.seq ?? fromSeq;
    const introHeader = buffered?.introHeader ?? pending?.introHeader ?? null;
    const retries = pending?.retries ?? 0;
    this.stmtUpsertOutbox.run(
      sessionId,
      owner.swarmId,
      owner.memberName,
      Math.max(0, fromSeq - 1),
      fromSeq,
      toSeq,
      introHeader,
      retries,
      this.now(),
    );
  }

  /** Invoked inside `SessionStore.write` once a buffered `deliverTurnContext` batch commits to SQLite. */
  private commitBufferedDelivery(sessionId: SessionId, buffered: BufferedDelivery): void {
    if (this.bufferedDeliveries.get(sessionId) !== buffered) return;
    this.bufferedDeliveries.delete(sessionId);
    this.syncOutboxRow(sessionId);
    if (!this.pendingDeliveries.has(sessionId)) {
      this.notifyActivity();
    } else if (!this.disposed && !this.isKilling(sessionId)) {
      this.scheduleDeliveryFlush(sessionId, 0);
    }
  }

  /** Reclaims an unpersisted buffered batch back onto the head of `pendingDeliveries` in strict FIFO order. */
  private reclaimBufferedDelivery(sessionId: SessionId): boolean {
    const buffered = this.bufferedDeliveries.get(sessionId);
    if (buffered === undefined) return false;
    this.bufferedDeliveries.delete(sessionId);
    const existing = this.pendingDeliveries.get(sessionId);
    const nowMs = this.now();
    if (existing !== undefined) {
      existing.messages.unshift(...buffered.messages);
      if (buffered.introHeader !== undefined && existing.introHeader === undefined) {
        existing.introHeader = buffered.introHeader;
      }
    } else {
      this.pendingDeliveries.set(sessionId, {
        swarmId: buffered.swarmId,
        memberName: buffered.memberName,
        messages: [...buffered.messages],
        ...(buffered.introHeader !== undefined ? { introHeader: buffered.introHeader } : {}),
        firstQueuedAt: nowMs,
        compactionSince: null,
        retries: 0,
      });
    }
    this.syncOutboxRow(sessionId);
    return true;
  }

  /** Both delivery and cancellation consume a prefix. Commit it before releasing the in-memory job. */
  private advanceOutbox(
    sessionId: SessionId,
    pending: Pick<PendingDelivery, "swarmId" | "memberName">,
    remaining: SwarmMessage[],
    stopped: boolean,
  ): void {
    const { swarmId, memberName } = pending;
    const now = this.now();
    this.deps.storage.transaction(() => {
      const buffered = this.bufferedDeliveries.get(sessionId);
      const combined = [...(buffered?.messages ?? []), ...remaining];
      const from = combined[0]?.seq;
      const to = combined.at(-1)?.seq;
      this.stmtDeleteOutbox.run(sessionId);
      if (from !== undefined && to !== undefined) {
        this.stmtUpsertOutbox.run(
          sessionId,
          swarmId,
          memberName,
          Math.max(0, from - 1),
          from,
          to,
          buffered?.introHeader ?? null,
          0,
          now,
        );
      }
      if (stopped && !this.isKilling(sessionId)) this.stmtUpdateMemberState.run("stopped", now, swarmId, memberName);
    });
    if (remaining.length === 0) {
      this.forgetPendingDelivery(sessionId, false);
      return;
    }
    this.pendingDeliveries.set(sessionId, {
      swarmId,
      memberName,
      messages: remaining,
      firstQueuedAt: now,
      compactionSince: null,
      retries: 0,
    });
    this.scheduleDeliveryFlush(sessionId, this.coalesceMs);
  }

  private clearPendingDelivery(sessionId: SessionId): void {
    this.bufferedDeliveries.delete(sessionId);
    this.stmtDeleteOutbox.run(sessionId);
    this.forgetPendingDelivery(sessionId, true);
  }

  private forgetPendingDelivery(sessionId: SessionId, clearBuffered = true): void {
    const timer = this.deliveryTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.deliveryTimers.delete(sessionId);
    }
    const deletedPending = this.pendingDeliveries.delete(sessionId);
    const deletedBuffered = clearBuffered ? this.bufferedDeliveries.delete(sessionId) : false;
    if (deletedPending || deletedBuffered) this.notifyActivity();
  }

  private dropDeliveryWithNotice(sessionId: SessionId, pending: PendingDelivery, reason: string): void {
    if (this.pendingDeliveries.get(sessionId) !== pending) return;
    this.clearPendingDelivery(sessionId);
    if (this.disposed) return;
    try {
      const tRow = this.stmtGetTeamById.get(pending.swarmId) as unknown as TeamRow | undefined;
      if (tRow === undefined || tRow.status !== "active") return;
      this.postMessageInternal({
        swarmId: pending.swarmId,
        senderName: "system",
        senderKind: "system",
        body: `Dropped ${pending.messages.length} queued board notification(s) for "${pending.memberName}": ${reason}.`,
        skipWakeup: true,
      });
    } catch {
      // Never throw while reporting a dropped wakeup.
    }
  }

  private enqueueBoardDelivery(swarmId: SwarmId, member: MemberRow, message: SwarmMessage, introHeader?: string): void {
    if (this.disposed) return;
    const sessionId = member.session_id as SessionId;
    if (this.isKilling(sessionId)) return;

    // Fast path ONLY when there are no earlier buffered or pending messages (preserves strict FIFO seq order!).
    // Persist the outbox row BEFORE buffering into `deliverTurnContext`, and only consume it inside `onPersist`.
    if (
      introHeader === undefined &&
      !this.pendingDeliveries.has(sessionId) &&
      !this.bufferedDeliveries.has(sessionId) &&
      this.isSessionRunning(sessionId)
    ) {
      try {
        const text = this.formatDeliveryBlock(swarmId, member.name, [message]);
        if (this.deps.sessions.deliverTurnContext !== undefined) {
          const buffered: BufferedDelivery = {
            swarmId,
            memberName: member.name,
            messages: [message],
          };
          this.bufferedDeliveries.set(sessionId, buffered);
          this.syncOutboxRow(sessionId);
          const accepted = this.deps.sessions.deliverTurnContext(sessionId, {
            source: "swarm-board",
            text,
            isPending: () => this.bufferedDeliveries.get(sessionId) === buffered,
            onPersist: () => this.commitBufferedDelivery(sessionId, buffered),
          });
          if (accepted) {
            if (this.bufferedDeliveries.get(sessionId) === buffered) {
              this.notifyActivity();
            }
            return;
          }
          if (this.bufferedDeliveries.get(sessionId) === buffered) {
            this.bufferedDeliveries.delete(sessionId);
          }
        } else {
          this.deps.sessions.appendContextMessage(sessionId, { source: "swarm-board", text });
          this.stmtDeleteOutbox.run(sessionId);
          return;
        }
      } catch (error) {
        this.bufferedDeliveries.delete(sessionId);
        this.ctx.logger.warn("swarm live context delivery failed; falling back to mailbox queue", {
          swarmId,
          member: member.name,
          sessionId,
          error,
        });
      }
    }

    const nowMs = this.now();
    const existing = this.pendingDeliveries.get(sessionId);
    if (existing !== undefined) {
      existing.messages.push(message);
      if (introHeader !== undefined && existing.introHeader === undefined) {
        existing.introHeader = introHeader;
      }
      // Fresh message resets transient retry budget so a new mention isn't dropped immediately.
      existing.retries = 0;
    } else {
      this.pendingDeliveries.set(sessionId, {
        swarmId,
        memberName: member.name,
        messages: [message],
        ...(introHeader !== undefined ? { introHeader } : {}),
        firstQueuedAt: nowMs,
        compactionSince: null,
        retries: 0,
      });
      this.notifyActivity();
    }

    const entry = this.pendingDeliveries.get(sessionId);
    this.syncOutboxRow(sessionId);
    const elapsed = entry !== undefined ? Math.max(0, nowMs - entry.firstQueuedAt) : 0;
    const delay = introHeader !== undefined ? 0 : Math.max(0, Math.min(this.coalesceMs, this.maxCoalesceMs - elapsed));
    this.scheduleDeliveryFlush(sessionId, delay);
  }

  private scheduleDeliveryFlush(sessionId: SessionId, delayMs: number): void {
    const prev = this.deliveryTimers.get(sessionId);
    if (prev !== undefined) clearTimeout(prev);
    const timer = setTimeout(() => {
      if (this.deliveryTimers.get(sessionId) !== timer) return;
      this.deliveryTimers.delete(sessionId);
      const pending = this.pendingDeliveries.get(sessionId);
      try {
        this.flushDelivery(sessionId);
      } catch (error) {
        this.ctx.logger.warn("swarm delivery flush crashed unexpectedly", { sessionId, error });
        if (this.pendingDeliveries.get(sessionId) === pending) this.clearPendingDelivery(sessionId);
      }
    }, delayMs);
    timer.unref?.();
    this.deliveryTimers.set(sessionId, timer);
  }

  private takeBoundedBatch(messages: SwarmMessage[], introHeader?: string): SwarmMessage[] {
    const baseLen = (introHeader?.length ?? 0) + 512;
    let total = baseLen;
    const batch: SwarmMessage[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (m === undefined) continue;
      const itemLen = m.body.length + 64;
      if (batch.length > 0 && total + itemLen > MAX_DELIVERY_CHARS) {
        break;
      }
      batch.push(m);
      total += itemLen;
    }
    return batch;
  }

  private flushDelivery(sessionId: SessionId): void {
    if (this.disposed || this.isKilling(sessionId)) {
      if (this.pendingDeliveries.delete(sessionId)) this.notifyActivity();
      return;
    }
    const pending = this.pendingDeliveries.get(sessionId);
    if (pending === undefined || pending.messages.length === 0) {
      if (this.pendingDeliveries.delete(sessionId)) this.notifyActivity();
      return;
    }

    const tRow = this.stmtGetTeamById.get(pending.swarmId) as unknown as TeamRow | undefined;
    const mRow = this.stmtGetMember.get(pending.swarmId, pending.memberName) as unknown as MemberRow | undefined;
    if (tRow === undefined || tRow.status === "closed" || mRow === undefined || mRow.state === "killed") {
      this.stmtDeleteOutbox.run(sessionId);
      this.pendingDeliveries.delete(sessionId);
      this.notifyActivity();
      return;
    }
    if (this.deps.sessions.getSummary(sessionId) === undefined) {
      this.stmtDeleteOutbox.run(sessionId);
      this.pendingDeliveries.delete(sessionId);
      this.notifyActivity();
      return;
    }

    const batch = this.takeBoundedBatch(pending.messages, pending.introHeader);
    const text = this.formatDeliveryBlock(pending.swarmId, pending.memberName, batch, pending.introHeader);

    const finalizeDelivered = (): void => {
      if (this.pendingDeliveries.get(sessionId) !== pending) return;
      this.advanceOutbox(sessionId, pending, pending.messages.slice(batch.length), false);
    };

    if (this.isSessionRunning(sessionId)) {
      // Wait for any already-buffered running-turn batch to persist (or turn end) to preserve strict FIFO order.
      if (this.bufferedDeliveries.has(sessionId)) {
        return;
      }
      try {
        if (this.deps.sessions.deliverTurnContext !== undefined) {
          const remaining = pending.messages.slice(batch.length);
          const buffered: BufferedDelivery = {
            swarmId: pending.swarmId,
            memberName: pending.memberName,
            messages: batch,
            ...(pending.introHeader !== undefined ? { introHeader: pending.introHeader } : {}),
          };
          this.bufferedDeliveries.set(sessionId, buffered);
          if (remaining.length === 0) {
            this.pendingDeliveries.delete(sessionId);
          } else {
            this.pendingDeliveries.set(sessionId, {
              swarmId: pending.swarmId,
              memberName: pending.memberName,
              messages: remaining,
              firstQueuedAt: this.now(),
              compactionSince: null,
              retries: 0,
            });
          }
          // Outbox row stays intact on disk until `onPersist` commits inside `SessionStore.write`.
          this.syncOutboxRow(sessionId);
          const delivered = this.deps.sessions.deliverTurnContext(sessionId, {
            source: "swarm-board",
            text,
            isPending: () => this.bufferedDeliveries.get(sessionId) === buffered,
            onPersist: () => this.commitBufferedDelivery(sessionId, buffered),
          });
          if (delivered) {
            return;
          }
          // Not accepted -> restore batch back onto `pendingDeliveries` and fall through to retry/backoff.
          this.reclaimBufferedDelivery(sessionId);
        } else {
          this.deps.sessions.appendContextMessage(sessionId, { source: "swarm-board", text });
          finalizeDelivered();
          return;
        }
      } catch (error) {
        this.reclaimBufferedDelivery(sessionId);
        if (isSokamiError(error) && PERMANENT_DELIVERY_ERROR_CODES.has(error.code)) {
          this.ctx.logger.warn("dropping swarm wakeup due to permanent live-delivery error", {
            swarmId: pending.swarmId,
            member: pending.memberName,
            code: error.code,
          });
          this.dropDeliveryWithNotice(sessionId, pending, `${error.code}`);
          return;
        }
      }
    } else if (this.deps.sessions.isCompacting?.(sessionId) === true) {
      const nowMs = this.now();
      if (pending.compactionSince === null) {
        pending.compactionSince = nowMs;
      }
      if (nowMs - pending.compactionSince < MAX_COMPACTION_WAIT_MS) {
        this.scheduleDeliveryFlush(sessionId, 1_500);
        return;
      }
      this.ctx.logger.warn("dropping swarm wakeup after compaction wait timeout", {
        swarmId: pending.swarmId,
        member: pending.memberName,
        queuedCount: pending.messages.length,
      });
      this.dropDeliveryWithNotice(sessionId, pending, "context compaction wait timed out");
      return;
    } else {
      pending.compactionSince = null;
      try {
        const remaining = pending.messages.slice(batch.length);
        let persisted = false;
        const commitIdleOutbox = (): void => {
          persisted = true;
          const nowMs = this.now();
          const buffered = this.bufferedDeliveries.get(sessionId);
          const combined = [...(buffered?.messages ?? []), ...remaining];
          const from = combined[0]?.seq;
          const to = combined.at(-1)?.seq;
          this.stmtDeleteOutbox.run(sessionId);
          if (from !== undefined && to !== undefined) {
            this.stmtUpsertOutbox.run(
              sessionId,
              pending.swarmId,
              pending.memberName,
              Math.max(0, from - 1),
              from,
              to,
              buffered?.introHeader ?? null,
              0,
              nowMs,
            );
          }
        };
        if (this.deps.sessions.startSystemTurn !== undefined) {
          this.deps.sessions.startSystemTurn(sessionId, [{ source: "swarm-board", text, onPersist: commitIdleOutbox }]);
        } else {
          this.deps.sessions.startTurn(sessionId, {
            text,
            actor: "system",
            onTurnPersist: () => commitIdleOutbox(),
          });
        }
        if (persisted) {
          if (this.pendingDeliveries.get(sessionId) === pending) {
            if (remaining.length === 0) {
              this.forgetPendingDelivery(sessionId, false);
            } else {
              this.pendingDeliveries.set(sessionId, {
                swarmId: pending.swarmId,
                memberName: pending.memberName,
                messages: remaining,
                firstQueuedAt: this.now(),
                compactionSince: null,
                retries: 0,
              });
              this.scheduleDeliveryFlush(sessionId, this.coalesceMs);
            }
          }
          try {
            this.stmtUpdateMemberState.run("working", this.now(), pending.swarmId, pending.memberName);
            this.emitUpdated(pending.swarmId, tRow.root_session_id as SessionId);
          } catch (postErr) {
            this.ctx.logger.warn("swarm post-wakeup state update failed", {
              swarmId: pending.swarmId,
              member: pending.memberName,
              error: postErr,
            });
          }
          return;
        }
        // Persistence hook did not fire -> retain SQLite outbox intact and retry via backoff!
        this.ctx.logger.warn("swarm idle wakeup returned without persistence confirmation; retaining outbox", {
          swarmId: pending.swarmId,
          member: pending.memberName,
          sessionId,
        });
      } catch (error) {
        if (isSokamiError(error) && PERMANENT_DELIVERY_ERROR_CODES.has(error.code)) {
          this.ctx.logger.warn("dropping swarm wakeup due to permanent session error", {
            swarmId: pending.swarmId,
            member: pending.memberName,
            code: error.code,
          });
          this.dropDeliveryWithNotice(sessionId, pending, `${error.code}`);
          return;
        }
      }
    }

    const curPending = this.pendingDeliveries.get(sessionId);
    if (
      curPending === undefined ||
      curPending.swarmId !== pending.swarmId ||
      curPending.memberName !== pending.memberName
    ) {
      return;
    }
    curPending.retries = Math.max(curPending.retries, pending.retries) + 1;
    if (curPending.retries >= MAX_DELIVERY_RETRIES) {
      this.ctx.logger.warn("dropping swarm wakeup after max retries", {
        swarmId: curPending.swarmId,
        member: curPending.memberName,
        queuedCount: curPending.messages.length,
        retries: curPending.retries,
      });
      this.dropDeliveryWithNotice(sessionId, curPending, `failed after ${curPending.retries} attempts`);
      return;
    }
    this.syncOutboxRow(sessionId);
    const backoff = Math.min(5_000, Math.max(50, this.coalesceMs) * curPending.retries);
    this.scheduleDeliveryFlush(sessionId, backoff);
  }

  private formatDeliveryBlock(
    swarmId: SwarmId,
    memberName: string,
    messages: readonly SwarmMessage[],
    introHeader?: string,
  ): string {
    const lines: string[] = [];
    if (introHeader !== undefined) {
      lines.push(introHeader, "");
    }
    lines.push(`[Swarm message board update for @${memberName} (team ${swarmId})]`);
    for (const msg of messages) {
      lines.push(`--- #${msg.seq} from @${msg.senderName} (${msg.senderKind}) ---`, msg.body);
    }
    lines.push(
      "",
      "Respond via `swarm_post` with explicit `@mentions` (e.g. `@coordinator`, `@<peer>`, or `@all`) so the right teammate wakes up; update shared tasks via `swarm_task`.",
    );
    return lines.join("\n");
  }

  // ---- Shared task board ----

  private buildTaskEdgeMap(swarmId: SwarmId): Map<string, readonly string[]> {
    const all = this.stmtListTasks.all(swarmId) as unknown as TaskRow[];
    const edgeMap = new Map<string, readonly string[]>();
    for (const r of all) {
      edgeMap.set(r.id, safeJsonStringArray(r.depends_on_json));
    }
    return edgeMap;
  }

  private validateAssignee(swarmId: SwarmId, raw: string | null): string | null {
    if (raw === null || raw.trim() === "") return null;
    const normalized = normalizeMemberName(raw);
    const mRow = this.stmtGetMember.get(swarmId, normalized) as unknown as MemberRow | undefined;
    if (mRow === undefined) {
      throw new SokamiError(SwarmErrorCode.memberNotFound, `Assignee "@${normalized}" is not in this swarm.`);
    }
    if (mRow.state === "killed") {
      throw new SokamiError(SwarmErrorCode.memberKilled, `Cannot assign task to killed member "@${normalized}".`);
    }
    return normalized;
  }

  private validateDependsOn(swarmId: SwarmId, taskId: SwarmTaskId, rawDeps: readonly SwarmTaskId[]): SwarmTaskId[] {
    const deps = Array.from(new Set(rawDeps));
    if (deps.length === 0) return [];
    const edgeMap = this.buildTaskEdgeMap(swarmId);
    for (const dep of deps) {
      if (!edgeMap.has(dep)) {
        throw new SokamiError(SwarmErrorCode.taskNotFound, `Dependency task not found: ${dep}`);
      }
    }
    if (wouldCreateTaskCycle(taskId, deps, edgeMap)) {
      throw new SokamiError(SwarmErrorCode.invalidArgs, "Task dependency cycle detected.");
    }
    return deps;
  }

  createTask(input: {
    readonly swarmId: SwarmId;
    readonly title: string;
    readonly description?: string;
    readonly sliceTarget?: string | null;
    readonly assignee?: string | null;
    readonly dependsOn?: readonly SwarmTaskId[];
    readonly createdBy: string;
  }): SwarmTask {
    const teamRow = this.requireActiveTeam(input.swarmId);
    const title = input.title.trim().slice(0, 200);
    if (title === "") throw new SokamiError(SwarmErrorCode.invalidArgs, "Task title must be non-empty.");
    const assignee = this.validateAssignee(input.swarmId, input.assignee ?? null);
    const time = this.now();
    const id = newId("stk", time);
    const deps = this.validateDependsOn(input.swarmId, id, input.dependsOn ?? []);
    const slice =
      input.sliceTarget !== undefined && input.sliceTarget !== null && input.sliceTarget.trim() !== ""
        ? input.sliceTarget.trim().slice(0, 400)
        : null;

    this.deps.storage.transaction(() => {
      this.stmtInsertTask.run(
        id,
        input.swarmId,
        title,
        (input.description ?? "").trim().slice(0, 8_000),
        slice,
        assignee,
        JSON.stringify(deps),
        input.createdBy,
        time,
        time,
      );
      this.stmtTouchTeam.run(time, input.swarmId);
    });
    this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
    return this.toTask(this.stmtGetTask.get(input.swarmId, id) as unknown as TaskRow);
  }

  updateTask(input: {
    readonly swarmId: SwarmId;
    readonly taskId: SwarmTaskId;
    readonly callerName: string;
    readonly isClaim?: boolean;
    readonly title?: string;
    readonly description?: string;
    readonly sliceTarget?: string | null;
    readonly status?: SwarmTaskStatus;
    readonly assignee?: string | null;
    readonly dependsOn?: readonly SwarmTaskId[];
    readonly note?: string | null;
  }): SwarmTask {
    const teamRow = this.requireActiveTeam(input.swarmId);
    const row = this.stmtGetTask.get(input.swarmId, input.taskId) as unknown as TaskRow | undefined;
    if (row === undefined) {
      throw new SokamiError(SwarmErrorCode.taskNotFound, `Task not found: ${input.taskId}`);
    }

    const isPrivileged = input.callerName === "user" || input.callerName === "coordinator";
    if (!isPrivileged) {
      const callerMember = this.stmtGetMember.get(input.swarmId, input.callerName) as unknown as MemberRow | undefined;
      if (callerMember === undefined || callerMember.state === "killed") {
        throw new SokamiError(SwarmErrorCode.memberKilled, `Member "@${input.callerName}" cannot update tasks.`);
      }
      if (input.isClaim === true) {
        if (row.status === "done" || row.status === "failed") {
          throw new SokamiError(
            SwarmErrorCode.forbidden,
            `Task "${row.title}" is already ${row.status}; ask @coordinator to reopen it.`,
          );
        }
        if (row.assignee !== null && row.assignee !== input.callerName) {
          const holder = this.stmtGetMember.get(input.swarmId, row.assignee) as unknown as MemberRow | undefined;
          // P1-16: Prevent workers from hijacking ANY task (pending/blocked/in_progress) owned by a living teammate.
          if (holder !== undefined && holder.state !== "killed") {
            throw new SokamiError(
              SwarmErrorCode.forbidden,
              `Task "${row.title}" is already assigned to active member @${row.assignee}; ask @coordinator to reassign it.`,
            );
          }
        }
      } else {
        const ownsTask =
          row.assignee === input.callerName || (row.assignee === null && row.created_by === input.callerName);
        if (!ownsTask) {
          throw new SokamiError(
            SwarmErrorCode.forbidden,
            `Worker "@${input.callerName}" may only update tasks assigned to itself (current assignee: ${row.assignee ?? "unassigned"}).`,
          );
        }
        if (
          input.assignee !== undefined &&
          input.assignee !== null &&
          normalizeMemberName(input.assignee) !== input.callerName
        ) {
          throw new SokamiError(
            SwarmErrorCode.forbidden,
            `Worker "@${input.callerName}" cannot reassign a task to another teammate; ask @coordinator.`,
          );
        }
      }
    }

    const nextTitle = input.title !== undefined ? input.title.trim().slice(0, 200) : row.title;
    if (nextTitle === "") throw new SokamiError(SwarmErrorCode.invalidArgs, "Task title must be non-empty.");
    const nextDesc = input.description !== undefined ? input.description.trim().slice(0, 8_000) : row.description;
    const nextSlice =
      input.sliceTarget !== undefined
        ? input.sliceTarget !== null && input.sliceTarget.trim() !== ""
          ? input.sliceTarget.trim().slice(0, 400)
          : null
        : row.slice_target;
    const nextStatus = input.status ?? asTaskStatus(row.status);
    const nextAssignee =
      input.assignee !== undefined ? this.validateAssignee(input.swarmId, input.assignee) : row.assignee;
    const nextDepsJson =
      input.dependsOn !== undefined
        ? JSON.stringify(this.validateDependsOn(input.swarmId, input.taskId, input.dependsOn))
        : row.depends_on_json;
    const nextNote =
      input.note !== undefined ? (input.note !== null ? input.note.trim().slice(0, 2_000) : null) : row.note;

    const time = this.now();
    this.deps.storage.transaction(() => {
      this.stmtUpdateTask.run(
        nextTitle,
        nextDesc,
        nextSlice,
        nextStatus,
        nextAssignee,
        nextDepsJson,
        nextNote,
        time,
        input.swarmId,
        input.taskId,
      );
      this.stmtTouchTeam.run(time, input.swarmId);
    });
    this.emitUpdated(input.swarmId, teamRow.root_session_id as SessionId);
    return this.toTask(this.stmtGetTask.get(input.swarmId, input.taskId) as unknown as TaskRow);
  }

  deleteTask(swarmId: SwarmId, taskId: SwarmTaskId, callerName: string): boolean {
    const teamRow = this.requireActiveTeam(swarmId);
    const row = this.stmtGetTask.get(swarmId, taskId) as unknown as TaskRow | undefined;
    if (row === undefined) return false;
    if (callerName !== "user" && callerName !== "coordinator" && row.created_by !== callerName) {
      throw new SokamiError(SwarmErrorCode.forbidden, `Worker "@${callerName}" may only delete tasks it created.`);
    }
    const time = this.now();
    const deleted = this.deps.storage.transaction(() => {
      const info = this.stmtDeleteTask.run(swarmId, taskId);
      if (Number(info.changes) === 0) return false;
      const remaining = this.stmtListTasks.all(swarmId) as unknown as TaskRow[];
      for (const sibling of remaining) {
        const parsed = safeJsonStringArray(sibling.depends_on_json);
        if (parsed.includes(taskId)) {
          const next = parsed.filter((dep) => dep !== taskId);
          this.stmtUpdateTaskDeps.run(JSON.stringify(next), time, swarmId, sibling.id);
        }
      }
      this.stmtTouchTeam.run(time, swarmId);
      return true;
    });
    if (deleted) {
      this.emitUpdated(swarmId, teamRow.root_session_id as SessionId);
    }
    return deleted;
  }

  // ---- Session & project lifecycle hooks ----

  handleTurnStarted(sessionId: SessionId): void {
    if (this.disposed) return;
    const mRow = this.stmtGetActiveMemberBySession.get(sessionId) as unknown as MemberRow | undefined;
    if (mRow === undefined || mRow.state === "killed") return;
    const tRow = this.stmtGetTeamById.get(mRow.swarm_id) as unknown as TeamRow | undefined;
    if (tRow === undefined || tRow.status !== "active") return;
    const time = this.now();
    this.lastActivityTouch.set(sessionId, time);
    this.stmtUpdateMemberState.run("working", time, mRow.swarm_id, mRow.name);
    this.emitUpdated(mRow.swarm_id as SwarmId, tRow.root_session_id as SessionId);
  }

  handleTurnCompleted(
    sessionId: SessionId,
    status: "completed" | "failed" | "interrupted",
    hasQueuedMessages?: boolean,
  ): void {
    if (this.disposed) return;
    // Reclaim any running-turn `deliverTurnContext` batch whose `onPersist` never fired before turn end.
    this.reclaimBufferedDelivery(sessionId);
    const mRow = this.stmtGetActiveMemberBySession.get(sessionId) as unknown as MemberRow | undefined;
    if (mRow === undefined || mRow.state === "killed") {
      this.clearPendingDelivery(sessionId);
      return;
    }
    const tRow = this.stmtGetTeamById.get(mRow.swarm_id) as unknown as TeamRow | undefined;
    if (tRow === undefined || tRow.status !== "active") {
      this.clearPendingDelivery(sessionId);
      return;
    }
    const time = this.now();
    this.lastActivityTouch.set(sessionId, time);
    if (hasQueuedMessages === true) {
      this.stmtTouchMemberActivity.run(time, mRow.swarm_id, mRow.name);
      return;
    }
    const nextState: SwarmMemberState = status === "interrupted" ? "stopped" : "waiting";
    this.stmtUpdateMemberState.run(nextState, time, mRow.swarm_id, mRow.name);
    this.emitUpdated(mRow.swarm_id as SwarmId, tRow.root_session_id as SessionId);

    // Kick any queued (or reclaimed unpersisted) board messages right away once the session becomes idle.
    if (this.pendingDeliveries.has(sessionId) && !this.isKilling(sessionId)) {
      this.scheduleDeliveryFlush(sessionId, 0);
    }
  }

  handleSessionEvent(sessionId: SessionId, eventType: string): void {
    if (this.disposed) return;
    const mRow = this.stmtGetActiveMemberBySession.get(sessionId) as unknown as MemberRow | undefined;
    if (mRow === undefined || mRow.state === "killed") return;
    const tRow = this.stmtGetTeamById.get(mRow.swarm_id) as unknown as TeamRow | undefined;
    if (tRow === undefined || tRow.status !== "active") return;

    if (eventType === "session.model_changed") {
      this.emitUpdated(mRow.swarm_id as SwarmId, tRow.root_session_id as SessionId);
      return;
    }

    const time = this.now();
    const prev = this.lastActivityTouch.get(sessionId) ?? 0;
    if (time - prev >= ACTIVITY_TOUCH_THROTTLE_MS) {
      this.lastActivityTouch.set(sessionId, time);
      this.stmtTouchMemberActivity.run(time, mRow.swarm_id, mRow.name);
    }
  }

  handleApprovalChanged(sessionId: SessionId): void {
    if (this.disposed) return;
    const mRow = this.stmtGetActiveMemberBySession.get(sessionId) as unknown as MemberRow | undefined;
    if (mRow === undefined) return;
    const tRow = this.stmtGetTeamById.get(mRow.swarm_id) as unknown as TeamRow | undefined;
    if (tRow === undefined || tRow.status !== "active") return;
    this.emitUpdated(mRow.swarm_id as SwarmId, tRow.root_session_id as SessionId);
  }

  handleProjectRemoved(projectId: ProjectId): void {
    if (this.disposed) return;
    const affected = this.stmtListTeamsByProjectAll.all(projectId) as unknown as TeamRow[];
    if (affected.length === 0) return;
    this.stmtClearProject.run(this.now(), projectId);
    for (const row of affected) {
      this.emitUpdated(row.id as SwarmId, row.root_session_id as SessionId);
    }
  }

  /**
   * Handles root or single-worker session deletion safely:
   * - Never deletes `coordinator`'s root Git worktree!
   * - Deletes team row(s) immediately upfront to close async race windows.
   * - Stops all worker turns concurrently before non-forced (`force: false`) worktree cleanup so dirty edits are never silently wiped.
   */
  /** Clears pending/buffered board wakeups for a rewound session so stale mentions never auto-wake it (F-P1-96). */
  handleSessionRewound(sessionId: SessionId): void {
    if (this.disposed) return;
    this.clearPendingDelivery(sessionId);
  }

  async handleSessionDeleted(sessionId: SessionId): Promise<void> {
    if (this.disposed) return;
    this.clearPendingDelivery(sessionId);
    this.lastActivityTouch.delete(sessionId);

    const rootTeams = this.stmtListTeamsByRoot.all(sessionId) as unknown as TeamRow[];
    if (rootTeams.length > 0) {
      const workerSessionIds: SessionId[] = [];
      const workerWorktrees: { readonly projectId: ProjectId; readonly path: string }[] = [];

      // Snapshot worker metadata & remove team rows synchronously first.
      this.deps.storage.transaction(() => {
        for (const team of rootTeams) {
          const members = this.stmtListMembers.all(team.id) as unknown as MemberRow[];
          for (const m of members) {
            const sid = m.session_id as SessionId;
            this.clearPendingDelivery(sid);
            this.lastActivityTouch.delete(sid);
            if (m.role !== "worker") continue;
            workerSessionIds.push(sid);
            if (m.workspace_mode === "worktree" && m.worktree_path !== null && team.project_id !== null) {
              workerWorktrees.push({ projectId: team.project_id as ProjectId, path: m.worktree_path });
            }
          }
          this.stmtDeleteTeam.run(team.id);
        }
      });

      if (workerSessionIds.length > 0) {
        await Promise.allSettled(
          workerSessionIds.map((sid) =>
            this.isSessionRunning(sid) ? Promise.resolve(this.deps.sessions.stopTurn(sid)) : Promise.resolve(),
          ),
        );
        if (this.deps.sessions.delete !== undefined) {
          await Promise.allSettled(
            workerSessionIds.map((sid) =>
              this.deps.sessions.getSummary(sid) !== undefined
                ? Promise.resolve(this.deps.sessions.delete?.(sid))
                : Promise.resolve(),
            ),
          );
        }
      }

      const git = this.deps.getGit();
      if (git !== undefined && workerWorktrees.length > 0) {
        await Promise.allSettled(
          workerWorktrees.map((wt) =>
            git
              .cleanupManagedWorktree(wt.projectId, {
                path: wt.path,
                deleteBranch: true,
                force: false,
              })
              .catch((error) => {
                this.ctx.logger.warn("skipped dirty swarm worker worktree cleanup on root session delete", {
                  worktreePath: wt.path,
                  error,
                });
              }),
          ),
        );
      }
      for (const team of rootTeams) {
        this.emitUpdated(team.id as SwarmId, sessionId);
      }
      return;
    }

    const asMember = this.stmtGetLatestMemberBySession.get(sessionId) as unknown as MemberRow | undefined;
    if (asMember !== undefined && asMember.role === "worker") {
      const tRow = this.stmtGetTeamById.get(asMember.swarm_id) as unknown as TeamRow | undefined;
      const time = this.now();
      this.stmtKillMember.run(time, time, asMember.swarm_id, asMember.name);
      // P1-11: Clamp any surviving child helpers against root's live permission mode so deleting an intermediate
      // worker can never leave a descendant more permissive than the coordinator.
      const perms = this.deps.getPermissions();
      if (perms !== undefined && tRow !== undefined) {
        const rootMode = perms.getMode(tRow.root_session_id as SessionId);
        const teamMembers = this.stmtListMembers.all(asMember.swarm_id) as unknown as MemberRow[];
        for (const m of teamMembers) {
          if (m.state === "killed" || m.session_id === sessionId) continue;
          const sid = m.session_id as SessionId;
          const mSum = this.deps.sessions.getSummary(sid);
          if (mSum?.parentSessionId === sessionId) {
            const clamped = strictestPermissionMode(perms.getMode(sid), rootMode);
            if (clamped !== undefined) {
              perms.initSessionMode(sid, clamped, { override: true });
            }
          }
        }
      }
      if (asMember.workspace_mode === "worktree" && asMember.worktree_path !== null && tRow?.project_id != null) {
        const teamMembers = this.stmtListMembers.all(asMember.swarm_id) as unknown as MemberRow[];
        const stillShared = teamMembers.some((m) => {
          if (m.session_id === sessionId || m.state === "killed") return false;
          return this.deps.sessions.getSummary(m.session_id as SessionId)?.worktree?.path === asMember.worktree_path;
        });
        const git = this.deps.getGit();
        if (git !== undefined && !stillShared) {
          await git
            .cleanupManagedWorktree(tRow.project_id as ProjectId, {
              path: asMember.worktree_path,
              deleteBranch: true,
              force: false,
            })
            .then(() => {
              if (!this.disposed) this.stmtClearMemberWorktree.run(asMember.swarm_id, asMember.name);
            })
            .catch((error) => {
              this.ctx.logger.warn("skipped dirty swarm worker worktree cleanup on worker delete", {
                swarmId: asMember.swarm_id,
                name: asMember.name,
                worktreePath: asMember.worktree_path,
                error,
              });
            });
        }
      }
      if (tRow !== undefined && !this.disposed) {
        this.emitUpdated(tRow.id as SwarmId, tRow.root_session_id as SessionId);
      }
    }
  }

  // ---- Stall watchdog ----

  /** Checks all active swarms for stalled progress and posts a bounded `@coordinator`-only nudge. */
  runWatchdogTick(): number {
    if (this.disposed || !this.isEnabled()) return 0;
    const settingThreshold = this.getStallThresholdMs();
    if (settingThreshold <= 0) return 0;

    const now = this.now();
    const teams = this.stmtListActiveTeams.all() as unknown as TeamRow[];
    let nudged = 0;

    const allPending = this.deps.getPermissions()?.listPending();
    const pendingSessionIds = new Set<SessionId>();
    if (allPending !== undefined) {
      for (const a of allPending.approvals) pendingSessionIds.add(a.sessionId);
      for (const c of allPending.clarifications) pendingSessionIds.add(c.sessionId);
      for (const p of allPending.plans) pendingSessionIds.add(p.sessionId);
    }

    for (const team of teams) {
      const swarmId = team.id as SwarmId;
      // P2-13: Honor live `swarm.stallThresholdSec` so raising the threshold applies to existing teams.
      const threshold = settingThreshold;
      const members = (this.stmtListMembers.all(swarmId) as unknown as MemberRow[]).map((r) => this.toMember(r));
      const livingWorkers = members.filter((m) => m.role === "worker" && m.state !== "killed");
      if (livingWorkers.length === 0) continue;
      if (members.some((m) => m.role === "coordinator" && m.state === "stopped")) continue;

      // Never auto-wake if any member OR nested child subagent is awaiting manual user approval/clarification/plan.
      const memberSessionSet = new Set<SessionId>(members.map((m) => m.sessionId));
      let hasAnyPending = members.some((m) => m.pendingApprovalCount > 0);
      if (!hasAnyPending && pendingSessionIds.size > 0) {
        for (const pendingSid of pendingSessionIds) {
          let cursor: SessionId | undefined = pendingSid;
          const seen = new Set<SessionId>();
          while (cursor !== undefined && !seen.has(cursor)) {
            seen.add(cursor);
            if (memberSessionSet.has(cursor)) {
              hasAnyPending = true;
              break;
            }
            cursor = this.deps.sessions.getSummary(cursor)?.parentSessionId;
          }
          if (hasAnyPending) break;
        }
      }
      if (hasAnyPending) continue;

      const tasks = (this.stmtListTasks.all(swarmId) as unknown as TaskRow[]).map((r) => this.toTask(r));
      const openTasks = tasks.filter(
        (t) => t.status === "pending" || t.status === "in_progress" || t.status === "blocked",
      );
      if (openTasks.length === 0) continue;

      const latest = this.stmtLatestMessageMeta.get(swarmId) as { max_seq?: number; max_ts?: number } | undefined;
      const latestSeq = typeof latest?.max_seq === "number" ? latest.max_seq : 0;
      const latestMsgTs = typeof latest?.max_ts === "number" && latest.max_ts > 0 ? latest.max_ts : team.created_at;
      // Include `team.updated_at` (task mutations) and `this.startedAt` (restart watermark) to prevent false nudges.
      const latestTs = Math.max(latestMsgTs, team.updated_at, this.startedAt);

      // Hard cap consecutive watchdog nudges between user messages so idle teams NEVER loop overnight!
      if (team.consecutive_nudges >= MAX_CONSECUTIVE_NUDGES) continue;
      if (team.last_nudge_at !== null && latestSeq <= team.last_nudge_seq) continue;
      if (team.last_nudge_at !== null && now - team.last_nudge_at < threshold * 2) continue;

      const working = members.filter((m) => m.state === "working");
      const allWorkersUserStopped = livingWorkers.every((w) => w.state === "stopped");
      const allIdleStalled = working.length === 0 && !allWorkersUserStopped && now - latestTs >= threshold;
      const stuckWorkers = working.filter((m) => now - m.lastActivityAt >= threshold * 2);

      if (!allIdleStalled && stuckWorkers.length === 0) continue;

      // Use plain names (NO `@` prefixes on worker/task labels) and pass `explicitTargets: ["coordinator"]`!
      const summaryLines = [
        `@coordinator [Swarm watchdog] Progress on "${team.title}" appears stalled for ${Math.round((now - latestTs) / 1000)}s.`,
        `Open tasks (${openTasks.length}): ${openTasks
          .slice(0, 8)
          .map((t) => `[${t.status}] ${t.title.replace(/@/g, "")}${t.assignee !== null ? ` (${t.assignee})` : ""}`)
          .join("; ")}`,
      ];
      if (stuckWorkers.length > 0) {
        summaryLines.push(`Long-running members: ${stuckWorkers.map((w) => w.name).join(", ")}`);
      }
      summaryLines.push(
        "Please check the board (`swarm_read_board`), ping whoever owns the next blocker, reassign/stop stuck workers, or close the swarm if done.",
      );

      const post = this.postMessageInternal({
        swarmId,
        senderName: "system",
        senderKind: "system",
        body: summaryLines.join("\n"),
        explicitTargets: ["coordinator"],
      });
      this.stmtUpdateTeamNudge.run(now, post.message.seq, team.consecutive_nudges + 1, now, swarmId);
      nudged += 1;
    }

    return nudged;
  }

  // ---- Dynamic Agent tools ----

  buildToolsForSession(scope: ToolScopeContext): ToolDefinition[] {
    if (!this.isEnabled()) return [];
    // Keep the 4 `swarm_*` tool definitions statically stable across root & forked/subagent sessions so parent-child
    // KV Prompt Cache prefixes never bust at byte 0; non-Swarm subagents are rejected at execution time in `resolveCaller` (F-P1-55).

    // Strict caller identity resolution — NEVER spoof `coordinator` for non-Swarm child sessions!
    const resolveCaller = (
      sessionId: SessionId,
      autoCreate: boolean,
      requireAlive = false,
    ): { readonly team: SwarmTeam; readonly member: SwarmMember } | null => {
      const direct = this.getMembership(sessionId);
      if (direct !== null) {
        // P1-12: If a root coordinator previously closed its Swarm and starts a new one (`autoCreate`),
        // call `ensureTeam(sessionId)` instead of returning the old closed team forever!
        if (autoCreate && direct.team.status === "closed" && direct.member.role === "coordinator") {
          const snap = this.ensureTeam(sessionId);
          const coord = snap.members.find((m) => m.sessionId === sessionId);
          if (coord === undefined) {
            throw new SokamiError(SwarmErrorCode.forbidden, "Caller is not a member of this Swarm team.");
          }
          return { team: snap.team, member: coord };
        }
        if (requireAlive && direct.member.state === "killed") {
          throw new SokamiError(SwarmErrorCode.memberKilled, `Member "@${direct.member.name}" has been killed.`);
        }
        return direct;
      }
      if (!autoCreate) return null;
      const summary = this.deps.sessions.getSummary(sessionId);
      if (summary === undefined || summary.kind === "subagent" || summary.parentSessionId !== undefined) {
        throw new SokamiError(
          SwarmErrorCode.forbidden,
          "Only a root session or an existing Swarm roster member can invoke Swarm team mutations.",
        );
      }
      const snap = this.ensureTeam(sessionId);
      const coord = snap.members.find((m) => m.sessionId === sessionId);
      if (coord === undefined) {
        throw new SokamiError(SwarmErrorCode.forbidden, "Caller is not a member of this Swarm team.");
      }
      return { team: snap.team, member: coord };
    };

    const swarmManage: ToolDefinition = {
      name: "swarm_manage",
      description:
        "Manage a persistent multi-agent Swarm team sharing a message board and task board. " +
        "Actions: `title`, `status`, `models`, `add` (supports `workspace: 'inherit'|'share'|'branch'|'worktree'`, `fork`, `n`, `tasks` sharding), " +
        "`model` (live-switch an idle member's model keeping its history; requires `name`), `stop` (stop another member's turn, jobs and queued wakeups by `name`; later mentions can wake them), " +
        "`integrate` (coordinator merges/squashes a worker's worktree branch before kill), `kill`, `close` (stop workers and their jobs, cancel team wakeups, keep the coordinator session).",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["title", "status", "models", "add", "model", "stop", "integrate", "kill", "close"],
          },
          title: { type: "string", description: "Short team title for action='title'." },
          name: { type: "string", description: "Worker roster name (lowercase a-z/0-9/-/_ up to 24 chars)." },
          brief: { type: "string", description: "Public assignment brief for action='add'." },
          model: { type: "string", description: "Model ID, modelId slug, or display name for action='add'|'model'." },
          reasoning: {
            type: "string",
            enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          },
          workspace: {
            type: "string",
            enum: ["inherit", "share", "branch", "worktree"],
            description: "'inherit' shares repo; 'share'/'branch'/'worktree' creates an isolated Git worktree.",
          },
          fork: { type: "string", description: "Optional roster name (e.g. 'coordinator') to fork history from." },
          n: { type: "number", description: "Spawn n copies (<name>-1..<name>-n) for action='add'." },
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "Per-worker shard slice targets (<name>-1..<name>-k); auto-creates shared tasks.",
          },
          cleanupWorktree: { type: "boolean", description: "Delete isolated worktree on kill (default true)." },
          force: { type: "boolean", description: "Force remove dirty worktree and unmerged branch on kill." },
          resume: { type: "boolean", description: "Wake member after switching model (default false)." },
          targetBranch: {
            type: "string",
            description: "Target branch for action='integrate' (default worktree base).",
          },
          strategy: {
            type: "string",
            enum: ["merge", "squash", "cherry_pick", "patch"],
            description: "Git integration strategy for action='integrate' (default 'squash').",
          },
        },
      },
      category: "write",
      concurrency: "exclusive",
      describeTarget: (args) => {
        const action = typeof args.action === "string" ? args.action : "status";
        const name = typeof args.name === "string" ? ` @${normalizeMemberName(args.name)}` : "";
        if (action === "add") {
          return {
            kind: "subagent",
            summary: `Swarm add${name}`,
          };
        }
        // P2-14: Allow non-filesystem coordination controls (`title`, `stop`, `close`, no-cleanup `kill`) in `plan` mode.
        const readOnly =
          action === "status" ||
          action === "models" ||
          action === "title" ||
          action === "stop" ||
          action === "close" ||
          (action === "kill" && args.cleanupWorktree === false);
        const forceKill = action === "kill" && args.force === true;
        return {
          kind: "meta",
          readOnly,
          ...(forceKill
            ? {
                forceAsk: true,
                forceAskReason: `Force-killing Swarm worker${name} permanently discards uncommitted worktree edits and deletes its branch.`,
              }
            : {}),
          summary: `Swarm ${action}${name}`,
        };
      },
      execute: async (rawArgs, execCtx) => {
        const parsed = manageToolSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid swarm_manage arguments: ${parsed.error.message}`);
        const d = parsed.data;
        try {
          if (d.action === "models") {
            const providers = this.deps.getModels()?.listProviders() ?? [];
            const lines = providers.flatMap((p) =>
              p.models.map(
                (m) =>
                  `- ${m.name} (id=${m.id}, modelId=${m.modelId}, provider=${p.name}, reasoning=[${m.reasoningLevels.join(",")}])`,
              ),
            );
            return {
              content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No models configured." }],
              isError: false,
            };
          }
          if (d.action === "status") {
            const caller = resolveCaller(execCtx.sessionId, false);
            if (caller === null) {
              return { content: [{ type: "text", text: "No active Swarm team for this session." }], isError: false };
            }
            const snap = this.buildSnapshot(caller.team.id, 1);
            const rosterLines = snap.members.map((m) => {
              const wt = m.worktreeBranch !== null ? ` branch=${m.worktreeBranch}` : "";
              const slice = m.sliceTarget !== null ? ` slice="${m.sliceTarget}"` : "";
              const apr = m.pendingApprovalCount > 0 ? ` awaiting_approval=${m.pendingApprovalCount}` : "";
              return `- @${m.name} [${m.role}] state=${m.state} model="${m.modelName}" addedBy=${m.addedBy}${wt}${slice}${apr}`;
            });
            return {
              content: [
                {
                  type: "text",
                  text: [
                    `Swarm "${snap.team.title}" (${snap.team.id}) — status=${snap.team.status}, messages=${snap.stats.messageCount}`,
                    `Tasks: pending=${snap.stats.taskCounts.pending} in_progress=${snap.stats.taskCounts.in_progress} blocked=${snap.stats.taskCounts.blocked} done=${snap.stats.taskCounts.done} failed=${snap.stats.taskCounts.failed}`,
                    "Roster:",
                    ...rosterLines,
                  ].join("\n"),
                },
              ],
              isError: false,
              details: {
                swarmId: snap.team.id,
                totalMembers: snap.stats.totalMembers,
                workingCount: snap.stats.workingCount,
                messageCount: snap.stats.messageCount,
              },
            };
          }
          if (d.action === "title") {
            if (d.title === undefined) return toolErr("Missing required `title` for action='title'.");
            const caller = resolveCaller(execCtx.sessionId, true, true);
            if (caller === null) return toolErr("No Swarm team found.");
            const team = this.setTitle(caller.team.id, d.title, caller.member.name);
            return { content: [{ type: "text", text: `Swarm title set to "${team.title}".` }], isError: false };
          }
          if (d.action === "add") {
            if (d.name === undefined || d.brief === undefined) {
              return toolErr("action='add' requires both `name` and `brief`.");
            }
            const caller = resolveCaller(execCtx.sessionId, true, true);
            if (caller === null) return toolErr("Unable to create or locate Swarm team.");
            const added = await this.addMembers({
              swarmId: caller.team.id,
              addedBy: caller.member.name,
              callerSessionId: execCtx.sessionId,
              beforeStepId: execCtx.stepId,
              name: d.name,
              brief: d.brief,
              ...(d.model !== undefined ? { model: d.model } : {}),
              ...(d.reasoning !== undefined ? { reasoning: d.reasoning } : {}),
              ...(d.workspace !== undefined ? { workspace: d.workspace } : {}),
              ...(d.fork !== undefined ? { fork: d.fork } : {}),
              ...(d.n !== undefined ? { n: d.n } : {}),
              ...(d.tasks !== undefined ? { tasks: d.tasks } : {}),
              signal: execCtx.signal,
            });
            const summary = added
              .map(
                (m) =>
                  `- @${m.name} (session=${m.sessionId}, model="${m.modelName}", workspace=${m.workspaceMode}${m.worktreeBranch !== null ? `:${m.worktreeBranch}` : ""}${m.sliceTarget !== null ? `, slice="${m.sliceTarget}"` : ""})`,
              )
              .join("\n");
            return {
              content: [{ type: "text", text: `Added ${added.length} Swarm member(s) and posted brief:\n${summary}` }],
              isError: false,
              details: { swarmId: caller.team.id, added: added.map((m) => m.name) },
            };
          }
          if (d.action === "model") {
            if (d.name === undefined) {
              return toolErr("action='model' requires an explicit idle target `name`.");
            }
            if (d.model === undefined) return toolErr("action='model' requires `model`.");
            const caller = resolveCaller(execCtx.sessionId, false, true);
            if (caller === null) return toolErr("No active Swarm team for this session.");
            const updated = this.setMemberModel({
              swarmId: caller.team.id,
              name: d.name,
              model: d.model,
              ...(d.reasoning !== undefined ? { reasoning: d.reasoning } : {}),
              ...(d.resume !== undefined ? { resume: d.resume } : {}),
              callerName: caller.member.name,
            });
            return {
              content: [
                {
                  type: "text",
                  text: `Switched @${updated.name} to model "${updated.modelName}" (reasoning=${updated.reasoning ?? "off"}).`,
                },
              ],
              isError: false,
            };
          }
          if (d.action === "stop") {
            if (d.name === undefined) {
              return toolErr("action='stop' requires an explicit target `name` (cannot self-stop).");
            }
            const caller = resolveCaller(execCtx.sessionId, false, true);
            if (caller === null) return toolErr("No active Swarm team for this session.");
            const updated = await this.stopMember({
              swarmId: caller.team.id,
              name: d.name,
              callerName: caller.member.name,
            });
            return {
              content: [{ type: "text", text: `Stopped @${updated.name} (state=${updated.state}).` }],
              isError: false,
            };
          }
          if (d.action === "integrate") {
            if (d.name === undefined) return toolErr("action='integrate' requires `name`.");
            const caller = resolveCaller(execCtx.sessionId, false, true);
            if (caller === null) return toolErr("No active Swarm team for this session.");
            const res = await this.integrateMemberWorktree({
              swarmId: caller.team.id,
              name: d.name,
              callerName: caller.member.name,
              ...(d.targetBranch !== undefined ? { targetBranch: d.targetBranch } : {}),
              ...(d.strategy !== undefined ? { strategy: d.strategy } : {}),
            });
            return {
              content: [{ type: "text", text: res.message }],
              isError: !res.ok,
              details: {
                ok: res.ok,
                strategy: res.strategy,
                targetBranch: res.targetBranch,
                ...(res.mergedSha !== undefined ? { mergedSha: res.mergedSha } : {}),
                ...(res.autoCommitted !== undefined ? { autoCommitted: res.autoCommitted } : {}),
                ...(res.conflicts !== undefined ? { conflicts: [...res.conflicts] } : {}),
              },
            };
          }
          if (d.action === "kill") {
            if (d.name === undefined) return toolErr("action='kill' requires `name`.");
            const caller = resolveCaller(execCtx.sessionId, false, true);
            if (caller === null) return toolErr("No active Swarm team for this session.");
            const res = await this.killMember({
              swarmId: caller.team.id,
              name: d.name,
              callerName: caller.member.name,
              ...(d.cleanupWorktree !== undefined ? { cleanupWorktree: d.cleanupWorktree } : {}),
              ...(d.force !== undefined ? { force: d.force } : {}),
            });
            return {
              content: [
                {
                  type: "text",
                  text: `Killed @${res.member.name}${res.worktreeRemoved ? " and removed its isolated worktree" : ""}.`,
                },
              ],
              isError: false,
            };
          }
          const caller = resolveCaller(execCtx.sessionId, false, true);
          if (caller === null) return toolErr("No active Swarm team for this session.");
          await this.closeSwarm(caller.team.id, { callerName: caller.member.name });
          return { content: [{ type: "text", text: `Closed Swarm "${caller.team.title}".` }], isError: false };
        } catch (err) {
          return toolErr(err instanceof Error ? err.message : String(err));
        }
      },
    };

    const swarmPost: ToolDefinition = {
      name: "swarm_post",
      description:
        "Post a message to the shared Swarm message board. Include explicit `@<member>`, `@coordinator`, or `@all` mentions to wake those teammates directly (peer-to-peer).",
      parameters: {
        type: "object",
        required: ["body"],
        properties: {
          body: {
            type: "string",
            description: "Public message text containing `@mentions` for whoever should wake up.",
          },
          channel: { type: "string", description: "Optional topic channel name (default 'general')." },
          threadId: { type: "string", description: "Optional thread identifier to group replies." },
          requestId: { type: "string", description: "Optional idempotency key to prevent duplicate posts on retry." },
        },
      },
      // Allowed in Plan mode (`readOnly: true` internal coordination message) so planning workers can report back!
      category: "read",
      concurrency: "shared",
      describeTarget: () => ({ kind: "meta", readOnly: true, summary: "Post message to Swarm board" }),
      execute: async (rawArgs, execCtx) => {
        const parsed = postToolSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid swarm_post arguments: ${parsed.error.message}`);
        try {
          const caller = resolveCaller(execCtx.sessionId, false, true);
          if (caller === null) {
            return toolErr("No active Swarm team for this session. Start one via `swarm_manage(action='add')` first.");
          }
          const res = this.postMessage({
            swarmId: caller.team.id,
            senderName: caller.member.name,
            senderKind: "agent",
            body: parsed.data.body,
            ...(parsed.data.channel !== undefined ? { channel: parsed.data.channel } : {}),
            ...(parsed.data.threadId !== undefined ? { threadId: parsed.data.threadId } : {}),
            ...(parsed.data.requestId !== undefined ? { requestId: parsed.data.requestId } : {}),
          });
          const wokenText =
            res.woken.length > 0 ? ` Woken: ${res.woken.map((n) => `@${n}`).join(", ")}.` : " (No teammates woken.)";
          return {
            content: [
              { type: "text", text: `Posted message #${res.message.seq} as @${caller.member.name}.${wokenText}` },
            ],
            isError: false,
            details: { seq: res.message.seq, woken: [...res.woken] },
          };
        } catch (err) {
          return toolErr(err instanceof Error ? err.message : String(err));
        }
      },
    };

    const swarmReadBoard: ToolDefinition = {
      name: "swarm_read_board",
      description:
        "Read messages from the shared Swarm message board (supports incremental `sinceSeq` and SQL-side `member` filter).",
      parameters: {
        type: "object",
        properties: {
          sinceSeq: { type: "number", description: "Return messages strictly after this sequence number (default 0)." },
          limit: { type: "number", description: "Max messages to return (1..200, default 50)." },
          member: { type: "string", description: "Optional sender roster name filter." },
          channel: { type: "string", description: "Optional board channel filter (e.g. 'general')." },
          threadId: { type: "string", description: "Optional thread identifier filter." },
        },
      },
      category: "read",
      concurrency: "shared",
      describeTarget: () => ({ kind: "meta", readOnly: true, summary: "Read Swarm message board" }),
      execute: async (rawArgs, execCtx) => {
        const parsed = readBoardToolSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid swarm_read_board arguments: ${parsed.error.message}`);
        try {
          const caller = resolveCaller(execCtx.sessionId, false);
          if (caller === null) return { content: [{ type: "text", text: "No Swarm team found." }], isError: false };
          const sinceSeq = parsed.data.sinceSeq ?? 0;
          const limit = parsed.data.limit ?? 50;
          const memberFilter = parsed.data.member !== undefined ? normalizeMemberName(parsed.data.member) : null;
          const channelFilter = parsed.data.channel?.trim() || null;
          const threadFilter = parsed.data.threadId?.trim() || null;
          const fetchLimit = channelFilter !== null || threadFilter !== null ? Math.min(limit * 4, 800) + 1 : limit + 1;
          const fetchedRows = (memberFilter !== null
            ? this.stmtListMessagesSinceBySender.all(caller.team.id, sinceSeq, memberFilter, fetchLimit)
            : this.stmtListMessagesSince.all(caller.team.id, sinceSeq, fetchLimit)) as unknown as MessageRow[];
          const filteredRows = fetchedRows.filter(
            (r) =>
              (channelFilter === null || (r.channel ?? "general") === channelFilter) &&
              (threadFilter === null || r.thread_id === threadFilter),
          );
          const hasMore = filteredRows.length > limit || fetchedRows.length >= fetchLimit;
          const rows = filteredRows.slice(0, limit);
          const latestMeta = this.stmtLatestMessageMeta.get(caller.team.id) as { max_seq?: number } | undefined;
          const latestSeq = typeof latestMeta?.max_seq === "number" ? latestMeta.max_seq : 0;
          if (rows.length === 0) {
            return {
              content: [
                { type: "text", text: `No matching messages after seq #${sinceSeq} (latestSeq=#${latestSeq}).` },
              ],
              isError: false,
              details: { count: 0, latestSeq, hasMore: false },
            };
          }
          const lastReturnedSeq = rows[rows.length - 1]?.seq ?? sinceSeq;
          const text = rows.map((r) => `#${r.seq} @${r.sender_name} (${r.sender_kind}):\n${r.body}`).join("\n\n");
          const footer = hasMore ? `\n\n[More messages available; pass sinceSeq=${lastReturnedSeq}]` : "";
          return {
            content: [{ type: "text", text: `${text}${footer}` }],
            isError: false,
            details: { count: rows.length, nextSeq: lastReturnedSeq, latestSeq, hasMore },
          };
        } catch (err) {
          return toolErr(err instanceof Error ? err.message : String(err));
        }
      },
    };

    const swarmTask: ToolDefinition = {
      name: "swarm_task",
      description:
        "Inspect, create, claim, update (including `dependsOn` and `sliceTarget`), or delete shared tasks on the Swarm task board.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "claim", "update", "delete"] },
          taskId: { type: "string", description: "Target task ID (`stk_...`) for claim/update/delete." },
          title: { type: "string" },
          description: { type: "string" },
          sliceTarget: { type: ["string", "null"] },
          status: { type: "string", enum: ["pending", "in_progress", "blocked", "done", "failed"] },
          assignee: { type: ["string", "null"] },
          dependsOn: { type: "array", items: { type: "string" } },
          note: { type: ["string", "null"] },
        },
      },
      category: "write",
      concurrency: "exclusive",
      describeTarget: (args) => {
        const action = typeof args.action === "string" ? args.action : "list";
        return {
          kind: "meta",
          // P2-14: Shared task-board bookkeeping never touches filesystem/network and is safe in `plan` mode.
          readOnly: true,
          summary: `Swarm task ${action}`,
        };
      },
      execute: async (rawArgs, execCtx) => {
        const parsed = taskToolSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid swarm_task arguments: ${parsed.error.message}`);
        const d = parsed.data;
        const action = d.action ?? "list";
        try {
          const caller = resolveCaller(execCtx.sessionId, action === "create", action !== "list");
          if (caller === null) {
            return { content: [{ type: "text", text: "No Swarm team found." }], isError: false };
          }
          if (action === "list") {
            const tasks = (this.stmtListTasks.all(caller.team.id) as unknown as TaskRow[]).map((r) => this.toTask(r));
            if (tasks.length === 0) {
              return { content: [{ type: "text", text: "No tasks on the Swarm board yet." }], isError: false };
            }
            const lines = tasks.map((t) => {
              const who = t.assignee !== null ? ` @${t.assignee}` : " unassigned";
              const deps = t.dependsOn.length > 0 ? ` deps=[${t.dependsOn.join(",")}]` : "";
              const slice = t.sliceTarget !== null ? ` slice="${t.sliceTarget}"` : "";
              const note = t.note !== null && t.note !== "" ? ` — ${t.note}` : "";
              return `- ${t.id} [${t.status}]${who}: ${t.title}${slice}${deps}${note}`;
            });
            return { content: [{ type: "text", text: lines.join("\n") }], isError: false };
          }
          if (action === "create") {
            if (d.title === undefined) return toolErr("action='create' requires `title`.");
            const task = this.createTask({
              swarmId: caller.team.id,
              title: d.title,
              ...(d.description !== undefined ? { description: d.description } : {}),
              ...(d.sliceTarget !== undefined ? { sliceTarget: d.sliceTarget } : {}),
              ...(d.assignee !== undefined ? { assignee: d.assignee } : {}),
              ...(d.dependsOn !== undefined ? { dependsOn: d.dependsOn } : {}),
              createdBy: caller.member.name,
            });
            return {
              content: [{ type: "text", text: `Created task ${task.id}: "${task.title}" [${task.status}].` }],
              isError: false,
              details: { taskId: task.id },
            };
          }
          if (d.taskId === undefined) return toolErr(`action='${action}' requires \`taskId\`.`);
          if (action === "claim") {
            const task = this.updateTask({
              swarmId: caller.team.id,
              taskId: d.taskId,
              callerName: caller.member.name,
              isClaim: true,
              assignee: caller.member.name,
              status: "in_progress",
              ...(d.note !== undefined ? { note: d.note } : {}),
            });
            return {
              content: [
                { type: "text", text: `Claimed task ${task.id} ("${task.title}") for @${caller.member.name}.` },
              ],
              isError: false,
            };
          }
          if (action === "update") {
            const task = this.updateTask({
              swarmId: caller.team.id,
              taskId: d.taskId,
              callerName: caller.member.name,
              ...(d.title !== undefined ? { title: d.title } : {}),
              ...(d.description !== undefined ? { description: d.description } : {}),
              ...(d.sliceTarget !== undefined ? { sliceTarget: d.sliceTarget } : {}),
              ...(d.status !== undefined ? { status: d.status } : {}),
              ...(d.assignee !== undefined ? { assignee: d.assignee } : {}),
              ...(d.dependsOn !== undefined ? { dependsOn: d.dependsOn } : {}),
              ...(d.note !== undefined ? { note: d.note } : {}),
            });
            return {
              content: [{ type: "text", text: `Updated task ${task.id}: "${task.title}" [${task.status}].` }],
              isError: false,
            };
          }
          const deleted = this.deleteTask(caller.team.id, d.taskId, caller.member.name);
          return {
            content: [{ type: "text", text: deleted ? `Deleted task ${d.taskId}.` : `Task ${d.taskId} not found.` }],
            isError: false,
          };
        } catch (err) {
          return toolErr(err instanceof Error ? err.message : String(err));
        }
      },
    };

    void scope;
    return [swarmManage, swarmPost, swarmReadBoard, swarmTask];
  }
}
