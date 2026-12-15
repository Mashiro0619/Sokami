// The Host owns the active history suffix, confirmation token and retained file backups.

import type { TurnId } from "@sokami/contracts";
import type { RestorePlan, RestoreStatus } from "@sokami/host-changes/protocol";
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
import { Checkbox } from "@sokami/ui-desktop/components/checkbox";
import { Marker, MarkerContent, MarkerIcon } from "@sokami/ui-desktop/components/marker";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Bookmark, GitFork, History } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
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
  onPrepareRestore,
  onRecoverPreviousFiles,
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

  const operations = useStore((state) => state.recoveries[sessionId] ?? EMPTY_TURNS);
  const recoveries = useMemo(() => operations.filter((op) => op.anchorId === turn.id), [operations, turn.id]);
  const [recovery, setRecovery] = useState<RestoreStatus | null>(null);
  const [plan, setPlan] = useState<RestorePlan | null | undefined>(undefined);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [includeUnknown, setIncludeUnknown] = useState(false);
  const includeUnknownId = useId();
  useEffect(() => {
    if (!confirmOpen) return;
    let active = true;
    setPlan(undefined);
    void onPrepareRestore(sessionId, turn.id, includeUnknown).then((result) => {
      if (active) setPlan(result);
    });
    return () => {
      active = false;
    };
  }, [confirmOpen, sessionId, turn.id, includeUnknown, onPrepareRestore]);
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

  const included = plan?.files.filter((file) => file.state !== "excluded") ?? [];
  const hasUnknownOrigin = plan?.files.some((file) => file.origin === "unknown") ?? false;
  const unavailable = Boolean(plan?.trackingFailures.length) || included.some((file) => file.state === "unavailable");
  const showMarker =
    !turn.last &&
    !turn.superseded &&
    turn.status !== "running" &&
    turnChanges !== undefined &&
    turnChanges.files.length > 0 &&
    info.subsequentTurnIds.length > 0;
  if (!showMarker && recoveries.length === 0) return null;

  const sessionRunning = sessionView?.turns.at(-1)?.status === "running";
  const busy = forkBusy || restoreBusy;
  const forkDisabled = !connected || busy;
  const restoreDisabled = !connected || sessionRunning || busy || info.blockedByCompaction;
  const removedTurns = t("changes.checkpoint.turnCount", {
    count: plan?.turnIds.length ?? Math.max(1, info.visibleSubsequentCount),
  });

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
    if (restoreDisabled || !plan || unavailable) return;
    const conflicts = plan.files.filter((file) => file.state === "conflict");
    if (!force && conflicts.length) {
      setConfirmOpen(false);
      setConflict({
        mode: "undo",
        checkpoint: true,
        items: conflicts.map((file) => ({
          path: file.path,
          display: file.display,
          outcome: "conflict",
          ...(file.reason ? { reason: file.reason } : {}),
        })),
      });
      return;
    }
    setRestoreBusy(true);
    try {
      await onRestoreFilesAndRewind(sessionId, turn.id, plan.revision, force, includeUnknown);
      setConfirmOpen(false);
      setIncludeUnknown(false);
      setConflict(null);
    } finally {
      setRestoreBusy(false);
    }
  };

  const handleRecover = async () => {
    if (!recovery || busy || sessionRunning || !connected) return;
    setRestoreBusy(true);
    try {
      if (await onRecoverPreviousFiles(sessionId, recovery.id)) setRecovery(null);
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
      {recoveries.map((operation) => (
        <div
          key={operation.id}
          className="my-2 flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground"
        >
          {operation.state === "interrupted" ? (
            <span className="text-destructive">{t("changes.checkpoint.interrupted")}</span>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={
              !connected || sessionRunning || busy || operation.state === "applying" || operation.state === "recovering"
            }
            onClick={() => setRecovery(operation)}
          >
            <History className="size-3.5" />
            {t("changes.checkpoint.recover", { count: operation.files.length })}
          </Button>
          <time dateTime={new Date(operation.createdAt).toISOString()}>
            {new Date(operation.createdAt).toLocaleString()}
          </time>
        </div>
      ))}
      <AlertDialog
        open={recovery !== null}
        onOpenChange={(open) => {
          if (!open && !restoreBusy) setRecovery(null);
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("changes.checkpoint.recoverTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("changes.checkpoint.recoverDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="max-h-40 space-y-1 overflow-auto font-mono text-xs">
            {recovery?.files.map((file) => (
              <li className="break-all" key={file}>
                {file}
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoreBusy}>{t("changes.checkpoint.cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={busy || !connected || sessionRunning} onClick={() => void handleRecover()}>
              {restoreSlow ? <Spinner className="size-3.5" /> : null}
              {t("changes.checkpoint.recoverConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {showMarker && turnChanges ? (
        <div
          data-slot="checkpoint-marker"
          data-turn-id={turn.id}
          className="group/checkpoint @container/checkpoint mt-1.5 flex min-h-6 items-center gap-1 select-none"
        >
          <Marker variant="separator" className="min-w-0 flex-1">
            <MarkerIcon>
              <Bookmark className="size-3.5" />
            </MarkerIcon>
            <MarkerContent className="truncate tabular-nums group-data-[variant=separator]/marker:flex-initial">
              {t("changes.checkpoint.label", { count: turnChanges.files.length })}
            </MarkerContent>
          </Marker>
          <span className="inline-flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={forkDisabled}
                    aria-label={t("changes.checkpoint.fork")}
                    className="pointer-events-none min-w-6 gap-1 px-1.5 text-xs font-normal text-muted-foreground opacity-0 transition-opacity duration-100 group-focus-within/checkpoint:pointer-events-auto group-focus-within/checkpoint:opacity-100 group-hover/checkpoint:pointer-events-auto group-hover/checkpoint:opacity-100 hover:text-foreground pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
                    onClick={() => void handleFork()}
                  />
                }
              >
                <GitFork className="size-3" aria-hidden="true" />
                <span className="hidden @[22rem]/checkpoint:inline">{t("changes.checkpoint.fork")}</span>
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
                    aria-label={t("changes.checkpoint.restore")}
                    focusableWhenDisabled={info.blockedByCompaction}
                    className="min-w-6 gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      setPlan(undefined);
                      setConfirmOpen(true);
                    }}
                  />
                }
              >
                <History className="size-3" aria-hidden="true" />
                <span className="hidden @[18rem]/checkpoint:inline">{t("changes.checkpoint.restore")}</span>
              </TooltipTrigger>
              <TooltipContent className="text-xs">
                {info.blockedByCompaction
                  ? t("changes.checkpoint.restoreBlockedCompaction")
                  : t("changes.checkpoint.restoreHint")}
              </TooltipContent>
            </Tooltip>
          </span>
        </div>
      ) : null}

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next && !restoreBusy) {
            setConfirmOpen(false);
            setIncludeUnknown(false);
          }
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-muted text-foreground">
              <History />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("changes.checkpoint.dialogTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {included.length > 0
                ? t("changes.checkpoint.dialogDescWithFiles", {
                    turns: removedTurns,
                    files: t("changes.review.filesCount", { count: included.length }),
                  })
                : t("changes.checkpoint.dialogDescTurnsOnly", { turns: removedTurns })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {plan === undefined ? (
            <p className="text-sm text-muted-foreground">{t("changes.checkpoint.checking")}</p>
          ) : null}
          {plan === null || unavailable ? (
            <p className="text-sm text-destructive">
              {t(plan?.trackingFailures.length ? "changes.card.trackingFailed" : "changes.checkpoint.unavailable")}
            </p>
          ) : null}
          {plan?.files.length ? (
            <ul className="max-h-40 space-y-1 overflow-auto text-xs">
              {plan.files.map((file) => (
                <li key={file.path} className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 break-all font-mono">{file.display}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {file.state === "excluded"
                      ? t("changes.checkpoint.excluded")
                      : file.state === "unavailable"
                        ? t("changes.checkpoint.missing")
                        : file.state === "conflict"
                          ? t("changes.checkpoint.conflict")
                          : t("changes.checkpoint.ready")}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {hasUnknownOrigin ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground select-none">
              <Checkbox
                id={includeUnknownId}
                checked={includeUnknown}
                disabled={restoreBusy}
                onCheckedChange={(checked) => setIncludeUnknown(checked === true)}
              />
              <label htmlFor={includeUnknownId} className="cursor-pointer">
                {t("changes.checkpoint.includeUnknown")}
              </label>
            </div>
          ) : null}
          <AlertDialogFooter className="sm:flex-wrap">
            <AlertDialogCancel disabled={restoreBusy}>{t("changes.checkpoint.cancel")}</AlertDialogCancel>
            {included.length && !unavailable ? (
              <Button
                type="button"
                variant="outline"
                disabled={restoreDisabled}
                onClick={() => void handleRestoreBoth()}
              >
                {t("changes.checkpoint.restoreBoth")}
              </Button>
            ) : null}
            <AlertDialogAction disabled={restoreDisabled} onClick={() => void handleDialogueOnly()}>
              {restoreSlow ? <Spinner className="size-3.5" /> : null}
              {restoreBusy ? t("changes.checkpoint.restoring") : t("changes.checkpoint.restoreDialogueOnly")}
            </AlertDialogAction>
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
