// The main area: the new-session view or a session (title bar, transcript and its states), and the input area below.

import type { SessionId } from "@sokami/contracts";
import type { SessionView as SessionContent } from "@sokami/desktop-sessions";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { MessageScroller, MessageScrollerProvider } from "@sokami/ui-desktop/components/message-scroller";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert } from "lucide-react";
import { useState } from "react";
import type { MainProps } from "../entries.ts";
import { loadFailure } from "../errors.ts";
import { composerLayout, type MainView, mainView } from "../main-view.ts";
import { projectLocation } from "../project-location.ts";
import { EMPTY_SESSION } from "../view-store.ts";
import { NewSessionContextBar, NewSessionView } from "./new-session-view.tsx";
import { SessionHeader } from "./session-header.tsx";
import { SCROLL_EDGE_THRESHOLD, Transcript } from "./transcript.tsx";

/** The content column: at most 760px wide with 24px on either side. */
const COLUMN = "mx-auto w-full max-w-[808px] px-6";

interface SessionViewProps {
  main: MainProps;
  sessionId: SessionId;
  content: Extract<MainView, { kind: "session" }>["content"];
  /** The content of this session; `null` while there is none yet. */
  view: SessionContent | null;
}

/** One session. Mounted per session: what it remembers about scrolling and renaming goes with it. */
function SessionView({ main, sessionId, content, view }: SessionViewProps) {
  const { t, actions } = main;
  const session = main.useSessions((sessions) => sessions.find((entry) => entry.id === sessionId));
  const projects = main.useProjects();
  const connected = main.useConnection((connection) => connection.state === "connected");
  const showTraceIcons = main.useShowTraceIcons() ?? false;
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

  return (
    <MessageScrollerProvider autoScroll scrollEdgeThreshold={SCROLL_EDGE_THRESHOLD} defaultScrollPosition="end">
      <div className="flex min-h-0 flex-1 flex-col">
        <SessionHeader
          sessionId={sessionId}
          title={session?.title ?? null}
          location={location}
          connected={connected}
          canDelete={canDelete}
          t={t}
          onSubmitRename={(title) => main.onSubmitRename(sessionId, title)}
          onDelete={() => main.onDelete(sessionId)}
        />
        {content === "ready" && view !== null ? (
          <MessageScroller className="flex-1">
            <Transcript
              sessionId={sessionId}
              turns={view.turns}
              {...(view.compactions === undefined ? {} : { compactions: view.compactions })}
              {...(view.markers === undefined ? {} : { markers: view.markers })}
              connected={connected}
              showTraceIcons={showTraceIcons}
              retry={retry}
              fork={fork}
              origin={origin}
              supersededOpen={supersededOpen}
              savedScroll={savedScroll}
              t={t}
              formatDuration={main.formatDuration}
              useItems={main.useItems}
              renderItem={(props) =>
                main.renderSlot("conversation.item", props, {
                  key: props.item.type,
                  fallback: (
                    <p className="text-sm text-muted-foreground">
                      {t("conversation.item.unknown", { type: props.item.type })}
                    </p>
                  ),
                })
              }
              renderTurnFooter={(props) => main.renderSlot("conversation.turn.footer", props)}
              onCopy={main.onCopy}
              onRetry={(turnId) => main.onRetry(sessionId, turnId)}
              onFork={(turnId) => main.onFork(sessionId, turnId)}
              onOpenOrigin={() => {
                if (forkedFrom !== null) main.onOpenSession(forkedFrom.sessionId);
              }}
              onSupersededOpenChange={(turnId, open) => actions.setSupersededOpen(sessionId, turnId, open)}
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
                  <Button variant="outline" size="sm" disabled={!connected} onClick={main.onResubscribe}>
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

/**
 * Follows the current place of `ctx.sessions`. The input area keeps its position in the tree between the
 * new-session view and the session view: sending the first message does not remount it.
 */
export function MainArea(props: MainProps) {
  const state = props.useCurrent();
  const view = mainView(state);
  const layout = composerLayout(view);
  // Before the last opened session is restored there is no place, and nothing to draw.
  if (view.kind === "none" || state.current === null) return null;

  const header = view.kind === "new" ? <NewSessionHeader main={props} view={view} /> : undefined;

  return (
    <div className="flex size-full min-h-0 min-w-0 flex-col overflow-hidden">
      {view.kind === "session" ? (
        <SessionView
          key={view.sessionId}
          main={props}
          sessionId={view.sessionId}
          content={view.content}
          view={state.view?.sessionId === view.sessionId ? state.view : null}
        />
      ) : (
        <NewSession main={props} view={view} />
      )}
      {layout === null ? null : (
        <div key="composer" className={cn(COLUMN, "shrink-0", layout === "hero" ? "pb-5" : "pb-4")}>
          {props.renderSlot("conversation.composer", { target: state.current, layout, header })}
        </div>
      )}
    </div>
  );
}
