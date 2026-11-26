// A session list: the rows of one project, or of the sessions without a project, and the "show all" row.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { useEffect, useState } from "react";
import type { Outcome } from "../errors.ts";
import { compactAge, type ListKey, rowStatus, visibleRows } from "../rows.ts";
import type { SessionsViewState, SessionsViewStore } from "../view-store.ts";
import { SessionRow } from "./session-row.tsx";

export interface SessionListProps {
  /** The sessions of this list, most recent activity first. */
  sessions: readonly SessionSummary[];
  listKey: ListKey;
  /** Below a project: the rows are indented by one more level. */
  nested: boolean;
  currentId: SessionId | null;
  unread: readonly SessionId[];
  connected: boolean;
  view: SessionsViewState;
  actions: SessionsViewStore["actions"];
  t: Translate;
  onOpen(id: SessionId): void;
  onRename(id: SessionId): void;
  onDelete(id: SessionId): void;
  onSubmitRename(id: SessionId, title: string): Promise<Outcome>;
  /** Closes the sidebar when it is an overlay; given by the slot. */
  dismissSidebar(): void;
}

/** Renders tree items only: the container, and with it the arrow keys, belongs to whoever renders the list. */
export function SessionList(props: SessionListProps) {
  const { sessions, listKey, nested, currentId, view, actions, t } = props;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const expanded = view.expanded.includes(listKey);
  const { rows, toggle } = visibleRows(sessions, expanded, [currentId, view.renamingId]);
  const onToggle = (): void => actions.setExpanded(listKey, !expanded);
  const formatAge = (timestamp: number): string => {
    const age = compactAge(timestamp, now);
    return age.unit === "now" ? t("sessions.row.justNow") : `${age.value}${age.unit}`;
  };
  return (
    <>
      {rows.map((session) => (
        <SessionRow
          key={session.id}
          sessionId={session.id}
          title={session.title}
          age={formatAge(session.lastActivityAt)}
          nested={nested}
          current={session.id === currentId}
          status={rowStatus(session, props.unread.includes(session.id))}
          renaming={view.renamingId === session.id}
          connected={props.connected}
          focusRequested={view.pendingFocus === session.id}
          t={t}
          onOpen={() => {
            props.onOpen(session.id);
            props.dismissSidebar();
          }}
          onRename={() => props.onRename(session.id)}
          onDelete={() => props.onDelete(session.id)}
          onSubmitRename={(title) => props.onSubmitRename(session.id, title)}
          onRenameEnd={(refocus) => {
            actions.endRename();
            if (refocus) actions.requestFocus(session.id);
          }}
          onFocusChange={(focused) => {
            if (focused) actions.focusSession(session.id);
            else actions.blurSession(session.id);
          }}
          onFocusHandled={actions.consumeFocus}
        />
      ))}
      {toggle === null ? null : (
        <div
          role="treeitem"
          tabIndex={-1}
          aria-selected={false}
          className={cn(
            "flex h-8 cursor-default items-center rounded-lg px-2 text-xs text-muted-foreground outline-none",
            "hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring",
            nested && "pl-7",
          )}
          onClick={onToggle}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            onToggle();
          }}
        >
          {toggle.kind === "expand"
            ? t("sessions.list.showAll", { count: toggle.hidden })
            : t("sessions.list.collapse")}
        </div>
      )}
    </>
  );
}
