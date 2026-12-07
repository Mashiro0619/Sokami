// Quiet `<Marker variant="separator">` checkpoint divider after non-last changed turns with Fork & Restore actions.
// Restore preflights and reverts subsequent file edits atomically BEFORE calling `session/rewind` (since `session.rewound` prunes snapshots).

import type { TurnId } from "@sokami/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { Button } from "@sokami/ui-desktop/components/button";
import { Marker, MarkerContent, MarkerIcon } from "@sokami/ui-desktop/components/marker";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Bookmark, GitFork, History } from "lucide-react";
import { useMemo, useState } from "react";
import type { CheckpointMarkerProps } from "../entries.ts";
import { findTurnChanges } from "../store.ts";
import { ConflictDialog, type ConflictDialogState } from "./conflict-dialog.tsx";

const EMPTY_TURNS: readonly never[] = [];

export function CheckpointMarker({
  sessionId,
  turn,
  t,
  useStore,
  useConnection,
  usePanes,
  onFork,
  onRestoreFilesAndRewind,
  onRewindDialogueOnly,
  onOpenReview,
}: CheckpointMarkerProps) {
  const turnChanges = useStore((state) => findTurnChanges(state, sessionId, turn.id));
  const sessionChanges = useStore((state) => state.bySession[sessionId] ?? EMPTY_TURNS);
  const connected = useConnection((connection) => connection.state === "connected");
  const sessionView = usePanes((panes) => {
    if (panes.primary.view?.sessionId === sessionId) return panes.primary.view;
    if (panes.secondary?.view?.sessionId === sessionId) return panes.secondary.view;
    if (panes.aside?.view?.sessionId === sessionId) return panes.aside.view;
    return null;
  });

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [forkBusy, setForkBusy] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [conflict, setConflict] = useState<ConflictDialogState | null>(null);
  const restoreSlow = useLasting(restoreBusy);

  const info = useMemo(() => {
    if (sessionView === null) {
      return { subsequentTurnIds: [] as TurnId[], visibleSubsequentCount: 0, blockedByCompaction: false };
    }
    const idx = sessionView.turns.findIndex((entry) => entry.id === turn.id);
    if (idx === -1 || idx >= sessionView.turns.length - 1) {
      return { subsequentTurnIds: [] as TurnId[], visibleSubsequentCount: 0, blockedByCompaction: false };
    }
    const after = sessionView.turns.slice(idx + 1);
    const subsequentTurnIds = after.map((entry) => entry.id);
    const visibleSubsequentCount = after.filter((entry) => !entry.superseded).length;
    const afterSet = new Set<TurnId>(subsequentTurnIds);
    const blockedByCompaction = (sessionView.compactions ?? []).some(
      (c) =>
        c.status === "completed" &&
        (c.afterTurnId === turn.id || (c.afterTurnId !== null && afterSet.has(c.afterTurnId))),
    );
    return { subsequentTurnIds, visibleSubsequentCount, blockedByCompaction };
  }, [sessionView, turn.id]);

  const appliedSubsequentFileCount = useMemo(() => {
    if (info.subsequentTurnIds.length === 0) return 0;
    const afterSet = new Set<TurnId>(info.subsequentTurnIds);
    const paths = new Set<string>();
    for (const tc of sessionChanges) {
      if (!afterSet.has(tc.turnId)) continue;
      for (const file of tc.files) {
        if (file.state === "applied" && file.stored) paths.add(file.path);
      }
    }
    return paths.size;
  }, [info.subsequentTurnIds, sessionChanges]);

  if (
    turn.last ||
    turn.superseded ||
    turn.status === "running" ||
    turnChanges === undefined ||
    turnChanges.files.length === 0 ||
    info.subsequentTurnIds.length === 0
  ) {
    return null;
  }

  const sessionRunning = sessionView?.turns.at(-1)?.status === "running";
  const busy = forkBusy || restoreBusy;
  const forkDisabled = !connected || busy;
  const restoreDisabled = !connected || sessionRunning || busy || info.blockedByCompaction;
  const removedLabelCount = Math.max(1, info.visibleSubsequentCount);

  const handleFork = async (): Promise<void> => {
    if (forkDisabled) return;
    setForkBusy(true);
    try {
      await onFork(sessionId, turn.id);
    } finally {
      setForkBusy(false);
    }
  };

  const handleRestoreBoth = async (force = false): Promise<void> => {
    if (restoreDisabled) return;
    setRestoreBusy(true);
    try {
      const outcome = await onRestoreFilesAndRewind(sessionId, turn.id, info.subsequentTurnIds, force);
      if (outcome.kind === "conflict") {
        setConfirmOpen(false);
        setConflict({ mode: "undo", items: outcome.items });
      } else if (outcome.kind === "done") {
        setConfirmOpen(false);
        setConflict(null);
      }
    } finally {
      setRestoreBusy(false);
    }
  };

  const handleDialogueOnly = async (): Promise<void> => {
    if (restoreDisabled) return;
    setRestoreBusy(true);
    try {
      const ok = await onRewindDialogueOnly(sessionId, turn.id);
      if (ok) {
        setConfirmOpen(false);
        setConflict(null);
      }
    } finally {
      setRestoreBusy(false);
    }
  };

  const findTurnIdForConflictPath = (filePath: string): TurnId => {
    const afterSet = new Set<TurnId>(info.subsequentTurnIds);
    for (let i = sessionChanges.length - 1; i >= 0; i -= 1) {
      const tc = sessionChanges[i];
      if (tc === undefined || !afterSet.has(tc.turnId)) continue;
      if (tc.files.some((f) => f.path === filePath)) return tc.turnId;
    }
    return turn.id;
  };

  return (
    <>
      <div
        data-slot="checkpoint-marker"
        data-turn-id={turn.id}
        className="group/checkpoint relative mt-1.5 flex items-center select-none"
      >
        <Marker variant="separator" className="w-full">
          <MarkerIcon>
            <Bookmark className="size-3.5" />
          </MarkerIcon>
          <MarkerContent className="tabular-nums">
            {t("changes.checkpoint.label", { count: turnChanges.files.length })}
          </MarkerContent>
        </Marker>
        <span className="pointer-events-none absolute right-0 inline-flex items-center gap-0.5 rounded-md bg-background pl-1.5 opacity-0 transition-opacity duration-150 group-focus-within/checkpoint:pointer-events-auto group-focus-within/checkpoint:opacity-100 group-hover/checkpoint:pointer-events-auto group-hover/checkpoint:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:static pointer-coarse:opacity-100">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={forkDisabled}
                  className="h-5 gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                  onClick={() => void handleFork()}
                />
              }
            >
              <GitFork className="size-3" aria-hidden="true" />
              <span>{t("changes.checkpoint.fork")}</span>
            </TooltipTrigger>
            <TooltipContent className="text-xs">{t("changes.checkpoint.forkHint")}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={restoreDisabled}
                  className="h-5 gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                  onClick={() => setConfirmOpen(true)}
                />
              }
            >
              <History className="size-3" aria-hidden="true" />
              <span>{t("changes.checkpoint.restore")}</span>
            </TooltipTrigger>
            <TooltipContent className="text-xs">
              {info.blockedByCompaction
                ? t("changes.checkpoint.restoreBlockedCompaction")
                : t("changes.checkpoint.restoreHint")}
            </TooltipContent>
          </Tooltip>
        </span>
      </div>

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next && !restoreBusy) setConfirmOpen(false);
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-muted text-foreground">
              <History />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("changes.checkpoint.dialogTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {appliedSubsequentFileCount > 0
                ? t("changes.checkpoint.dialogDescWithFiles", {
                    turns: removedLabelCount,
                    files: appliedSubsequentFileCount,
                  })
                : t("changes.checkpoint.dialogDescTurnsOnly", { turns: removedLabelCount })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="sm:flex-wrap">
            <AlertDialogCancel disabled={restoreBusy}>{t("changes.checkpoint.cancel")}</AlertDialogCancel>
            {appliedSubsequentFileCount > 0 ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={restoreBusy}
                  onClick={() => void handleDialogueOnly()}
                >
                  {t("changes.checkpoint.restoreDialogueOnly")}
                </Button>
                <AlertDialogAction
                  variant="destructive"
                  disabled={restoreBusy}
                  onClick={() => void handleRestoreBoth(false)}
                >
                  {restoreSlow ? <Spinner className="size-3.5" /> : null}
                  <span>{restoreBusy ? t("changes.checkpoint.restoring") : t("changes.checkpoint.restoreBoth")}</span>
                </AlertDialogAction>
              </>
            ) : (
              <AlertDialogAction variant="destructive" disabled={restoreBusy} onClick={() => void handleDialogueOnly()}>
                {restoreSlow ? <Spinner className="size-3.5" /> : null}
                <span>
                  {restoreBusy ? t("changes.checkpoint.restoring") : t("changes.checkpoint.restoreDialogueOnly")}
                </span>
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ConflictDialog
        state={conflict}
        busy={restoreBusy}
        t={t}
        onClose={() => setConflict(null)}
        onViewDiff={(filePath) => onOpenReview(sessionId, findTurnIdForConflictPath(filePath), filePath)}
        fallbackLabel={t("changes.checkpoint.conflictDialogueOnly")}
        onFallbackConfirm={() => void handleDialogueOnly()}
        onForceConfirm={() => void handleRestoreBoth(true)}
      />
    </>
  );
}
