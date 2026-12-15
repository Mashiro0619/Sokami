// Slot prop definitions for `@sokami/desktop-changes`.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
// Type only: brings in `conversation.turn.footer` and `settings.workbench.section`.
import type {} from "@sokami/desktop-conversation";
import type {} from "@sokami/desktop-panel";
import type { PanesState } from "@sokami/desktop-sessions";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ChangeActionResult, FileDiff, RestorePlan } from "@sokami/host-changes/protocol";
import type { Source } from "@sokami/store";
import type { DiffSide } from "@sokami/ui-desktop/composed/diff-view";
import type { DiffModeSetting, FileListSideSetting } from "./settings.ts";
import type { ChangesStore } from "./store.ts";

export interface TurnChangesCardInjected {
  sources: {
    connection: Source<ConnectionState>;
    panes: Source<PanesState>;
  };
  onOpenReview(sessionId: SessionId, turnId: TurnId, filePath?: string): void;
  onUndo(sessionId: SessionId, turnId: TurnId, paths?: string[], force?: boolean): Promise<ChangeActionResult | null>;
  onRedo(sessionId: SessionId, turnId: TurnId, paths?: string[], force?: boolean): Promise<ChangeActionResult | null>;
}

export type TurnChangesCardProps = SlotComponentProps<
  "conversation.turn.footer",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means the card declares no child slots.
  {},
  ChangesStore,
  TurnChangesCardInjected
>;

export interface CheckpointMarkerInjected {
  sources: {
    connection: Source<ConnectionState>;
    panes: Source<PanesState>;
  };
  onFork(sessionId: SessionId, turnId: TurnId): Promise<void>;
  onPrepareRestore(sessionId: SessionId, throughTurnId: TurnId, includeUnknown?: boolean): Promise<RestorePlan | null>;
  onRestoreFilesAndRewind(
    sessionId: SessionId,
    throughTurnId: TurnId,
    revision: string,
    force: boolean,
    includeUnknown?: boolean,
  ): Promise<boolean>;
  onRecoverPreviousFiles(sessionId: SessionId, id: string): Promise<boolean>;
  onRewindDialogueOnly(sessionId: SessionId, throughTurnId: TurnId): Promise<boolean>;
  onOpenReview(sessionId: SessionId, turnId: TurnId, filePath?: string): void;
}

export type CheckpointMarkerProps = SlotComponentProps<
  "conversation.turn.footer",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means the marker declares no child slots.
  {},
  ChangesStore,
  CheckpointMarkerInjected
>;

export interface ChangesSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    diffMode: Source<DiffModeSetting | undefined>;
    autoOpen: Source<boolean | undefined>;
  };
  onSetDiffMode(mode: DiffModeSetting): Promise<void>;
  onSetAutoOpen(enabled: boolean): Promise<void>;
}

export type ChangesSettingsProps = SlotComponentProps<
  "settings.workbench.section",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means the section declares no child slots.
  {},
  undefined,
  ChangesSettingsInjected
>;

export interface ReviewTabActions {
  loadDiff(sessionId: SessionId, turnId: TurnId, path: string, signal: AbortSignal): Promise<FileDiff>;
  readFileLines?(sessionId: SessionId, relPath: string): Promise<readonly string[] | null>;
  undo(sessionId: SessionId, turnId: TurnId, paths?: string[], force?: boolean): Promise<ChangeActionResult | null>;
  redo(sessionId: SessionId, turnId: TurnId, paths?: string[], force?: boolean): Promise<ChangeActionResult | null>;
  openInIde(filePath: string, line?: number): void;
  setDiffMode(mode: DiffModeSetting): void;
  setFileListWidth(width: number): void;
  setFileListSide(side: FileListSideSetting): void;
  addComment(
    input: {
      sessionId: SessionId;
      turnId: TurnId;
      path: string;
      display: string;
      side: DiffSide;
      startLine: number;
      endLine: number;
      lines: readonly string[];
      comment: string;
    },
    onSettled: () => void,
  ): void;
  removeComment(sessionId: SessionId, commentId: string): void;
  focusComposer(): void;
}
