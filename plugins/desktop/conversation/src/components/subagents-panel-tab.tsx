import type { ReadCompaction } from "../read-compaction.ts";
// Right Workbench panel tab for viewing and interacting with subagents:
// single `子智能体` tab hosting a Codex-style detail view (`← [Orb] <role>   Model · Effort` + Transcript + Composer)
// and a subagents list view anchored to the active main conversation.

import type { ItemId, SessionId, TurnId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps, PanelUseSource } from "@sokami/desktop-panel";
import type { HistoryAction, PanesState, SessionView as SessionContent } from "@sokami/desktop-sessions";
import type { KeyedSourceHook, RenderSlot } from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type { ExecutionStopReceipt, SessionSummary } from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Item } from "@sokami/ui-desktop/components/item";
import { MessageScroller, MessageScrollerProvider } from "@sokami/ui-desktop/components/message-scroller";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { SubagentOrb } from "@sokami/ui-desktop/composed/subagent-orb";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ArrowLeft, Bot, ChevronRight, CircleAlert, GitBranch, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { loadFailure } from "../errors.ts";
import type { TurnItems, TurnItemsKey } from "../items-source.ts";
import { mainView } from "../main-view.ts";
import type { PerformanceUsageMode, ThinkingDisplayMode } from "../settings.ts";
import type { ConversationItemProps, ConversationTurnFooterProps } from "../slots.ts";
import {
  collectDescendantSubagents,
  type DescendantSubagentEntry,
  resolveRootSessionId,
  resolveSelectedSubagentId,
} from "../subagent-family.ts";
import { type ConversationViewStore, EMPTY_SESSION, type ScrollState } from "../view-store.ts";
import { SCROLL_EDGE_THRESHOLD, Transcript } from "./transcript.tsx";

export type EmbeddedConversationSlot = "conversation.item" | "conversation.turn.footer" | "conversation.composer";

export interface SubagentsPanelTabDeps {
  readonly panesSource: Source<PanesState>;
  readonly sessionsSource: Source<readonly SessionSummary[]>;
  readonly subagentsSource: Source<readonly SubagentInfo[]>;
  readonly providersSource: Source<readonly ModelProvider[]>;
  readonly connectionSource: Source<ConnectionState>;
  readonly asideOpenSource: Source<boolean>;
  readonly showTraceIconsSource: Source<boolean | undefined>;
  readonly thinkingDisplaySource: Source<ThinkingDisplayMode | undefined>;
  readonly performanceUsageSource: Source<PerformanceUsageMode | undefined>;
  readonly store: ConversationViewStore;
  readonly itemsSource: (key: TurnItemsKey) => Source<TurnItems>;
  readonly renderSlot: RenderSlot<EmbeddedConversationSlot>;
  readonly t: Translate;
  formatDuration(ms: number): string;
  formatRelativeTime(timestamp: number): string;
  onSetAsideSession(sessionId: SessionId | null): void;
  onRetryDelivery(sessionId: SessionId): Promise<number>;
  onStopAll(parentSessionId: SessionId): Promise<ExecutionStopReceipt>;
  onReadCompaction: ReadCompaction;
  onReadOlder(sessionId: SessionId): void;
  onReadWindow(sessionId: SessionId, target: HistoryAction): void;
  onReadItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void>;
  onResubscribe(sessionId: SessionId): void;
  onRetry(sessionId: SessionId, turnId: TurnId): void;
  onFork(sessionId: SessionId, turnId: TurnId): void;
  onOpenSession(sessionId: SessionId): void;
  onOpenExternal(url: string): void;
  onCopy(text: string): Promise<boolean>;
}

export type SubagentsPanelTabProps = PanelTabComponentProps & { readonly deps: SubagentsPanelTabDeps };

function resolveModelLabel(
  providers: readonly ModelProvider[],
  entry: Pick<DescendantSubagentEntry, "modelId" | "modelName" | "reasoning">,
  t: Translate,
): string {
  let modelName = entry.modelName ?? "";
  if (modelName === "" && entry.modelId !== null) {
    for (const provider of providers) {
      const found = provider.models.find((m) => m.id === entry.modelId);
      if (found !== undefined) {
        modelName = found.name || found.modelId;
        break;
      }
    }
    if (modelName === "") modelName = entry.modelId;
  }
  const reasoningLabel =
    entry.reasoning !== null && entry.reasoning !== "off" ? t(`conversation.reasoning.${entry.reasoning}`) : "";
  if (modelName !== "" && reasoningLabel !== "") return `${modelName} · ${reasoningLabel}`;
  return modelName || reasoningLabel;
}

function StatusLabel({
  status,
  pendingApprovalCount,
  t,
}: {
  status: DescendantSubagentEntry["status"];
  pendingApprovalCount: number;
  t: Translate;
}) {
  if (status === "running") {
    return (
      <Badge variant="secondary" className="shrink-0 gap-1 font-medium text-primary">
        <Spinner className="size-2.5" />
        <span>{t("conversation.subagentsPanel.status.running")}</span>
      </Badge>
    );
  }
  if (status === "awaiting_approval") {
    return (
      <Badge variant="warning" className="shrink-0 gap-1 font-medium">
        <span className="size-1.5 rounded-full bg-warning animate-pulse" aria-hidden="true" />
        <span>
          {pendingApprovalCount > 1
            ? `${t("conversation.subagentsPanel.status.awaiting_approval")} · ${pendingApprovalCount}`
            : t("conversation.subagentsPanel.status.awaiting_approval")}
        </span>
      </Badge>
    );
  }
  if (status === "failed") {
    return (
      <Badge variant="destructive" className="shrink-0 gap-1 font-medium">
        <CircleAlert className="size-3" aria-hidden="true" />
        <span>{t("conversation.subagentsPanel.status.failed")}</span>
      </Badge>
    );
  }
  if (status === "completed") {
    return (
      <Badge variant="outline" className="shrink-0 gap-1.5 font-normal text-muted-foreground">
        <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
        <span>{t("conversation.subagentsPanel.status.completed")}</span>
      </Badge>
    );
  }
  if (status === "interrupted") {
    return (
      <Badge variant="outline" className="shrink-0 gap-1.5 font-normal text-muted-foreground">
        <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />
        <span>{t("conversation.subagentsPanel.status.interrupted")}</span>
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
      {t(`conversation.subagentsPanel.status.${status}`)}
    </Badge>
  );
}

const identityItems = (snapshot: TurnItems): TurnItems => snapshot;

/** Binds a keyed `TurnItems` source lookup to the panel `useSource` hook with selector caching. */
function bindKeyedItemsHook(
  itemsSource: (key: TurnItemsKey) => Source<TurnItems>,
  useSource: PanelUseSource,
): KeyedSourceHook<TurnItemsKey, TurnItems> {
  return ((
    key: TurnItemsKey,
    selector?: (snapshot: TurnItems) => unknown,
    equal?: (a: unknown, b: unknown) => boolean,
  ) => useSource(itemsSource(key), selector ?? identityItems, equal)) as KeyedSourceHook<TurnItemsKey, TurnItems>;
}

function SubagentSessionDetail({
  deps,
  useSource,
  entry,
  asideView,
  connected,
  active,
  modelLabel,
  onBack,
}: {
  deps: SubagentsPanelTabDeps;
  useSource: PanelUseSource;
  entry: DescendantSubagentEntry;
  asideView: SessionContent | null;
  connected: boolean;
  active: boolean;
  modelLabel: string;
  onBack: () => void;
}) {
  const { t, store } = deps;
  const sessionId = entry.sessionId;
  const sessions = useSource(deps.sessionsSource);
  const showTraceIcons = useSource(deps.showTraceIconsSource);
  const thinkingDisplay = useSource(deps.thinkingDisplaySource);
  const performanceUsage = useSource(deps.performanceUsageSource);
  const viewStoreState = useSource(store);
  const useItems = useMemo(() => bindKeyedItemsHook(deps.itemsSource, useSource), [deps.itemsSource, useSource]);

  const sessionState = viewStoreState.sessions[sessionId];
  const retry = sessionState?.retry ?? null;
  const fork = sessionState?.fork ?? null;
  const supersededOpen = sessionState?.superseded ?? EMPTY_SESSION.superseded;
  const traceOpen = sessionState?.traceOpen ?? EMPTY_SESSION.traceOpen;
  const pendingReveal = viewStoreState.pendingReveal?.sessionId === sessionId ? viewStoreState.pendingReveal : null;
  const [savedScroll] = useState(sessionState?.scroll ?? null);

  const target = useMemo(() => ({ kind: "session", sessionId }) as const, [sessionId]);
  const resolved = mainView({
    current: target,
    view: asideView?.sessionId === sessionId ? asideView : null,
  });
  const content = resolved.kind === "session" ? resolved.content : "loading";
  const loadingSlow = useLasting(content === "loading");
  const failure = content === "error" ? loadFailure(asideView?.error ?? null) : null;

  const forkedFrom = asideView?.forkedFrom ?? null;
  const source = forkedFrom === null ? undefined : sessions.find((s) => s.id === forkedFrom.sessionId);
  const origin = useMemo(
    () =>
      forkedFrom === null
        ? null
        : {
            inheritedTurns: forkedFrom.inheritedTurns,
            title: source === undefined ? null : source.title === "" ? t("conversation.header.untitled") : source.title,
          },
    [forkedFrom, source, t],
  );
  const renderItem = useCallback(
    (props: ConversationItemProps) =>
      deps.renderSlot("conversation.item", props, {
        key: props.item.type,
        fallback: (
          <p className="text-sm text-muted-foreground">{t("conversation.item.unknown", { type: props.item.type })}</p>
        ),
      }),
    [deps, t],
  );
  const renderTurnFooter = useCallback(
    (props: ConversationTurnFooterProps) => deps.renderSlot("conversation.turn.footer", props),
    [deps],
  );
  const handleRetry = useCallback((turnId: TurnId) => deps.onRetry(sessionId, turnId), [deps, sessionId]);
  const handleFork = useCallback((turnId: TurnId) => deps.onFork(sessionId, turnId), [deps, sessionId]);
  const handleTraceOpenChange = useCallback(
    (traceKey: string, open: boolean) => store.actions.setTraceOpen(sessionId, traceKey, open),
    [store, sessionId],
  );
  const forkedFromSessionId = forkedFrom?.sessionId ?? null;
  const handleOpenOrigin = useCallback(() => {
    if (forkedFromSessionId !== null) deps.onOpenSession(forkedFromSessionId);
  }, [deps, forkedFromSessionId]);
  const handleSupersededOpenChange = useCallback(
    (turnId: TurnId, open: boolean) => store.actions.setSupersededOpen(sessionId, turnId, open),
    [store, sessionId],
  );
  const handleRevealConsumed = useCallback(
    (turnId: TurnId) => store.actions.clearReveal(sessionId, turnId),
    [store, sessionId],
  );
  const handleLeave = useCallback(
    (scroll: ScrollState) => store.actions.setScroll(sessionId, scroll),
    [store, sessionId],
  );

  const role = entry.role || t("conversation.subagentsPanel.defaultRole");
  const fullTitle = entry.title || role;

  return (
    <MessageScrollerProvider
      autoScroll={false}
      scrollEdgeThreshold={SCROLL_EDGE_THRESHOLD}
      defaultScrollPosition={savedScroll?.following === false ? "start" : "end"}
    >
      <div
        data-slot="subagent-panel-detail"
        data-session-id={sessionId}
        data-composer-session-id={sessionId}
        className="flex size-full min-h-0 flex-col"
      >
        {/* Codex-style subagent detail subheader: `← [Orb] <role>   Model · Reasoning` */}
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-background px-2.5">
          <IconActionButton
            tooltip={t("conversation.subagentsPanel.backToList")}
            side="bottom"
            size="icon-xs"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            onClick={onBack}
          >
            <ArrowLeft className="size-3.5" />
          </IconActionButton>

          <SubagentOrb seed={sessionId} className="size-4 shrink-0" />

          <Tooltip>
            <TooltipTrigger render={<span className="min-w-0 truncate text-sm font-medium text-foreground" />}>
              {role}
            </TooltipTrigger>
            <TooltipContent side="bottom">{fullTitle}</TooltipContent>
          </Tooltip>

          {entry.branch !== undefined ? (
            <Tooltip>
              <TooltipTrigger
                render={<GitBranch className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
              />
              <TooltipContent side="bottom" className="font-mono">
                {t("conversation.subagentsPanel.branchTooltip", { branch: entry.branch })}
              </TooltipContent>
            </Tooltip>
          ) : null}

          <div className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            {entry.status === "running" ? (
              <Spinner className="size-3 text-primary" />
            ) : entry.status === "awaiting_approval" ? (
              <span className="size-1.5 rounded-full bg-warning animate-pulse" aria-hidden="true" />
            ) : null}
            {modelLabel !== "" ? <span className="max-w-[180px] truncate">{modelLabel}</span> : null}
          </div>
        </div>

        {/* Live subagent transcript */}
        {content === "ready" && asideView !== null && asideView.sessionId === sessionId ? (
          <MessageScroller className="flex-1">
            <Transcript
              sessionId={sessionId}
              history={asideView}
              onReadCompaction={deps.onReadCompaction}
              onReadOlder={deps.onReadOlder}
              onReadWindow={deps.onReadWindow}
              onReadItem={deps.onReadItem}
              connected={connected}
              showTraceIcons={showTraceIcons ?? false}
              thinkingDisplay={thinkingDisplay ?? "preview"}
              performanceUsage={performanceUsage ?? "detailed"}
              traceOpen={traceOpen}
              retry={retry}
              fork={fork}
              origin={origin}
              supersededOpen={supersededOpen}
              savedScroll={savedScroll}
              pendingReveal={pendingReveal}
              compact
              t={t}
              formatDuration={deps.formatDuration}
              useItems={useItems}
              renderItem={renderItem}
              renderTurnFooter={renderTurnFooter}
              onOpenExternal={deps.onOpenExternal}
              onCopy={deps.onCopy}
              onRetry={handleRetry}
              onFork={handleFork}
              onTraceOpenChange={handleTraceOpenChange}
              onOpenOrigin={handleOpenOrigin}
              onSupersededOpenChange={handleSupersededOpenChange}
              onRevealConsumed={handleRevealConsumed}
              onLeave={handleLeave}
            />
          </MessageScroller>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4">
            {content === "loading" && loadingSlow ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner />
                {t("conversation.transcript.loading")}
              </p>
            ) : null}
            {failure?.kind === "gone" ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t("conversation.transcript.gone")}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : null}
            {failure?.kind === "failed" ? (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertDescription className="flex flex-col items-start gap-2">
                  <span>{t("conversation.transcript.loadFailed")}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!connected}
                    onClick={() => deps.onResubscribe(sessionId)}
                  >
                    {t("conversation.transcript.retryLoad")}
                  </Button>
                  <Details className="w-full" text={failure.details} />
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        )}

        {/* Direct interactive composer (steer/queue/stop/worktree controls) for the inspected subagent */}
        {content !== "error" ? (
          <div className="shrink-0 px-3 pt-1 pb-3">
            {deps.renderSlot("conversation.composer", { target, layout: "docked", active })}
          </div>
        ) : null}
      </div>
    </MessageScrollerProvider>
  );
}

/** Right Workbench panel tab rendering either a specific subagent conversation or the active session's subagent list. */
export function SubagentsPanelTab({ tab, active, updateTab, useSource, deps }: SubagentsPanelTabProps) {
  const { t } = deps;
  const panes = useSource(deps.panesSource);
  const sessions = useSource(deps.sessionsSource);
  const subagentsInfo = useSource(deps.subagentsSource);
  const providers = useSource(deps.providersSource);
  const connection = useSource(deps.connectionSource);
  const asideOpen = useSource(deps.asideOpenSource);
  const connected = connection.state === "connected";

  const focusedPane = panes.activePane === "secondary" && panes.secondary !== null ? panes.secondary : panes.primary;
  const activeSessionId =
    focusedPane.target?.kind === "session"
      ? focusedPane.target.sessionId
      : panes.primary.target?.kind === "session"
        ? panes.primary.target.sessionId
        : null;
  const rootSessionId = useMemo(() => resolveRootSessionId(activeSessionId, sessions), [activeSessionId, sessions]);
  const descendants = useMemo(
    () => collectDescendantSubagents(rootSessionId, sessions, subagentsInfo),
    [rootSessionId, sessions, subagentsInfo],
  );
  const [retrying, setRetrying] = useState<SessionId | null>(null);
  const runningCount = useMemo(
    () => descendants.filter((d) => d.status === "running" || d.status === "awaiting_approval").length,
    [descendants],
  );
  const selectedSessionId = useMemo(
    () => resolveSelectedSubagentId(tab.params.sessionId, descendants),
    [tab.params.sessionId, descendants],
  );
  const selectedEntry = useMemo(
    () => (selectedSessionId === null ? null : (descendants.find((d) => d.sessionId === selectedSessionId) ?? null)),
    [selectedSessionId, descendants],
  );

  // Live-subscribe only while this tab is visible & open in detail view; unmount releases cleanly.
  const mountedSessionId = active && asideOpen && selectedSessionId !== null ? selectedSessionId : null;
  useEffect(() => {
    deps.onSetAsideSession(mountedSessionId);
  }, [deps, mountedSessionId]);
  useEffect(() => {
    return () => {
      deps.onSetAsideSession(null);
    };
  }, [deps]);

  // Keep the tab badge reflecting active running subagents for the current root session.
  useEffect(() => {
    const currentBadge = tab.badge ?? 0;
    if (currentBadge !== runningCount) {
      updateTab({ badge: runningCount });
    }
  }, [runningCount, tab.badge, updateTab]);

  // Refresh relative timestamps once per minute while the list view is visible.
  const [, setTimeTick] = useState(0);
  useEffect(() => {
    if (!active || selectedEntry !== null) return;
    const timer = setInterval(() => setTimeTick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, [active, selectedEntry]);

  if (selectedEntry !== null) {
    const modelLabel = resolveModelLabel(providers, selectedEntry, t);
    return (
      <SubagentSessionDetail
        key={selectedEntry.sessionId}
        deps={deps}
        useSource={useSource}
        entry={selectedEntry}
        asideView={panes.aside?.view ?? null}
        connected={connected}
        active={active && asideOpen}
        modelLabel={modelLabel}
        onBack={() => {
          updateTab({ params: rootSessionId === null ? {} : { rootSessionId } });
        }}
      />
    );
  }

  return (
    <div data-slot="subagents-panel-list" className="flex size-full min-h-0 flex-col bg-background">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-ui-sm font-medium text-foreground">{t("conversation.subagentsPanel.tabTitle")}</span>
          <Badge variant="secondary" className="h-5 px-1.5 font-mono text-xs tabular-nums">
            {descendants.length}
          </Badge>
          {runningCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-xs text-primary">
              <Spinner className="size-3" />
              <span>{t("conversation.subagentsPanel.runningSummary", { count: runningCount })}</span>
            </span>
          ) : null}
        </div>
        {rootSessionId !== null && runningCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!connected}
            onClick={() => {
              void deps.onStopAll(rootSessionId).then(
                ({ results }) => {
                  const count = results.filter((r) => r.state === "stopped").length;
                  const failed = results.filter((r) => r.state === "failed" || r.state === "unconfirmed");
                  if (failed.length)
                    toast.warning(t("conversation.subagentsPanel.stopPartial", { count, failed: failed.length }), {
                      description: failed.map((r) => [r.id, r.reason].join(" · ")).join("\n"),
                    });
                  else toast(t("conversation.subagentsPanel.stoppedAll", { count }));
                },
                (error) => {
                  toast.error(
                    t("conversation.subagentsPanel.stopAllFailed", {
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  );
                },
              );
            }}
          >
            <Square className="size-3" />
            <span>{t("conversation.subagentsPanel.stopAll")}</span>
          </Button>
        ) : null}
      </div>

      {rootSessionId === null ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bot className="size-4" />
              </EmptyMedia>
              <EmptyTitle>{t("conversation.subagentsPanel.noSessionTitle")}</EmptyTitle>
              <EmptyDescription>{t("conversation.subagentsPanel.noSessionDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : descendants.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bot className="size-4" />
              </EmptyMedia>
              <EmptyTitle>{t("conversation.subagentsPanel.emptyTitle")}</EmptyTitle>
              <EmptyDescription>{t("conversation.subagentsPanel.emptyDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-2 p-3">
            {descendants.map((item) => {
              const role = item.role || t("conversation.subagentsPanel.defaultRole");
              const modelLabel = resolveModelLabel(providers, item, t);
              const ageText = item.lastActivityAt > 0 ? deps.formatRelativeTime(item.lastActivityAt) : "";
              return (
                <div key={item.sessionId} className="flex min-w-0 flex-col gap-1">
                  <Item
                    variant="outline"
                    size="sm"
                    render={
                      <button
                        type="button"
                        data-subagent-list-row={item.sessionId}
                        onClick={() => {
                          updateTab({
                            params: { sessionId: item.sessionId, rootSessionId },
                          });
                        }}
                      />
                    }
                    className={cn(
                      "group cursor-pointer flex-col items-stretch gap-1.5 rounded-xl text-left",
                      "hover:border-border hover:bg-accent/45",
                      item.status === "awaiting_approval"
                        ? "border-warning/40 bg-warning/[0.04]"
                        : item.status === "running"
                          ? "border-primary/30 bg-primary/[0.03]"
                          : item.status === "failed"
                            ? "border-destructive/30 bg-destructive/[0.03]"
                            : "border-border/70 bg-card/50",
                    )}
                  >
                    {/* Row 1: Identity on left, status + age + chevron aligned cleanly on right */}
                    <div className="flex min-w-0 items-center gap-2">
                      <SubagentOrb seed={item.sessionId} className="size-4 shrink-0" />
                      <span className="min-w-0 truncate text-ui-sm font-medium text-foreground">{role}</span>
                      {item.parentRole !== undefined ? (
                        <Badge variant="secondary" className="shrink-0 font-normal text-muted-foreground">
                          {t("conversation.subagentsPanel.parentHint", { role: item.parentRole })}
                        </Badge>
                      ) : null}
                      <div className="ml-auto flex shrink-0 items-center gap-2">
                        <StatusLabel status={item.status} pendingApprovalCount={item.pendingApprovalCount} t={t} />
                        {ageText !== "" ? (
                          <span className="text-xs text-muted-foreground tabular-nums">{ageText}</span>
                        ) : null}
                        <ChevronRight
                          className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                          aria-hidden="true"
                        />
                      </div>
                    </div>

                    {/* Row 2: Meaningful preview (final reply or cleaned task) aligned to the role text axis */}
                    {item.preview !== undefined ? (
                      <p className="line-clamp-2 pl-6 text-xs leading-relaxed text-muted-foreground">{item.preview}</p>
                    ) : null}

                    {/* Row 3: Unified quiet metadata strip (model · reasoning · worktree branch) */}
                    {modelLabel !== "" || item.branch !== undefined ? (
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-6 text-xs text-muted-foreground">
                        {modelLabel !== "" ? <span className="truncate">{modelLabel}</span> : null}
                        {modelLabel !== "" && item.branch !== undefined ? (
                          <span aria-hidden="true" className="text-border">
                            ·
                          </span>
                        ) : null}
                        {item.branch !== undefined ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Badge
                                  variant="secondary"
                                  className="max-w-[240px] min-w-0 gap-1 font-mono font-normal text-muted-foreground"
                                />
                              }
                            >
                              <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                              <span className="truncate">{item.branch}</span>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="font-mono">
                              {t("conversation.subagentsPanel.branchTooltip", { branch: item.branch })}
                            </TooltipContent>
                          </Tooltip>
                        ) : null}
                      </div>
                    ) : null}
                  </Item>
                  {item.deliveryFailure ? (
                    <div role="status" className="flex items-center gap-2 px-2 text-xs">
                      <span className="min-w-0 flex-1 break-words text-destructive">
                        {item.deliveryFailure === "parent_interrupted"
                          ? t("conversation.subagentsPanel.deliveryInterrupted")
                          : item.deliveryFailure === "parent_failed"
                            ? t("conversation.subagentsPanel.deliveryParentFailed")
                            : t("conversation.subagentsPanel.deliveryFailed", { reason: item.deliveryFailure })}
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!connected || retrying !== null}
                        onClick={() => {
                          setRetrying(item.sessionId);
                          void deps
                            .onRetryDelivery(item.sessionId)
                            .then(
                              (count) => {
                                if (count) toast(t("conversation.subagentsPanel.deliveryQueued", { count }));
                              },
                              (error) =>
                                toast.error(
                                  t("conversation.subagentsPanel.deliveryFailed", {
                                    reason: error instanceof Error ? error.message : String(error),
                                  }),
                                ),
                            )
                            .finally(() => setRetrying(null));
                        }}
                      >
                        {retrying === item.sessionId ? <Spinner className="size-3" /> : null}
                        {t("conversation.subagentsPanel.retryDelivery")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
