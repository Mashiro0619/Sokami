// Desktop plugin `changes`: per-turn summary cards, PR diff review panel, inline comments, and reversible undo/redo.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId, TurnId } from "@sokami/contracts";
// Type only: brings in `ctx.composer`, `ctx.panel`, and `changes/*` RPCs.
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-panel";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type { ChangeActionResult } from "@sokami/host-changes/protocol";
import type {} from "@sokami/host-workspace/protocol";
import { RpcError } from "@sokami/rpc";
import { watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import type {} from "./commands.ts";
import { ChangesReviewTab, type ChangesReviewTabDeps } from "./components/changes-review-tab.tsx";
import { ChangesSettingsSection } from "./components/changes-settings-section.tsx";
import { CheckpointMarker } from "./components/checkpoint-marker.tsx";
import { TurnChangesCard } from "./components/turn-changes-card.tsx";
import type {
  ChangesSettingsInjected,
  CheckpointMarkerInjected,
  ReviewTabActions,
  TurnChangesCardInjected,
} from "./entries.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { ReviewDrafts } from "./review-drafts.ts";
import { FILE_LIST_WIDTH } from "./review-helpers.ts";
import {
  AUTO_OPEN_REVIEW_SETTING,
  autoOpenReviewSchema,
  DIFF_MODE_SETTING,
  type DiffModeSetting,
  diffModeSchema,
  FILE_LIST_SIDE_SETTING,
  FILE_LIST_WIDTH_SETTING,
  type FileListSideSetting,
  fileListSideSchema,
  fileListWidthSchema,
} from "./settings.ts";
import { buildReviewCommentQuote, commentFromQuote, createChangesStore, findLatestUndoableTurn } from "./store.ts";

export const name = "changes";
export const inject = ["host", "sessions", "panel", "composer", "settings", "slots", "commands", "i18n"];

export const Config = z.strictObject({});

const REVIEW_TAB_KIND = "changes.review";
const REVIEW_TAB_KEY = "active";

function isRpcCode(error: unknown, code: string): boolean {
  if (!(error instanceof RpcError)) return false;
  const data = error.data as { code?: unknown } | undefined;
  return data?.code === code;
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const sessions = ctx.sessions;
  const panel = ctx.panel;
  const composer = ctx.composer;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  settings.define(DIFF_MODE_SETTING, { schema: diffModeSchema, default: "unified" });
  settings.define(AUTO_OPEN_REVIEW_SETTING, { schema: autoOpenReviewSchema, default: false });
  settings.define(FILE_LIST_WIDTH_SETTING, { schema: fileListWidthSchema, default: FILE_LIST_WIDTH.initial });
  settings.define(FILE_LIST_SIDE_SETTING, { schema: fileListSideSchema, default: "left" });

  const diffModeSetting = settings.source(DIFF_MODE_SETTING);
  const autoOpenSetting = settings.source(AUTO_OPEN_REVIEW_SETTING);
  const fileListWidthSetting = settings.source(FILE_LIST_WIDTH_SETTING);
  const fileListSideSetting = settings.source(FILE_LIST_SIDE_SETTING);

  const store = createChangesStore();
  const drafts = new ReviewDrafts((error) => {
    logger.warn("Local review draft storage failed", { error });
    toast.error(i18n.t("changes.review.draftFailed"), { id: "changes.review.draftFailed" });
  });
  ctx.effect(() => () => drafts.dispose());
  let disposed = false;
  const sessionSeq = new Map<SessionId, number>();
  const turnSeq = new Map<string, number>();
  const turnKey = (sessionId: SessionId, turnId: TurnId): string => `${sessionId}:${turnId}`;
  const bumpSessionSeq = (sessionId: SessionId): number => {
    const next = (sessionSeq.get(sessionId) ?? 0) + 1;
    sessionSeq.set(sessionId, next);
    return next;
  };
  const bumpTurnSeq = (sessionId: SessionId, turnId: TurnId): number => {
    const key = turnKey(sessionId, turnId);
    const next = (turnSeq.get(key) ?? 0) + 1;
    turnSeq.set(key, next);
    return next;
  };
  ctx.effect(() => () => {
    disposed = true;
    sessionSeq.clear();
    turnSeq.clear();
  });

  const restores = new Map<SessionId, symbol>();
  const loadRecoveries = (sessionId: SessionId) => {
    const request = Symbol();
    restores.set(sessionId, request);
    void host
      .request("changes/getRestoreStatus", { sessionId })
      .then(({ operations }) => {
        if (!disposed && restores.get(sessionId) === request) store.actions.setRecoveries(sessionId, operations);
      })
      .catch((error: unknown) => {
        if (disposed || restores.get(sessionId) !== request) return;
        restores.delete(sessionId);
        logger.warn("failed to load checkpoint backups", { sessionId, error });
        toast.error(i18n.t("changes.checkpoint.statusFailed"));
      });
  };
  host.onNotification("changes/restoreUpdated", ({ sessionId }) => loadRecoveries(sessionId));

  // Pane notifications include streaming text. Only a new connection or an uncached session needs the full list.
  const hydrated = new Set<SessionId>();
  const hydrateSession = (sessionId: SessionId): void => {
    if (disposed || host.connection.getSnapshot().state !== "connected") return;
    if (!restores.has(sessionId)) loadRecoveries(sessionId);
    if (hydrated.has(sessionId)) return;
    hydrated.add(sessionId);
    const seq = bumpSessionSeq(sessionId);
    void host
      .request("changes/listSession", { sessionId })
      .then(({ turns }) => {
        if (!disposed && sessionSeq.get(sessionId) === seq) {
          store.actions.setSessionTurns(sessionId, turns);
        }
      })
      .catch((error: unknown) => {
        if (!disposed && sessionSeq.get(sessionId) === seq) {
          hydrated.delete(sessionId);
          logger.warn("failed to load session changes", { sessionId, error });
        }
      });
  };

  const openReview = (sessionId: SessionId, turnId: TurnId, filePath?: string): void => {
    const params = {
      sessionId,
      turnId,
      ...(filePath !== undefined ? { path: filePath } : {}),
    };
    panel.open({
      kind: REVIEW_TAB_KIND,
      key: REVIEW_TAB_KEY,
      params,
      reveal: true,
    });
    panel.updateTab(REVIEW_TAB_KIND, REVIEW_TAB_KEY, { params });
  };

  const performUndoOrRedo = async (
    mode: "undo" | "redo",
    sessionId: SessionId,
    turnId: TurnId,
    paths?: string[],
    force?: boolean,
  ): Promise<ChangeActionResult | null> => {
    try {
      const result =
        mode === "undo"
          ? await host.request("changes/undo", {
              sessionId,
              turnId,
              ...(paths !== undefined ? { paths } : {}),
              ...(force === true ? { force: true } : {}),
            })
          : await host.request("changes/redo", {
              sessionId,
              turnId,
              ...(paths !== undefined ? { paths } : {}),
              ...(force === true ? { force: true } : {}),
            });

      // Refresh the turn summary immediately so badges & buttons reflect the latest state.
      const sSeq = sessionSeq.get(sessionId) ?? 0;
      const tSeq = bumpTurnSeq(sessionId, turnId);
      void host
        .request("changes/list", { sessionId, turnId })
        .then((turnChanges) => {
          if (
            !disposed &&
            (sessionSeq.get(sessionId) ?? 0) === sSeq &&
            turnSeq.get(turnKey(sessionId, turnId)) === tSeq
          ) {
            store.actions.upsertTurn(turnChanges);
          }
        })
        .catch(() => {});

      if (result.conflictCount === 0 || force === true) {
        const unavailableItems = result.results.filter((item) => item.outcome === "unavailable");
        const backupFailed = unavailableItems.filter((item) => item.reason?.startsWith("backup failed:"));
        if (result.changedCount === 0) {
          if (backupFailed.length > 0) {
            toast.error(i18n.t("changes.toast.backupAborted", { count: backupFailed.length }));
          } else if (unavailableItems.length > 0) {
            toast.error(i18n.t("changes.toast.actionFailed", { reason: unavailableItems[0]?.reason ?? "unavailable" }));
          } else {
            toast(i18n.t("changes.toast.nothingChanged"));
          }
        } else if (mode === "undo") {
          const backedUp = result.results.some((item) => item.hadOverrideBackup === true);
          toast(
            backedUp
              ? i18n.t("changes.toast.undoDoneWithBackup", { count: result.changedCount })
              : i18n.t("changes.toast.undoDone", { count: result.changedCount }),
          );
          if (unavailableItems.length > 0) {
            toast.warning(i18n.t("changes.toast.partialUnavailable", { count: unavailableItems.length }));
          }
        } else {
          toast(i18n.t("changes.toast.redoDone", { count: result.changedCount }));
          if (unavailableItems.length > 0) {
            toast.warning(i18n.t("changes.toast.partialUnavailable", { count: unavailableItems.length }));
          }
        }
      }
      return result;
    } catch (error) {
      if (isRpcCode(error, "changes.turn_running")) {
        toast.error(i18n.t("changes.toast.turnRunning"));
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        toast.error(i18n.t("changes.toast.actionFailed", { reason }));
      }
      return null;
    }
  };

  // Hydrate changes for all visible panes (primary + secondary + right aside) and any explicitly reviewed session.
  const hydrateActive = (): void => {
    const panes = sessions.panesSource.getSnapshot();
    const visibleIds = new Set<SessionId>();
    if (panes.primary.target?.kind === "session") visibleIds.add(panes.primary.target.sessionId);
    if (panes.secondary?.target?.kind === "session") visibleIds.add(panes.secondary.target.sessionId);
    if (panes.aside?.target?.kind === "session") visibleIds.add(panes.aside.target.sessionId);
    const activeTab = panel.activeTabSource.getSnapshot();
    if (activeTab?.kind === REVIEW_TAB_KIND && typeof activeTab.params.sessionId === "string") {
      visibleIds.add(activeTab.params.sessionId as SessionId);
    }
    for (const sid of visibleIds) hydrateSession(sid);
  };
  ctx.effect(() => sessions.panesSource.subscribe(hydrateActive));
  ctx.effect(() => panel.activeTabSource.subscribe(hydrateActive));
  host.onConnected(() => {
    hydrated.clear();
    restores.clear();
    hydrateActive();
  });

  // Refresh turn summary whenever Host notifies `changes/updated`.
  host.onNotification("changes/updated", ({ sessionId, turnId }) => {
    const sSeq = sessionSeq.get(sessionId) ?? 0;
    const tSeq = bumpTurnSeq(sessionId, turnId);
    void host
      .request("changes/list", { sessionId, turnId })
      .then((turnChanges) => {
        if (disposed || (sessionSeq.get(sessionId) ?? 0) !== sSeq || turnSeq.get(turnKey(sessionId, turnId)) !== tSeq) {
          return;
        }
        const existed = store.getSnapshot().bySession[sessionId]?.some((item) => item.turnId === turnId) ?? false;
        store.actions.upsertTurn(turnChanges);

        const current = sessions.currentSource.getSnapshot().current;
        if (
          !existed &&
          autoOpenSetting.getSnapshot() === true &&
          current?.kind === "session" &&
          current.sessionId === sessionId &&
          turnChanges.files.length > 0
        ) {
          openReview(sessionId, turnId);
        }
      })
      .catch((error: unknown) => {
        if (!disposed && turnSeq.get(turnKey(sessionId, turnId)) === tSeq) {
          logger.warn("failed to refresh turn changes", { sessionId, turnId, error });
        }
      });
  });

  host.onNotification("changes/pruned", ({ sessionId, turnIds }) => {
    bumpSessionSeq(sessionId);
    for (const tid of turnIds) bumpTurnSeq(sessionId, tid);
    const prunedSet = new Set(turnIds);
    drafts.remove(sessionId, prunedSet);
    for (const comment of store.getSnapshot().comments) {
      if (comment.sessionId === sessionId && prunedSet.has(comment.turnId)) {
        composer.removeQuote(comment.id, {
          kind: "session",
          sessionId: comment.composerSessionId ?? sessionId,
        });
      }
    }
    store.actions.removeTurns(sessionId, turnIds);
    if (hydrated.has(sessionId) && !store.getSnapshot().bySession[sessionId]) {
      hydrated.delete(sessionId);
      hydrateSession(sessionId);
    }
  });

  // Drop cached changes for removed sessions and remove any review quote chips staged in parent/other composers.
  ctx.effect(() =>
    watchRemoved(
      sessions.listSource,
      () => sessions.list().map((session) => session.id),
      (id) => {
        bumpSessionSeq(id);
        restores.delete(id);
        hydrated.delete(id);
        for (const comment of store.getSnapshot().comments) {
          if (comment.sessionId === id) {
            composer.removeQuote(comment.id, {
              kind: "session",
              sessionId: comment.composerSessionId ?? id,
            });
          }
        }
        drafts.remove(id);
        store.actions.dropSession(id);
      },
    ),
  );

  // Route inline review comments for child subagents to the displayed/root parent composer unless the subagent itself is active.
  const resolveComposerSessionForReview = (reviewSessionId: SessionId): SessionId => {
    const panes = sessions.panesSource.getSnapshot();
    const visibleTargets = [panes.primary.target, panes.secondary?.target, panes.aside?.target];
    const currentTarget = sessions.currentSource.getSnapshot().current;
    if (currentTarget?.kind === "session" && currentTarget.sessionId === reviewSessionId) {
      return reviewSessionId;
    }
    const summary = sessions.get(reviewSessionId);
    if (summary?.kind === "subagent") {
      // Walk up parent chain to find an open ancestor session or the root session.
      const visited = new Set<SessionId>([reviewSessionId]);
      let cursor = summary.parentSessionId ?? null;
      let root: SessionId = reviewSessionId;
      while (cursor !== null && !visited.has(cursor)) {
        visited.add(cursor);
        root = cursor;
        if (visibleTargets.some((t) => t?.kind === "session" && t.sessionId === cursor)) {
          return cursor;
        }
        cursor = sessions.get(cursor)?.parentSessionId ?? null;
      }
      return root;
    }
    return reviewSessionId;
  };

  // Keep inline diff comments synchronized with staged quote chips across ALL target sessions (including split panes & parent composers).
  ctx.effect(() => {
    const subs = new Map<SessionId, () => void>();
    const syncSubscriptions = (): void => {
      const needed = new Set<SessionId>();
      const panes = sessions.panesSource.getSnapshot();
      for (const target of [panes.primary.target, panes.secondary?.target, panes.aside?.target])
        if (target?.kind === "session") needed.add(target.sessionId);
      for (const comment of store.getSnapshot().comments) {
        needed.add(comment.composerSessionId ?? comment.sessionId);
      }
      for (const [sid, unsub] of subs) {
        if (!needed.has(sid)) {
          unsub();
          subs.delete(sid);
        }
      }
      for (const sid of needed) {
        if (subs.has(sid)) continue;
        const src = composer.quotesSource({ kind: "session", sessionId: sid });
        const reconcile = (): void => {
          const quotes = src.getSnapshot();
          store.actions.syncSessionCommentIds(sid, new Set(quotes.map((q) => q.id)));
          for (const quote of quotes) {
            const restored = commentFromQuote(quote, sid);
            if (restored) store.actions.addComment(restored);
          }
        };
        const unsub = src.subscribe(reconcile);
        subs.set(sid, unsub);
        reconcile();
      }
    };
    const offStore = store.subscribe(syncSubscriptions);
    const offPanes = sessions.panesSource.subscribe(syncSubscriptions);
    syncSubscriptions();
    return () => {
      offStore();
      offPanes();
      for (const unsub of subs.values()) unsub();
      subs.clear();
    };
  });

  // Command: undo the latest undoable turn in the active session.
  ctx.commands.register({
    id: "changes.undoLastTurn",
    title: "changes.command.undoLastTurn",
    enabled: () => {
      if (host.connection.getSnapshot().state !== "connected") return false;
      const current = sessions.currentSource.getSnapshot();
      if (current.current?.kind !== "session") return false;
      if (current.view?.turns.at(-1)?.status === "running") return false;
      return findLatestUndoableTurn(store.getSnapshot(), current.current.sessionId) !== undefined;
    },
    watch: [host.connection, sessions.currentSource, store],
    run: async () => {
      const current = sessions.currentSource.getSnapshot().current;
      if (current?.kind !== "session") return;
      const targetTurn = findLatestUndoableTurn(store.getSnapshot(), current.sessionId);
      if (targetTurn === undefined) return;
      const result = await performUndoOrRedo("undo", current.sessionId, targetTurn.turnId);
      if (result !== null && result.conflictCount > 0) {
        const firstConflict = result.results.find((item) => item.outcome === "conflict");
        openReview(current.sessionId, targetTurn.turnId, firstConflict?.path);
      }
    },
  });

  // Register turn summary card in `conversation.turn.footer`.
  ctx.slots.register(
    {
      name: "conversation.turn.footer",
      id: "changes-summary",
      order: 10,
      store,
      inject: (): TurnChangesCardInjected => ({
        sources: {
          connection: host.connection,
          panes: sessions.panesSource,
        },
        onOpenReview: openReview,
        onUndo: (sessionId, turnId, paths, force) => performUndoOrRedo("undo", sessionId, turnId, paths, force),
        onRedo: (sessionId, turnId, paths, force) => performUndoOrRedo("redo", sessionId, turnId, paths, force),
      }),
    },
    TurnChangesCard,
  );

  const forkFromCheckpoint = async (sessionId: SessionId, turnId: TurnId): Promise<void> => {
    try {
      const forkedId = await sessions.fork(sessionId, turnId, "after");
      if (forkedId !== null) void ctx.commands.run("sessions.open", { sessionId: forkedId });
    } catch (error: unknown) {
      logger.warn("failed to fork from checkpoint", { sessionId, turnId, error });
      toast.error(i18n.t("changes.checkpoint.toastForkFailed"));
    }
  };

  const rewindDialogueOnly = async (sessionId: SessionId, throughTurnId: TurnId): Promise<boolean> => {
    try {
      const res = await host.request("session/rewind", { sessionId, throughTurnId });
      toast(
        i18n.t("changes.checkpoint.toastRestoredDialogue", {
          turns: i18n.t("changes.checkpoint.turnCount", { count: res.removedTurnIds.length }),
        }),
      );
      return true;
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      toast.error(i18n.t("changes.checkpoint.toastRestoreFailed", { reason }));
      return false;
    }
  };

  const reportRestoreError = (error: unknown) => {
    if (isRpcCode(error, "changes.restore_changed")) toast.error(i18n.t("changes.checkpoint.changed"));
    else if (isRpcCode(error, "changes.restore_unavailable")) toast.error(i18n.t("changes.checkpoint.unavailable"));
    else if (isRpcCode(error, "changes.backup_failed")) toast.error(i18n.t("changes.checkpoint.backupFailed"));
    else if (isRpcCode(error, "changes.restore_failed")) toast.error(i18n.t("changes.checkpoint.compensated"));
    else if (isRpcCode(error, "changes.restore_interrupted")) toast.error(i18n.t("changes.checkpoint.interrupted"));
    else if (isRpcCode(error, "turn.already_running")) toast.error(i18n.t("changes.toast.turnRunning"));
    else
      toast.error(
        i18n.t("changes.checkpoint.toastRestoreFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
  };

  const prepareRestore: CheckpointMarkerInjected["onPrepareRestore"] = async (
    sessionId,
    throughTurnId,
    includeUnknown,
  ) => {
    try {
      return await host.request("changes/prepareRestore", {
        sessionId,
        throughTurnId,
        ...(includeUnknown ? { includeUnknown: true } : {}),
      });
    } catch (error) {
      reportRestoreError(error);
      return null;
    }
  };

  const restoreFilesAndRewind: CheckpointMarkerInjected["onRestoreFilesAndRewind"] = async (
    sessionId,
    throughTurnId,
    revision,
    force,
    includeUnknown,
  ) => {
    try {
      const result = await host.request("changes/restoreCheckpoint", {
        sessionId,
        throughTurnId,
        revision,
        force,
        ...(includeUnknown ? { includeUnknown: true } : {}),
      });
      toast(
        i18n.t("changes.checkpoint.toastRestoredBoth", {
          turns: i18n.t("changes.checkpoint.turnCount", { count: result.removedTurnIds.length }),
          files: i18n.t("changes.review.filesCount", { count: result.paths.length }),
        }),
      );
      return true;
    } catch (error) {
      reportRestoreError(error);
      return false;
    }
  };

  const recoverPreviousFiles: CheckpointMarkerInjected["onRecoverPreviousFiles"] = async (sessionId, id) => {
    try {
      const result = await host.request("changes/recoverPreviousFiles", { sessionId, id });
      toast(i18n.t("changes.checkpoint.recovered", { count: result.paths.length }));
      return true;
    } catch (error) {
      reportRestoreError(error);
      return false;
    }
  };

  ctx.slots.register(
    {
      name: "conversation.turn.footer",
      id: "changes-checkpoint-marker",
      order: 20,
      store,
      inject: (): CheckpointMarkerInjected => ({
        sources: {
          connection: host.connection,
          panes: sessions.panesSource,
        },
        onFork: forkFromCheckpoint,
        onPrepareRestore: prepareRestore,
        onRecoverPreviousFiles: recoverPreviousFiles,
        onRestoreFilesAndRewind: restoreFilesAndRewind,
        onRewindDialogueOnly: rewindDialogueOnly,
        onOpenReview: openReview,
      }),
    },
    CheckpointMarker,
  );

  // Register `changes.review` tab kind in `ctx.panel`.
  const reviewActions: ReviewTabActions = {
    loadDiff: (sessionId, turnId, path, signal) =>
      host.request("changes/diff", { sessionId, turnId, path }, { signal }),
    readFileLines: async (sessionId, relPath) => {
      const res = await host.request("workspace/readFile", { sessionId, relPath });
      return res.kind === "text" ? res.text.split(/\r?\n/) : null;
    },
    undo: (sessionId, turnId, paths, force) => performUndoOrRedo("undo", sessionId, turnId, paths, force),
    redo: (sessionId, turnId, paths, force) => performUndoOrRedo("redo", sessionId, turnId, paths, force),
    openInIde: (filePath, line) => {
      panel.openInPreferredIde(filePath, line);
    },
    setDiffMode: (mode: DiffModeSetting) => {
      settings.set(DIFF_MODE_SETTING, mode).catch((error: unknown) => {
        logger.warn("diff mode setting not saved", { error });
      });
    },
    setFileListWidth: (width: number) => {
      settings.set(FILE_LIST_WIDTH_SETTING, width).catch((error: unknown) => {
        logger.warn("file list width setting not saved", { error });
      });
    },
    setFileListSide: (side: FileListSideSetting) => {
      settings.set(FILE_LIST_SIDE_SETTING, side).catch((error: unknown) => {
        logger.warn("file list side setting not saved", { error });
      });
    },
    addComment: (input, onSettled) => {
      const id = `diff-comment:${crypto.randomUUID()}`;
      const body = buildReviewCommentQuote({ ...input, id, t: i18n.t });
      const composerSessionId = resolveComposerSessionForReview(input.sessionId);
      const { sessionId, turnId, display, side } = input;
      const quote = {
        ...body,
        review: { sessionId, turnId, display, side, commentOffset: body.markdown.length - input.comment.trim().length },
      };
      composer.addQuote(quote, { kind: "session", sessionId: composerSessionId }, onSettled);
      const comment = commentFromQuote(quote, composerSessionId);
      if (comment && !store.getSnapshot().comments.some((item) => item.id === id)) store.actions.addComment(comment);
      toast(i18n.t("changes.toast.commentAdded"));
    },
    removeComment: (sessionId, commentId) => {
      const existing = store.getSnapshot().comments.find((item) => item.id === commentId);
      const targetSessionId = existing?.composerSessionId ?? sessionId;
      store.actions.removeComment(commentId);
      composer.removeQuote(commentId, { kind: "session", sessionId: targetSessionId });
    },
    focusComposer: () => {
      composer.focus();
    },
  };

  const reviewDeps: ChangesReviewTabDeps = {
    store,
    drafts,
    currentSource: sessions.currentSource,
    connectionSource: host.connection,
    diffModeSource: diffModeSetting,
    fileListWidthSource: fileListWidthSetting,
    fileListSideSource: fileListSideSetting,
    t: i18n.t,
    actions: reviewActions,
  };

  panel.registerKind({
    kind: REVIEW_TAB_KIND,
    icon: "GitCompareArrows",
    title: () => i18n.t("changes.review.tabTitle"),
    component: ChangesReviewTab,
    deps: reviewDeps,
    launcher: {
      id: "changes-review",
      order: 10,
      label: () => i18n.t("changes.review.launcher"),
      defaultKey: REVIEW_TAB_KEY,
      defaultParams: () => {
        const current = sessions.currentSource.getSnapshot().current;
        if (current?.kind !== "session") return {};
        const turns = store.getSnapshot().bySession[current.sessionId] ?? [];
        const latest = [...turns].reverse().find((item) => item.files.length > 0);
        if (latest === undefined) return { sessionId: current.sessionId };
        return { sessionId: current.sessionId, turnId: latest.turnId };
      },
    },
  });

  // Register settings section inside Settings -> "工作台".
  ctx.slots.register(
    {
      name: "settings.workbench.section",
      id: "changes-review",
      order: 10,
      inject: (): ChangesSettingsInjected => ({
        sources: {
          connection: host.connection,
          diffMode: diffModeSetting,
          autoOpen: autoOpenSetting,
        },
        onSetDiffMode: (mode) => settings.set(DIFF_MODE_SETTING, mode),
        onSetAutoOpen: (enabled) => settings.set(AUTO_OPEN_REVIEW_SETTING, enabled),
      }),
    },
    ChangesSettingsSection,
  );
}
