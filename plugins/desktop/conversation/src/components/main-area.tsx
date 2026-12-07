// The main area: the new-session view or a session (title bar, transcript and its states), and the input area below.

import type { SessionId } from "@sokami/contracts";
import type { PaneId, PaneState, SessionView as SessionContent } from "@sokami/desktop-sessions";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { MessageScroller, MessageScrollerProvider } from "@sokami/ui-desktop/components/message-scroller";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@sokami/ui-desktop/components/resizable";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, X } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import type { MainProps } from "../entries.ts";
import { loadFailure } from "../errors.ts";
import { composerLayout, type MainView, mainView } from "../main-view.ts";
import { projectLocation } from "../project-location.ts";
import { EMPTY_SESSION } from "../view-store.ts";
import { NewSessionContextBar, NewSessionView } from "./new-session-view.tsx";
import { SessionHeader } from "./session-header.tsx";
import { SessionOverview } from "./session-overview.tsx";
import { SCROLL_EDGE_THRESHOLD, Transcript } from "./transcript.tsx";

/** The content column: at most 760px wide with 24px on either side. */
const COLUMN = "mx-auto w-full max-w-[808px] px-6";

/** Width below which Dual-Pane Split View stacks vertically instead of side-by-side. */
const VERTICAL_SPLIT_THRESHOLD_PX = 760;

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
  const origin =
    forkedFrom === null
      ? null
      : {
          inheritedTurns: forkedFrom.inheritedTurns,
          title: source === undefined ? null : source.title === "" ? t("conversation.header.untitled") : source.title,
        };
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
    <MessageScrollerProvider autoScroll scrollEdgeThreshold={SCROLL_EDGE_THRESHOLD} defaultScrollPosition="end">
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
              turns={view.turns}
              {...(view.compactions === undefined ? {} : { compactions: view.compactions })}
              {...(view.markers === undefined ? {} : { markers: view.markers })}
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
              renderItem={(props) =>
                main.renderSlot("conversation.item", props, {
                  key: props.item.type,
                  fallback:
                    props.item.type === "executorMessage" ? (
                      <div className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-3 text-sm">
                        <p className="text-xs text-muted-foreground">{t("conversation.executor.pluginUnloaded")}</p>
                        {props.item.text !== "" ? (
                          <div className="whitespace-pre-wrap break-words text-foreground">{props.item.text}</div>
                        ) : null}
                        {props.item.error !== undefined ? (
                          <p className="text-xs text-destructive">{props.item.error}</p>
                        ) : null}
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
                      <p className="text-sm text-muted-foreground">
                        {t("conversation.item.unknown", { type: props.item.type })}
                      </p>
                    ),
                })
              }
              renderTurnFooter={(props) => main.renderSlot("conversation.turn.footer", props)}
              onCopy={main.onCopy}
              onOpenExternal={main.onOpenExternal}
              onRetry={(turnId) => main.onRetry(sessionId, turnId)}
              onFork={(turnId) => main.onFork(sessionId, turnId)}
              onTraceOpenChange={(traceKey, open) => actions.setTraceOpen(sessionId, traceKey, open)}
              onOpenOrigin={() => {
                if (forkedFrom !== null) main.onOpenSession(forkedFrom.sessionId);
              }}
              onSupersededOpenChange={(turnId, open) => actions.setSupersededOpen(sessionId, turnId, open)}
              onRevealConsumed={(turnId) => actions.clearReveal(sessionId, turnId)}
              onLeave={(scroll) => actions.setScroll(sessionId, scroll)}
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
  const error = main.useStore((state) => state.addProjectError);
  return (
    <NewSessionView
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
}: {
  props: MainProps;
  paneId: PaneId;
  pane: PaneState;
  splitMode: boolean;
  verticalSplit: boolean;
  active: boolean;
}) {
  const view = mainView({ current: pane.target, view: pane.view });
  const layout = composerLayout(view);
  if (view.kind === "none" || pane.target === null) return null;

  const header = view.kind === "new" ? <NewSessionHeader main={props} view={view} /> : undefined;

  // Anchor window-level toggles in the top-right pane so they never jump, while session-scoped actions
  // (`open-in-ide`, `overview-card`) stay on the active pane whose scope they actually target.
  const isTopRight = verticalSplit ? paneId === "primary" : paneId === "secondary";
  const actionsGroup: "all" | "session" | "window" | "none" = !splitMode
    ? "all"
    : isTopRight && active
      ? "all"
      : isTopRight
        ? "window"
        : active
          ? "session"
          : "none";

  return (
    <div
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
        <div
          key="composer"
          className={cn(COLUMN, "shrink-0", splitMode && "px-4", layout === "hero" ? "pb-5" : "pb-4")}
        >
          {props.renderSlot("conversation.composer", { target: pane.target, layout, header, active })}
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
  const [verticalSplit, setVerticalSplit] = useState(false);
  // Stack split panes vertically whenever the main column itself is too narrow for two side-by-side conversations.
  useLayoutEffect(() => {
    if (containerEl === null || typeof ResizeObserver === "undefined") return;
    const sync = (): void => {
      const width = containerEl.getBoundingClientRect().width;
      if (width <= 0) return;
      setVerticalSplit(width < VERTICAL_SPLIT_THRESHOLD_PX);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [containerEl]);

  if (viewMode === "overview") {
    return <SessionOverview main={props} />;
  }

  const splitMode = panes.secondary !== null;

  return (
    <div ref={setContainerEl} className="size-full min-h-0 min-w-0 overflow-hidden">
      <ResizablePanelGroup orientation={verticalSplit ? "vertical" : "horizontal"} className="min-h-0 min-w-0">
        <ResizablePanel
          id="primary"
          minSize={splitMode ? (verticalSplit ? 180 : 320) : 0}
          className="min-h-0 min-w-0 overflow-hidden"
        >
          <ConversationPane
            key="primary"
            props={props}
            paneId="primary"
            pane={panes.primary}
            splitMode={splitMode}
            verticalSplit={verticalSplit}
            active={!splitMode || panes.activePane === "primary"}
          />
        </ResizablePanel>
        {panes.secondary !== null ? (
          <>
            <ResizableHandle
              aria-label={props.t(verticalSplit ? "conversation.split.resizeVertical" : "conversation.split.resize")}
            />
            <ResizablePanel
              id="secondary"
              defaultSize="50%"
              minSize={verticalSplit ? 180 : 320}
              className="min-h-0 min-w-0 overflow-hidden"
            >
              <ConversationPane
                key="secondary"
                props={props}
                paneId="secondary"
                pane={panes.secondary}
                splitMode
                verticalSplit={verticalSplit}
                active={panes.activePane === "secondary"}
              />
            </ResizablePanel>
          </>
        ) : null}
      </ResizablePanelGroup>
    </div>
  );
}
