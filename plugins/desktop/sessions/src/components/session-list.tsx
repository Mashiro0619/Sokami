// A session list: pinned-first ordering and optional tag chips & filter (archived sessions live in Settings; subagents live in the Workbench panel).

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { GitBranch } from "lucide-react";
import { useEffect, useState } from "react";
import type { Outcome } from "../errors.ts";
import { filterActiveSessions, type ListKey, rowStatus, visibleRows } from "../rows.ts";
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
  formatRelativeTime(timestamp: number, now?: number): string;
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
  const formatAge = (timestamp: number): string => props.formatRelativeTime(timestamp, now);

  const renderSessionTreeItem = (session: SessionSummary) => {
    const isCurrent = session.id === currentId;
    const isSplit = session.id === splitId;
    const tags = session.tags ?? [];
    const hasMeta = tags.length > 0 || session.worktree !== undefined;
    return (
      <div
        key={session.id}
        role="none"
        className={cn(
          "rounded-lg transition-colors",
          isCurrent
            ? "bg-sidebar-accent text-sidebar-accent-foreground"
            : isSplit
              ? "bg-sidebar-accent/55 text-sidebar-foreground hover:bg-sidebar-accent/75 active:bg-sidebar-accent"
              : "text-sidebar-foreground hover:bg-sidebar-accent/55 active:bg-sidebar-accent",
          hasMeta && "pb-1",
        )}
      >
        <SessionRow
          sessionId={session.id}
          title={session.title}
          age={formatAge(session.lastActivityAt)}
          nested={nested}
          current={isCurrent}
          inSplit={isSplit}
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
        {tags.length > 0 ? (
          <div role="none" className={cn("flex flex-wrap gap-1 px-2 pb-0.5", nested ? "pl-6" : "pl-2")}>
            {tags.map((tag) => (
              <Toggle
                key={tag}
                size="xs"
                variant="outline"
                pressed={effectiveTag === tag}
                onPressedChange={() => setActiveTag((cur) => (cur === tag ? null : tag))}
                className="h-5 rounded-md bg-background/60 px-1.5 text-xs font-normal"
              >
                #{tag}
              </Toggle>
            ))}
          </div>
        ) : null}
        {session.worktree !== undefined ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  className={cn(
                    "flex items-center gap-1 truncate px-2 pb-0.5 text-xs text-muted-foreground",
                    nested ? "pl-6" : "pl-2",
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
      </div>
    );
  };

  return (
    <>
      {allTags.length > 0 ? (
        <div role="none" className={cn("mb-1 flex flex-wrap gap-1 px-2", nested && "pl-6")}>
          <Toggle
            size="xs"
            variant="default"
            pressed={effectiveTag === null}
            onPressedChange={() => setActiveTag(null)}
            className="rounded-md px-2 text-xs font-normal data-pressed:bg-sidebar-accent data-pressed:font-medium data-pressed:text-sidebar-accent-foreground"
          >
            {t("sessions.list.allTags")}
          </Toggle>
          {allTags.map((tag) => (
            <Toggle
              key={tag}
              size="xs"
              variant="default"
              pressed={effectiveTag === tag}
              onPressedChange={() => setActiveTag((cur) => (cur === tag ? null : tag))}
              className="rounded-md px-2 text-xs font-normal"
            >
              #{tag}
            </Toggle>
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
            "flex h-8 cursor-default items-center rounded-lg px-2 text-xs text-muted-foreground transition-colors outline-none",
            "hover:bg-muted hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring",
            nested && "pl-6",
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
