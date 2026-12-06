// Contract of `@sokami/host-changes`: changed file records, diffs, reversible undo/redo RPCs, and notifications.
// Types and constants only.

import type { SessionId, TurnId } from "@sokami/contracts";

export type ChangedFileStatus = "added" | "modified" | "deleted";
export type UnstoredReason = "oversized" | "budget" | "incomplete";
export type ChangeFileState = "applied" | "reverted";
export type ChangeTrackSource = "git" | "tool" | "both";

/** One net changed file within a single turn. */
export interface ChangedFile {
  /** Canonical absolute path (forward slashes). */
  readonly path: string;
  /** Project-relative path when inside the turn's workspace root; otherwise absolute path. */
  readonly display: string;
  readonly status: ChangedFileStatus;
  /** Line additions; `null` when binary or unstored. */
  readonly additions: number | null;
  /** Line deletions; `null` when binary or unstored. */
  readonly deletions: number | null;
  readonly stored: boolean;
  readonly unstoredReason?: UnstoredReason;
  readonly binary?: boolean;
  readonly state: ChangeFileState;
  readonly source: ChangeTrackSource;
  /** True when a forced undo backed up externally modified bytes that Redo can restore. */
  readonly hasOverrideBackup?: boolean;
}

/** Aggregated changes summary for one turn. */
export interface TurnChanges {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  /** Whether the turn was tracked with the hardened Git worktree snapshot track in addition to file tools. */
  readonly trackedByGit: boolean;
  readonly files: readonly ChangedFile[];
  readonly additions: number;
  readonly deletions: number;
  /** Number of `shell` tool calls executed during this turn. */
  readonly shellCalls: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

/** One structured unified diff hunk. */
export interface DiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** Lines prefixed with `'+'`, `'-'`, or `' '`. */
  readonly lines: readonly string[];
}

/** Detailed diff for a single changed file in a turn. */
export type FileDiff =
  | {
      readonly kind: "text";
      readonly path: string;
      readonly display: string;
      readonly status: ChangedFileStatus;
      readonly before: boolean;
      readonly after: boolean;
      readonly hunks: readonly DiffHunk[];
      /** True when line-level diff timed out and fell back to coarse whole-file replacement. */
      readonly coarse: boolean;
    }
  | {
      readonly kind: "binary";
      readonly path: string;
      readonly display: string;
      readonly status: ChangedFileStatus;
    }
  | {
      readonly kind: "unavailable";
      readonly path: string;
      readonly display: string;
      readonly reason: UnstoredReason;
    };

export type ChangeActionOutcome = "done" | "conflict" | "unavailable" | "skipped";

export interface ChangeActionItemResult {
  readonly path: string;
  readonly display: string;
  readonly outcome: ChangeActionOutcome;
  readonly reason?: string;
  readonly hadOverrideBackup?: boolean;
}

export interface ChangeActionResult {
  readonly results: readonly ChangeActionItemResult[];
  readonly changedCount: number;
  readonly conflictCount: number;
}

export const ChangesErrorCode = {
  notFound: "changes.not_found",
  turnRunning: "changes.turn_running",
  recordFailed: "changes.record_failed",
} as const;
export type ChangesErrorCode = (typeof ChangesErrorCode)[keyof typeof ChangesErrorCode];

export const ChangesLimits = {
  maxFileBytes: 2 * 1024 * 1024,
  maxSessionBytes: 256 * 1024 * 1024,
  diffTimeoutMs: 100,
} as const;

declare module "@sokami/contracts" {
  interface Methods {
    "changes/list": { params: { sessionId: SessionId; turnId: TurnId }; result: TurnChanges };
    "changes/listSession": { params: { sessionId: SessionId }; result: { turns: readonly TurnChanges[] } };
    "changes/diff": { params: { sessionId: SessionId; turnId: TurnId; path: string }; result: FileDiff };
    "changes/undo": {
      params: { sessionId: SessionId; turnId: TurnId; paths?: string[]; force?: boolean };
      result: ChangeActionResult;
    };
    "changes/redo": {
      params: { sessionId: SessionId; turnId: TurnId; paths?: string[]; force?: boolean };
      result: ChangeActionResult;
    };
    /** Atomically preflights and reverts net file edits across multiple turns in reverse chain order. */
    "changes/undoAfterTurn": {
      params: { sessionId: SessionId; turnIds: TurnId[]; force?: boolean; skipContextNote?: boolean };
      result: ChangeActionResult;
    };
  }

  interface Notifications {
    "changes/updated": { sessionId: SessionId; turnId: TurnId };
    "changes/pruned": { sessionId: SessionId; turnIds: readonly TurnId[] };
  }
}
