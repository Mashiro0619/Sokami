// Per-turn changes summary card rendered in `conversation.turn.footer` with file jump and reversible undo/redo.

import type { ChangedFile } from "@sokami/host-changes/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  ChevronDown,
  ChevronUp,
  FileDiff,
  FileMinus,
  FilePen,
  FilePlus,
  FolderTree,
  GitCompareArrows,
  List,
  Redo2,
  Undo2,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { TurnChangesCardProps } from "../entries.ts";
import { buildFileTree, hasNestedFolders } from "../file-tree.ts";
import { splitFilePath } from "../review-helpers.ts";
import { canBulkUndo, findTurnChanges } from "../store.ts";
import { ChangesFileTree } from "./changes-file-tree.tsx";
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
  usePanes,
  onOpenReview,
  onUndo,
  onRedo,
}: TurnChangesCardProps) {
  const turnChanges = useStore((state) => findTurnChanges(state, sessionId, turn.id));
  const connected = useConnection((connection) => connection.state === "connected");
  const sessionRunning = usePanes((panes) => {
    const view =
      panes.primary.view?.sessionId === sessionId
        ? panes.primary.view
        : panes.secondary?.view?.sessionId === sessionId
          ? panes.secondary.view
          : panes.aside?.view?.sessionId === sessionId
            ? panes.aside.view
            : null;
    return view?.turns.at(-1)?.status === "running";
  });

  const [expanded, setExpanded] = useState(false);
  const [viewMode, setViewMode] = useState<"flat" | "tree">("flat");
  const [busyMode, setBusyMode] = useState<"undo" | "redo" | null>(null);
  const busySlow = useLasting(busyMode !== null);
  const [conflict, setConflict] = useState<ConflictDialogState | null>(null);

  const allFiles = turnChanges?.files ?? [];
  const visibleFiles = useMemo(() => (expanded ? allFiles : allFiles.slice(0, PREVIEW_LIMIT)), [allFiles, expanded]);
  const canTree = useMemo(() => hasNestedFolders(allFiles, (file) => file.display), [allFiles]);
  const treeNodes = useMemo(
    () => (canTree && viewMode === "tree" ? buildFileTree(visibleFiles, (file) => file.display) : []),
    [visibleFiles, canTree, viewMode],
  );

  if (turnChanges === undefined) return null;
  const warning = turnChanges.trackingFailure ? (
    <p role="status" className="break-words px-3 py-2 text-sm text-destructive">
      {t("changes.card.trackingFailed")}
    </p>
  ) : null;
  if (turnChanges.files.length === 0) return warning;

  const totalFiles = turnChanges.files.length;
  const revertedCount = turnChanges.files.filter((file) => file.state === "reverted").length;
  const allReverted = revertedCount === totalFiles;
  const partiallyReverted = revertedCount > 0 && revertedCount < totalFiles;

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
      className="mt-3 overflow-hidden rounded-2xl border border-border/80 bg-card/70 text-foreground"
    >
      {warning}
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <FileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="whitespace-nowrap text-xs font-normal">
            {t("changes.card.title", { count: totalFiles })}
          </span>
          <span className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums">
            {turnChanges.additions > 0 ? <span className="text-success">+{turnChanges.additions}</span> : null}
            {turnChanges.deletions > 0 ? <span className="text-destructive">−{turnChanges.deletions}</span> : null}
          </span>
          {allReverted ? (
            <Badge variant="secondary">{t("changes.card.revertedAll")}</Badge>
          ) : partiallyReverted ? (
            <Badge variant="outline">{t("changes.card.revertedPartial")}</Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canTree ? (
            <IconActionButton
              tooltip={viewMode === "tree" ? t("changes.card.viewFlat") : t("changes.card.viewTree")}
              size="icon-xs"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => setViewMode((prev) => (prev === "tree" ? "flat" : "tree"))}
            >
              {viewMode === "tree" ? <List className="size-3.5" /> : <FolderTree className="size-3.5" />}
            </IconActionButton>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={() => onOpenReview(sessionId, turn.id)}
          >
            <GitCompareArrows className="size-3.5" />
            <span>{t("changes.card.viewDiff")}</span>
          </Button>

          {canBulkUndo(turnChanges) ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              disabled={actionDisabled}
              onClick={() => void runAction("undo")}
            >
              {busyMode === "undo" && busySlow ? <Spinner className="size-3" /> : <Undo2 className="size-3.5" />}
              <span>{busyMode === "undo" ? t("changes.card.undoing") : t("changes.card.undo")}</span>
            </Button>
          ) : null}

          {turnChanges.canRedo ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              disabled={actionDisabled}
              onClick={() => void runAction("redo")}
            >
              {busyMode === "redo" && busySlow ? <Spinner className="size-3" /> : <Redo2 className="size-3.5" />}
              <span>{busyMode === "redo" ? t("changes.card.redoing") : t("changes.card.redo")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {canTree && viewMode === "tree" ? (
        <div className="border-t border-border/60 p-1.5">
          <ChangesFileTree
            nodes={treeNodes}
            getKey={(file) => file.path}
            onSelect={(file) => onOpenReview(sessionId, turn.id, file.path)}
            renderFileContent={(file, basename) => (
              <>
                <FileStatusIcon status={file.status} />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate font-mono text-xs font-medium",
                          file.state === "reverted" ? "text-muted-foreground line-through" : "text-foreground",
                        )}
                      />
                    }
                  >
                    {basename}
                  </TooltipTrigger>
                  <TooltipContent className="break-all font-mono">{file.display}</TooltipContent>
                </Tooltip>
                {file.origin === "unknown" ? (
                  <Badge variant="outline">{t("changes.card.unknown")}</Badge>
                ) : file.origin === "command" ? (
                  <Badge variant="outline">{t("changes.card.command")}</Badge>
                ) : null}
                {file.state === "reverted" ? (
                  <Badge variant="secondary">{t("changes.card.revertedBadge")}</Badge>
                ) : null}
                {file.hasOverrideBackup === true ? (
                  <Badge variant="warning">{t("changes.card.backupBadge")}</Badge>
                ) : null}
                <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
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
              </>
            )}
          />
        </div>
      ) : visibleFiles.length > 0 ? (
        <div className="divide-y divide-border/40 border-t border-border/60">
          {visibleFiles.map((file) => (
            <Button
              key={file.path}
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto w-full justify-start gap-2 rounded-none px-3 py-1.5 text-left text-xs font-normal hover:bg-accent/50"
              onClick={() => onOpenReview(sessionId, turn.id, file.path)}
            >
              <FileStatusIcon status={file.status} />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      className={cn(
                        "flex min-w-0 flex-1 items-baseline overflow-hidden font-mono text-xs",
                        file.state === "reverted" && "text-muted-foreground line-through",
                      )}
                    />
                  }
                >
                  {(() => {
                    const { dir, base } = splitFilePath(file.display);
                    const reverted = file.state === "reverted";
                    return (
                      <>
                        {dir !== "" ? <span className="min-w-0 truncate text-muted-foreground">{dir}</span> : null}
                        <span
                          className={cn("max-w-full shrink-0 truncate font-medium", !reverted && "text-foreground")}
                        >
                          {base}
                        </span>
                      </>
                    );
                  })()}
                </TooltipTrigger>
                <TooltipContent className="break-all font-mono">{file.display}</TooltipContent>
              </Tooltip>
              {file.origin === "unknown" ? (
                <Badge variant="outline">{t("changes.card.unknown")}</Badge>
              ) : file.origin === "command" ? (
                <Badge variant="outline">{t("changes.card.command")}</Badge>
              ) : null}
              {file.state === "reverted" ? <Badge variant="secondary">{t("changes.card.revertedBadge")}</Badge> : null}
              {file.hasOverrideBackup === true ? (
                <Badge variant="warning">{t("changes.card.backupBadge")}</Badge>
              ) : null}
              <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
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
            </Button>
          ))}
        </div>
      ) : null}

      {hiddenCount > 0 ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-auto w-full justify-center gap-1 rounded-none border-t border-border/50 py-1.5 text-xs font-normal text-muted-foreground hover:bg-accent/40 hover:text-foreground"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          <span>{expanded ? t("changes.card.showLess") : t("changes.card.showMore", { count: hiddenCount })}</span>
        </Button>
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
