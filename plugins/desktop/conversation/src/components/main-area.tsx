// The main area: the new-session view or a session (title bar, transcript and its states), and the input area below.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { PaneId, PaneState, SessionView as SessionContent } from "@sokami/desktop-sessions";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { MessageScroller, MessageScrollerProvider } from "@sokami/ui-desktop/components/message-scroller";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@sokami/ui-desktop/components/resizable";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, X } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MainProps } from "../entries.ts";
import { loadFailure } from "../errors.ts";
import { composerLayout, type MainView, mainView } from "../main-view.ts";
import { paneLayout, paneMinimumHeight } from "../pane-layout.ts";
import { projectLocation } from "../project-location.ts";
import type { ConversationItemProps, ConversationTurnFooterProps } from "../slots.ts";
import type { ScrollState } from "../view-store.ts";
import { EMPTY_SESSION } from "../view-store.ts";
import { NewSessionContextBar, NewSessionView } from "./new-session-view.tsx";
import { SessionHeader } from "./session-header.tsx";
import { SessionOverview } from "./session-overview.tsx";
import { SCROLL_EDGE_THRESHOLD, Transcript } from "./transcript.tsx";

/** The content column: at most 760px wide with 24px on either side. */
const COLUMN = "mx-auto w-full max-w-[808px] px-6";

interface SessionViewProps {
  main: MainProps;
  sessionId: SessionId;
  content: Extract<MainView, { kind: "session" }>["content"];
  /** The content of this session; `null` while there is none yet. */
  view: SessionContent | null;
  /** Which slice of `workbench.main.actions` this pane header owns. */
  actionsGroup: "all" | "session" | "window" | "none";
  /** True when this pane is not the currently focused pane in Split View. */
  dimmed: boolean;
  /** True when rendered inside a dual-pane split view (matches compact `px-4` composer column). */
  splitMode: boolean;
  /** True when dual-pane split view is stacked vertically (keeps full pane width for breadcrumb). */
  verticalSplit: boolean;
  /** True when this header provides the view's single top-level `<h1>` heading. */
  isPrimaryHeading: boolean;
  /** Closes the secondary split pane when rendered on the secondary header. */
  onCloseSplit?: () => void;
}

/** One session. Mounted per session: what it remembers about scrolling and renaming goes with it. */
function SessionView({
  main,
  sessionId,
  content,
  view,
  actionsGroup,
  dimmed,
  splitMode,
  verticalSplit,
  isPrimaryHeading,
  onCloseSplit,
}: SessionViewProps) {
  const { t, actions } = main;
  const session = main.useSessions((sessions) => sessions.find((entry) => entry.id === sessionId));
  const projects = main.useProjects();
  const connected = main.useConnection((connection) => connection.state === "connected");
  const showTraceIcons = main.useShowTraceIcons() ?? false;
  const thinkingDisplay = main.useThinkingDisplay() ?? "preview";
  const performanceUsage = main.usePerformanceUsage() ?? "detailed";
  const canDelete = main.useDeleteCommand((command) => command.registered);
  const canOpenNew = main.useNewCommand((command) => command.registered);
  const retry = main.useStore((state) => state.sessions[sessionId]?.retry ?? null);
  const fork = main.useStore((state) => state.sessions[sessionId]?.fork ?? null);
  // A fork says where it came from; the source's title is the list's, and gone with the source.
  const forkedFrom = view?.forkedFrom ?? null;
  const source = main.useSessions((sessions) =>
    forkedFrom === null ? undefined : sessions.find((entry) => entry.id === forkedFrom.sessionId),
  );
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
      main.renderSlot("conversation.item", props, {
        key: props.item.type,
        fallback:
          props.item.type === "executorMessage" ? (
            <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-3 text-sm">
              <p className="text-xs text-muted-foreground">{t("conversation.executor.pluginUnloaded")}</p>
              {props.item.text !== "" ? (
                <div className="whitespace-pre-wrap break-words text-foreground">{props.item.text}</div>
              ) : null}
              {props.item.error !== undefined ? <p className="text-xs text-destructive">{props.item.error}</p> : null}
            </div>
          ) : props.item.type === "executorActivity" ? (
            <div className="flex flex-col gap-1 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {t("conversation.executor.activityFallback", {
                  title: props.item.title,
                  status: props.item.status,
                })}
              </span>
              {props.item.output !== undefined && props.item.output !== "" ? (
                <div className="max-h-32 overflow-auto font-mono whitespace-pre-wrap break-all">
                  {props.item.output}
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t("conversation.item.unknown", { type: props.item.type })}</p>
          ),
      }),
    [main, t],
  );
  const renderTurnFooter = useCallback(
    (props: ConversationTurnFooterProps) => main.renderSlot("conversation.turn.footer", props),
    [main],
  );
  const handleRetry = useCallback((turnId: TurnId) => main.onRetry(sessionId, turnId), [main, sessionId]);
  const handleFork = useCallback((turnId: TurnId) => main.onFork(sessionId, turnId), [main, sessionId]);
  const handleTraceOpenChange = useCallback(
    (traceKey: string, open: boolean) => actions.setTraceOpen(sessionId, traceKey, open),
    [actions, sessionId],
  );
  const forkedFromSessionId = forkedFrom?.sessionId ?? null;
  const handleOpenOrigin = useCallback(() => {
    if (forkedFromSessionId !== null) main.onOpenSession(forkedFromSessionId);
  }, [forkedFromSessionId, main]);
  const handleSupersededOpenChange = useCallback(
    (turnId: TurnId, open: boolean) => actions.setSupersededOpen(sessionId, turnId, open),
    [actions, sessionId],
  );
  const handleRevealConsumed = useCallback(
    (turnId: TurnId) => actions.clearReveal(sessionId, turnId),
    [actions, sessionId],
  );
  const handleLeave = useCallback((scroll: ScrollState) => actions.setScroll(sessionId, scroll), [actions, sessionId]);
  const supersededOpen = main.useStore((state) => state.sessions[sessionId]?.superseded ?? EMPTY_SESSION.superseded);
  const traceOpen = main.useStore((state) => state.sessions[sessionId]?.traceOpen ?? EMPTY_SESSION.traceOpen);
  const pendingReveal = main.useStore((state) =>
    state.pendingReveal?.sessionId === sessionId ? state.pendingReveal : null,
  );
  // Where the session was left, as it was when this view was mounted: later changes are this view's own.
  const stored = main.useStore((state) => state.sessions[sessionId]?.scroll ?? null);
  const [savedScroll] = useState(stored);
  // A subscription that answers at once shows no loading state.
  const loadingSlow = useLasting(content === "loading");
  const location =
    session === undefined
      ? ({ kind: "none" } as const)
      : projectLocation(session, (id) => projects.find((project) => project.id === id));
  const failure = content === "error" ? loadFailure(view?.error ?? null) : null;

  const headerActions =
    actionsGroup === "none"
      ? null
      : actionsGroup === "all"
        ? main.renderSlot("workbench.main.actions", {})
        : main.renderSlot("workbench.main.actions", { group: actionsGroup });

  return (
    // `useVirtualRows` owns sticky-bottom following; keep `MessageScroller` autoScroll disabled so two scroll engines never fight.
    <MessageScrollerProvider
      autoScroll={false}
      scrollEdgeThreshold={SCROLL_EDGE_THRESHOLD}
      defaultScrollPosition={savedScroll?.following === false ? "start" : "end"}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <SessionHeader
          sessionId={sessionId}
          title={session?.title ?? null}
          archived={session?.archivedAt !== undefined}
          pinned={session?.pinned === true}
          subagent={session?.kind === "subagent"}
          splitMode={splitMode}
          verticalSplit={verticalSplit}
          dimmed={dimmed}
          isPrimaryHeading={isPrimaryHeading}
          location={location}
          connected={connected}
          canDelete={canDelete}
          {...(onCloseSplit === undefined ? {} : { onCloseSplit })}
          actions={headerActions}
          t={t}
          onSubmitRename={(title) => main.onSubmitRename(sessionId, title)}
          onTogglePin={(pinned) => void main.onTogglePin(sessionId, pinned)}
          onEditTags={() => main.onEditTags(sessionId)}
          onExportMarkdown={() => main.onExportMarkdown(sessionId)}
          onToggleArchive={(archived) => main.onToggleArchive(sessionId, archived)}
          onDelete={() => main.onDelete(sessionId)}
        />
        {content === "ready" && view !== null ? (
          <MessageScroller className="flex-1 overflow-x-hidden">
            <Transcript
              sessionId={sessionId}
              history={view}
              onReadCompaction={main.onReadCompaction}
              onReadOlder={main.onReadOlder}
              onReadWindow={main.onReadWindow}
              onReadItem={main.onReadItem}
              connected={connected}
              showTraceIcons={showTraceIcons}
              thinkingDisplay={thinkingDisplay}
              performanceUsage={performanceUsage}
              traceOpen={traceOpen}
              retry={retry}
              fork={fork}
              origin={origin}
              supersededOpen={supersededOpen}
              savedScroll={savedScroll}
              pendingReveal={pendingReveal}
              compact={splitMode}
              t={t}
              formatDuration={main.formatDuration}
              useItems={main.useItems}
              renderItem={renderItem}
              renderTurnFooter={renderTurnFooter}
              onCopy={main.onCopy}
              onOpenExternal={main.onOpenExternal}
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
          <div className={cn(COLUMN, "flex min-h-0 flex-1 flex-col items-center justify-center")}>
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
                {canOpenNew ? (
                  <EmptyContent>
                    <Button variant="outline" onClick={main.onNewSession}>
                      {t("conversation.transcript.newSession")}
                    </Button>
                  </EmptyContent>
                ) : null}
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
                    onClick={() => main.onResubscribe(sessionId)}
                  >
                    {t("conversation.transcript.retryLoad")}
                  </Button>
                  <Details className="w-full" text={failure.details} />
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        )}
      </div>
    </MessageScrollerProvider>
  );
}

/** What is new in the new-session view; the input area is the main area's, shared with the session view. */
function NewSession({ main, view }: { main: MainProps; view: Extract<MainView, { kind: "new" }> }) {
  const projects = main.useProjects();
  const adding = main.useProjectsState((state) => state.adding);
  const connected = main.useConnection((connection) => connection.state === "connected");
  const canSuggest = main.useCanInsertSuggestion();
  const sessions = main.useSessions();
  const modelSetup = main.useModelSetup();
  const error = main.useStore((state) => state.addProjectError);
  return (
    <NewSessionView
      sessions={sessions}
      setup={modelSetup}
      onSetupModel={main.onSetupModel}
      onOpenSession={main.onOpenSession}
      attention={main.renderSlot("conversation.new.attention", { onOpenSession: main.onOpenSession })}
      projectId={view.projectId}
      projects={projects}
      connected={connected}
      adding={adding}
      error={error}
      t={main.t}
      onPick={main.onPickProject}
      onAdd={main.onAddProject}
      onMenuOpen={() => main.actions.setAddProjectError(null)}
      {...(canSuggest ? { onPickSuggestion: (prompt) => main.onInsertSuggestion(view.projectId, prompt) } : {})}
    />
  );
}

/** The attached top strip for the new-session composer, reading live project state. */
function NewSessionHeader({ main, view }: { main: MainProps; view: Extract<MainView, { kind: "new" }> }) {
  const projects = main.useProjects();
  const adding = main.useProjectsState((state) => state.adding);
  const connected = main.useConnection((connection) => connection.state === "connected");
  return (
    <NewSessionContextBar
      projectId={view.projectId}
      projects={projects}
      connected={connected}
      adding={adding}
      t={main.t}
      onPick={main.onPickProject}
      onAdd={main.onAddProject}
      onMenuOpen={() => main.actions.setAddProjectError(null)}
    />
  );
}

function ConversationPane({
  props,
  paneId,
  pane,
  splitMode,
  verticalSplit,
  active,
  onMinimum,
}: {
  onMinimum(height: number): void;
  props: MainProps;
  paneId: PaneId;
  pane: PaneState;
  splitMode: boolean;
  verticalSplit: boolean;
  active: boolean;
}) {
  const view = mainView({ current: pane.target, view: pane.view });
  const layout = composerLayout(view);
  const paneKey = view.kind === "session" ? view.sessionId : view.kind;
  const root = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const current = root.current;
    if (!current || paneKey === "none") return;
    const toolbar = current.querySelector("header");
    const input = layout === null ? null : composer.current;
    const sync = () => {
      if (current.clientWidth === 0) return;
      onMinimum(
        paneMinimumHeight(toolbar?.getBoundingClientRect().height ?? 44, input?.getBoundingClientRect().height ?? 0),
      );
    };
    sync();
    const observer = new ResizeObserver(sync);
    if (toolbar) observer.observe(toolbar);
    if (input) observer.observe(input);
    return () => observer.disconnect();
  }, [paneKey, layout, onMinimum]);
  if (view.kind === "none" || pane.target === null) return null;

  const header = view.kind === "new" ? <NewSessionHeader main={props} view={view} /> : undefined;

  // Anchor window-level toggles in the top-right pane so they never jump, while session-scoped actions
  // (`open-in-ide`, `overview-card`) stay on the active pane whose scope they actually target.
  const isTopRight = verticalSplit ? paneId === "primary" : paneId === "secondary";
  const actionsGroup: "all" | "session" | "window" | "none" = !splitMode
    ? active
      ? "all"
      : "none"
    : isTopRight && active
      ? "all"
      : isTopRight
        ? "window"
        : active
          ? "session"
          : "none";

  return (
    <div
      ref={root}
      data-pane={paneId}
      data-pane-active={active ? "true" : "false"}
      onMouseDownCapture={(event) => {
        if (!splitMode || active) return;
        if (event.target instanceof Element && event.target.closest('[data-slot="main-actions"]') !== null) return;
        props.onFocusPane(paneId);
      }}
      onFocusCapture={(event) => {
        if (!splitMode || active) return;
        if (event.target instanceof Element && event.target.closest('[data-slot="main-actions"]') !== null) return;
        props.onFocusPane(paneId);
      }}
      className="flex size-full min-h-0 min-w-0 flex-col overflow-hidden"
    >
      {view.kind === "session" ? (
        <SessionView
          key={view.sessionId}
          main={props}
          sessionId={view.sessionId}
          content={view.content}
          view={pane.view?.sessionId === view.sessionId ? pane.view : null}
          actionsGroup={actionsGroup}
          dimmed={splitMode && !active}
          splitMode={splitMode}
          verticalSplit={verticalSplit}
          isPrimaryHeading={!splitMode || paneId === "primary"}
          {...(splitMode && paneId === "secondary" ? { onCloseSplit: props.onCloseSplit } : {})}
        />
      ) : (
        <>
          <header
            className={cn(
              "flex h-11 shrink-0 items-center justify-end px-4 text-muted-foreground transition-colors",
              splitMode && "px-3",
              splitMode &&
                (!active
                  ? "bg-sidebar/85 dark:bg-muted/25"
                  : "shadow-[inset_0_2px_0_0_color-mix(in_oklab,var(--foreground)_38%,transparent)]"),
            )}
          >
            <div data-slot="main-actions" className="flex h-full shrink-0 items-center gap-1">
              {splitMode && paneId === "secondary" ? (
                <IconActionButton
                  tooltip={props.t("conversation.split.close")}
                  side="bottom"
                  sideOffset={6}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onCloseSplit();
                  }}
                >
                  <X className="size-4" />
                </IconActionButton>
              ) : null}
              {actionsGroup === "none"
                ? null
                : actionsGroup === "all"
                  ? props.renderSlot("workbench.main.actions", {})
                  : props.renderSlot("workbench.main.actions", { group: actionsGroup })}
            </div>
          </header>
          <NewSession main={props} view={view} />
        </>
      )}
      {layout === null ? null : (
        <div key="composer" className="max-h-[max(0px,calc(100%-7rem))] shrink-0 overflow-y-auto">
          <div ref={composer} className={cn(COLUMN, splitMode && "px-4", layout === "hero" ? "pb-5" : "pb-4")}>
            {props.renderSlot("conversation.composer", { target: pane.target, layout, header, active })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Follows `ctx.sessions`: renders Multi-Session Overview when active, Dual-Pane Split View when a secondary
 * pane is open, or a single conversation pane keeping composer mounted across new -> session transitions.
 */
export function MainArea(props: MainProps) {
  const viewMode = props.useViewMode();
  const panes = props.usePanes();
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [primaryMin, setPrimaryMin] = useState(360);
  const [secondaryMin, setSecondaryMin] = useState(360);
  useLayoutEffect(() => {
    if (containerEl === null) return;
    const sync = () => {
      const width = containerEl.clientWidth;
      const height = containerEl.clientHeight;
      if (width === 0 || height === 0) return;
      setSize((previous) => (previous.width === width && previous.height === height ? previous : { width, height }));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [containerEl]);
  const split = panes.secondary !== null;
  const { mode, minHeight } = paneLayout(
    size,
    split,
    props.minPaneWidth,
    primaryMin,
    secondaryMin,
    props.availableHeight,
  );
  const report = props.onMinHeightChange;
  useLayoutEffect(() => {
    report(viewMode === "overview" ? 360 : minHeight);
  }, [report, viewMode, minHeight]);

  if (viewMode === "overview") return <SessionOverview main={props} />;

  const vertical = mode === "vertical";
  const pane = (id: PaneId, state: PaneState) => (
    <ConversationPane
      key={id}
      props={props}
      paneId={id}
      pane={state}
      splitMode={split && mode !== "tabs"}
      verticalSplit={vertical}
      active={!split || panes.activePane === id}
      onMinimum={id === "primary" ? setPrimaryMin : setSecondaryMin}
    />
  );

  return (
    <div ref={setContainerEl} data-pane-layout={mode} className="size-full min-h-0 min-w-0 overflow-hidden">
      {mode === "tabs" && panes.secondary !== null ? (
        <Tabs
          className="size-full min-h-0 gap-0"
          value={panes.activePane}
          onValueChange={(id) => {
            if (id === "primary" || id === "secondary") props.onFocusPane(id);
          }}
        >
          <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
            <PaneTabs main={props} primary={panes.primary} secondary={panes.secondary} />
            <IconActionButton tooltip={props.t("conversation.split.close")} onClick={props.onCloseSplit}>
              <X className="size-4" />
            </IconActionButton>
          </div>
          <TabsContent value="primary" keepMounted className="min-h-0 overflow-hidden">
            {pane("primary", panes.primary)}
          </TabsContent>
          <TabsContent value="secondary" keepMounted className="min-h-0 overflow-hidden">
            {pane("secondary", panes.secondary)}
          </TabsContent>
        </Tabs>
      ) : (
        <ResizablePanelGroup orientation={vertical ? "vertical" : "horizontal"} className="min-h-0 min-w-0">
          <ResizablePanel
            id="primary"
            minSize={split ? (vertical ? primaryMin : props.minPaneWidth) : 0}
            className="min-h-0 min-w-0 overflow-hidden"
          >
            {pane("primary", panes.primary)}
          </ResizablePanel>
          {panes.secondary !== null ? (
            <>
              <ResizableHandle
                aria-label={props.t(vertical ? "conversation.split.resizeVertical" : "conversation.split.resize")}
              />
              <ResizablePanel
                id="secondary"
                defaultSize="50%"
                minSize={vertical ? secondaryMin : props.minPaneWidth}
                className="min-h-0 min-w-0 overflow-hidden"
              >
                {pane("secondary", panes.secondary)}
              </ResizablePanel>
            </>
          ) : null}
        </ResizablePanelGroup>
      )}
    </div>
  );
}

function PaneTabs({ main, primary, secondary }: { main: MainProps; primary: PaneState; secondary: PaneState }) {
  const sessions = main.useSessions();
  const title = (pane: PaneState) => {
    const target = pane.target;
    return (
      (target?.kind === "session" ? sessions.find((item) => item.id === target.sessionId)?.title : null) ||
      main.t("conversation.header.untitled")
    );
  };
  return (
    <TabsList variant="line" className="min-w-0 flex-1" aria-label={main.t("conversation.split.tabs")}>
      <TabsTrigger value="primary" className="min-w-0 flex-1">
        <span className="truncate">1 · {title(primary)}</span>
      </TabsTrigger>
      <TabsTrigger value="secondary" className="min-w-0 flex-1">
        <span className="truncate">2 · {title(secondary)}</span>
      </TabsTrigger>
    </TabsList>
  );
}
