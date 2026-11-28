// A session list: pinned-first ordering and optional tag chips & filter (archived sessions live in Settings; subagents live in the Workbench panel).

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { GitBranch } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import type { Outcome } from "../errors.ts";
import { compactAge, filterActiveSessions, type ListKey, rowStatus, visibleRows } from "../rows.ts";
import type { SessionsViewState, SessionsViewStore } from "../view-store.ts";
import { SessionRow } from "./session-row.tsx";

export interface SessionListProps {
  /** The sessions of this list, most recent activity first. */
  sessions: readonly SessionSummary[];
  listKey: ListKey;
  /** Below a project: the rows are indented by one more level. */
  nested: boolean;
  currentId: SessionId | null;
  splitId?: SessionId | null;
  renameShortcut?: string;
  deleteShortcut?: string;
  unread: readonly SessionId[];
  connected: boolean;
  view: SessionsViewState;
  actions: SessionsViewStore["actions"];
  t: Translate;
  onOpen(id: SessionId): void;
  onOpenInSplit(id: SessionId): void;
  onTogglePin(id: SessionId, pinned: boolean): void;
  onToggleArchive(id: SessionId, archived: boolean): void;
  onEditTags(id: SessionId): void;
  onExportMarkdown(id: SessionId): void;
  onRename(id: SessionId): void;
  onDelete(id: SessionId): void;
  onSubmitRename(id: SessionId, title: string): Promise<Outcome>;
  /** Closes the sidebar when it is an overlay; given by the slot. */
  dismissSidebar(): void;
}

/** Renders tree items: pinned-first active root sessions and optional tag filter. */
export function SessionList(props: SessionListProps) {
  const { sessions, listKey, nested, currentId, view, actions, t } = props;
  const [now, setNow] = useState(() => Date.now());
  const [activeTag, setActiveTag] = useState<string | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Exclude archived sessions and child subagents; archived sessions live in Settings and subagents live in the Workbench panel.
  const activeRootsAll = filterActiveSessions(sessions);

  // Collect all tags across active root sessions for quick tag filtering when tags exist.
  const allTags = [...new Set(activeRootsAll.flatMap((s) => s.tags ?? []))].sort();
  const effectiveTag = activeTag !== null && allTags.includes(activeTag) ? activeTag : null;

  const filteredActive =
    effectiveTag === null ? activeRootsAll : activeRootsAll.filter((s) => (s.tags ?? []).includes(effectiveTag));
  // Sort pinned sessions first, preserving most-recent activity order within each bucket.
  const orderedActive = [...filteredActive].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true));

  const splitId = props.splitId ?? null;
  const expanded = view.expanded.includes(listKey);
  const { rows, toggle } = visibleRows(orderedActive, expanded, [currentId, splitId, view.renamingId]);
  const onToggle = (): void => actions.setExpanded(listKey, !expanded);
  const formatAge = (timestamp: number): string => {
    const age = compactAge(timestamp, now);
    return age.unit === "now" ? t("sessions.row.justNow") : `${age.value}${age.unit}`;
  };

  const renderSessionTreeItem = (session: SessionSummary) => (
    <Fragment key={session.id}>
      <SessionRow
        sessionId={session.id}
        title={session.title}
        age={formatAge(session.lastActivityAt)}
        nested={nested}
        current={session.id === currentId}
        inSplit={session.id === splitId}
        pinned={session.pinned === true}
        archived={session.archivedAt !== undefined}
        {...(props.renameShortcut !== undefined ? { renameShortcut: props.renameShortcut } : {})}
        {...(props.deleteShortcut !== undefined ? { deleteShortcut: props.deleteShortcut } : {})}
        status={rowStatus(session, props.unread.includes(session.id))}
        renaming={view.renamingId === session.id}
        connected={props.connected}
        focusRequested={view.pendingFocus === session.id}
        t={t}
        onOpen={() => {
          props.onOpen(session.id);
          props.dismissSidebar();
        }}
        onOpenInSplit={() => {
          props.onOpenInSplit(session.id);
          props.dismissSidebar();
        }}
        onTogglePin={() => props.onTogglePin(session.id, !session.pinned)}
        onEditTags={() => props.onEditTags(session.id)}
        onExportMarkdown={() => props.onExportMarkdown(session.id)}
        onToggleArchive={() => props.onToggleArchive(session.id, session.archivedAt === undefined)}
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
      {(session.tags ?? []).length > 0 ? (
        <div className={cn("flex flex-wrap gap-1 px-2 pb-0.5", nested ? "pl-8" : "pl-4")}>
          {(session.tags ?? []).map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setActiveTag((cur) => (cur === tag ? null : tag))}
              className={cn(
                "rounded px-1.5 py-0 text-xs transition-colors",
                effectiveTag === tag
                  ? "bg-primary/20 text-primary"
                  : "bg-muted text-muted-foreground hover:text-foreground",
              )}
            >
              #{tag}
            </button>
          ))}
        </div>
      ) : null}
      {session.worktree !== undefined ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                className={cn(
                  "flex items-center gap-1 truncate px-2 pb-0.5 text-xs text-muted-foreground/80",
                  nested ? "pl-8" : "pl-4",
                )}
              />
            }
          >
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate font-mono">{session.worktree.branch}</span>
          </TooltipTrigger>
          <TooltipContent>{t("sessions.row.worktreeBadge", { branch: session.worktree.branch })}</TooltipContent>
        </Tooltip>
      ) : null}
    </Fragment>
  );

  return (
    <>
      {allTags.length > 0 ? (
        <div className={cn("mb-1 flex flex-wrap gap-1 px-2", nested && "pl-7")}>
          <button
            type="button"
            onClick={() => setActiveTag(null)}
            className={cn(
              "rounded px-1.5 py-0.5 text-xs",
              effectiveTag === null
                ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t("sessions.list.allTags")}
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setActiveTag((cur) => (cur === tag ? null : tag))}
              className={cn(
                "rounded px-1.5 py-0.5 text-xs",
                effectiveTag === tag
                  ? "bg-primary/20 font-medium text-primary"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              #{tag}
            </button>
          ))}
        </div>
      ) : null}

      {rows.map(renderSessionTreeItem)}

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
