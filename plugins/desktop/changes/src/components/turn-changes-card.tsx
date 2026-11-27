// Per-turn changes summary card rendered in `conversation.turn.footer` with file jump and reversible undo/redo.

import type { ChangedFile } from "@sokami/host-changes/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileDiff,
  FileMinus,
  FilePen,
  FilePlus,
  GitCompareArrows,
  Redo2,
  Undo2,
} from "lucide-react";
import { useState } from "react";
import type { TurnChangesCardProps } from "../entries.ts";
import { findTurnChanges } from "../store.ts";
import { ConflictDialog, type ConflictDialogState } from "./conflict-dialog.tsx";

const PREVIEW_LIMIT = 5;

function FileStatusIcon({ status }: { status: ChangedFile["status"] }) {
  if (status === "added") return <FilePlus className="size-3.5 shrink-0 text-success" aria-hidden="true" />;
  if (status === "deleted") return <FileMinus className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  return <FilePen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export function TurnChangesCard({
  sessionId,
  turn,
  t,
  useStore,
  useConnection,
  useCurrent,
  onOpenReview,
  onUndo,
  onRedo,
}: TurnChangesCardProps) {
  const turnChanges = useStore((state) => findTurnChanges(state, sessionId, turn.id));
  const connected = useConnection((connection) => connection.state === "connected");
  const sessionRunning = useCurrent((current) => {
    if (current.view?.sessionId !== sessionId) return false;
    return current.view.turns.at(-1)?.status === "running";
  });

  const [expanded, setExpanded] = useState(false);
  const [busyMode, setBusyMode] = useState<"undo" | "redo" | null>(null);
  const [conflict, setConflict] = useState<ConflictDialogState | null>(null);

  if (turnChanges === undefined) return null;
  const showNonGitNotice = !turnChanges.trackedByGit && turnChanges.shellCalls > 0;
  if (turnChanges.files.length === 0 && !showNonGitNotice) return null;

  const totalFiles = turnChanges.files.length;
  const revertedCount = turnChanges.files.filter((file) => file.state === "reverted").length;
  const allReverted = totalFiles > 0 && revertedCount === totalFiles;
  const partiallyReverted = revertedCount > 0 && revertedCount < totalFiles;

  const visibleFiles = expanded ? turnChanges.files : turnChanges.files.slice(0, PREVIEW_LIMIT);
  const hiddenCount = Math.max(0, totalFiles - PREVIEW_LIMIT);
  const actionDisabled = !connected || sessionRunning || busyMode !== null;

  const runAction = async (mode: "undo" | "redo", force = false): Promise<void> => {
    setBusyMode(mode);
    try {
      const result =
        mode === "undo"
          ? await onUndo(sessionId, turn.id, undefined, force)
          : await onRedo(sessionId, turn.id, undefined, force);
      if (result === null) return;
      if (!force && result.conflictCount > 0) {
        setConflict({
          mode,
          items: result.results.filter((item) => item.outcome === "conflict"),
        });
      } else {
        setConflict(null);
      }
    } finally {
      setBusyMode(null);
    }
  };

  return (
    <div
      data-slot="turn-changes-card"
      data-turn-id={turn.id}
      className="mt-3 overflow-hidden rounded-xl border border-border/80 bg-card/70 text-foreground"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-xs font-medium">
            {totalFiles > 0 ? t("changes.card.title", { count: totalFiles }) : t("changes.card.titleNoFiles")}
          </span>
          {totalFiles > 0 ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] tabular-nums">
              {turnChanges.additions > 0 ? <span className="text-success">+{turnChanges.additions}</span> : null}
              {turnChanges.deletions > 0 ? <span className="text-destructive">−{turnChanges.deletions}</span> : null}
            </span>
          ) : null}
          {allReverted ? (
            <Badge variant="secondary" className="h-5 px-1.5 text-[10.5px] font-normal">
              {t("changes.card.revertedAll")}
            </Badge>
          ) : partiallyReverted ? (
            <Badge variant="outline" className="h-5 px-1.5 text-[10.5px] font-normal">
              {t("changes.card.revertedPartial")}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {totalFiles > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onOpenReview(sessionId, turn.id)}
            >
              <GitCompareArrows className="size-3.5" />
              <span>{t("changes.card.viewDiff")}</span>
            </Button>
          ) : null}

          {turnChanges.canUndo ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-xs"
              disabled={actionDisabled}
              onClick={() => void runAction("undo")}
            >
              {busyMode === "undo" ? <Spinner className="size-3" /> : <Undo2 className="size-3.5" />}
              <span>{busyMode === "undo" ? t("changes.card.undoing") : t("changes.card.undo")}</span>
            </Button>
          ) : null}

          {turnChanges.canRedo ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-xs"
              disabled={actionDisabled}
              onClick={() => void runAction("redo")}
            >
              {busyMode === "redo" ? <Spinner className="size-3" /> : <Redo2 className="size-3.5" />}
              <span>{busyMode === "redo" ? t("changes.card.redoing") : t("changes.card.redo")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {showNonGitNotice ? (
        <div className="flex items-center gap-1.5 border-t border-border/60 bg-muted/40 px-3 py-1.5 text-[11.5px] text-muted-foreground">
          <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>{t("changes.card.nonGitShellNotice")}</span>
        </div>
      ) : null}

      {visibleFiles.length > 0 ? (
        <div className="border-t border-border/60 divide-y divide-border/40">
          {visibleFiles.map((file) => (
            <button
              key={file.path}
              type="button"
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-accent/50"
              onClick={() => onOpenReview(sessionId, turn.id, file.path)}
            >
              <FileStatusIcon status={file.status} />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate font-mono text-[12px]",
                  file.state === "reverted" && "text-muted-foreground line-through",
                )}
              >
                {file.display}
              </span>
              {file.state === "reverted" ? (
                <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                  {t("changes.card.revertedBadge")}
                </Badge>
              ) : null}
              {file.hasOverrideBackup === true ? (
                <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-warning">
                  {t("changes.card.backupBadge")}
                </Badge>
              ) : null}
              <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                {file.binary === true ? (
                  <span className="font-sans text-muted-foreground">{t("changes.card.binary")}</span>
                ) : !file.stored ? (
                  <span className="font-sans text-muted-foreground">{t("changes.card.unstored")}</span>
                ) : (
                  <>
                    {file.additions !== null && file.additions > 0 ? (
                      <span className="text-success">+{file.additions}</span>
                    ) : null}
                    {file.deletions !== null && file.deletions > 0 ? (
                      <span className="text-destructive">−{file.deletions}</span>
                    ) : null}
                  </>
                )}
              </span>
            </button>
          ))}

          {hiddenCount > 0 ? (
            <button
              type="button"
              className="flex w-full items-center justify-center gap-1 py-1.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              <span>{expanded ? t("changes.card.showLess") : t("changes.card.showMore", { count: hiddenCount })}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      <ConflictDialog
        state={conflict}
        busy={busyMode !== null}
        t={t}
        onClose={() => setConflict(null)}
        onViewDiff={(filePath) => onOpenReview(sessionId, turn.id, filePath)}
        onForceConfirm={() => {
          if (conflict !== null) void runAction(conflict.mode, true);
        }}
      />
    </div>
  );
}
