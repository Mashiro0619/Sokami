// A session list: pinned-first ordering, tag chips & filter, collapsible subagents, and collapsible archived drawer.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Archive, Bot, ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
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

/** Renders tree items: pinned-first active sessions, optional tag filter, nested subagents, and collapsible archived list. */
export function SessionList(props: SessionListProps) {
  const { sessions, listKey, nested, currentId, view, actions, t } = props;
  const [now, setNow] = useState(() => Date.now());
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<SessionId>>(() => new Set());
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Group child subagents under their parent session so sidebar stays clean and collapsed by default.
  const idSet = new Set(sessions.map((s) => s.id));
  const childrenByParent = new Map<SessionId, SessionSummary[]>();
  const allRootSessions: SessionSummary[] = [];
  for (const s of sessions) {
    if (s.kind === "subagent" && s.parentSessionId !== undefined && idSet.has(s.parentSessionId)) {
      let arr = childrenByParent.get(s.parentSessionId);
      if (arr === undefined) {
        arr = [];
        childrenByParent.set(s.parentSessionId, arr);
      }
      arr.push(s);
    } else {
      allRootSessions.push(s);
    }
  }

  // Collect all tags across active root sessions for quick tag filtering when tags exist.
  const activeRootsAll = allRootSessions.filter((s) => s.archivedAt === undefined);
  const archivedRoots = allRootSessions.filter((s) => s.archivedAt !== undefined);
  const allTags = [...new Set(activeRootsAll.flatMap((s) => s.tags ?? []))].sort();
  const effectiveTag = activeTag !== null && allTags.includes(activeTag) ? activeTag : null;

  const filteredActive =
    effectiveTag === null ? activeRootsAll : activeRootsAll.filter((s) => (s.tags ?? []).includes(effectiveTag));
  // Sort pinned sessions first, preserving most-recent activity order within each bucket.
  const orderedActive = [...filteredActive].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true));

  const splitId = props.splitId ?? null;
  const currentParentId =
    currentId !== null ? (sessions.find((s) => s.id === currentId)?.parentSessionId ?? null) : null;
  const splitParentId = splitId !== null ? (sessions.find((s) => s.id === splitId)?.parentSessionId ?? null) : null;
  const expanded = view.expanded.includes(listKey);
  const { rows, toggle } = visibleRows(orderedActive, expanded, [
    currentId,
    currentParentId,
    splitId,
    splitParentId,
    view.renamingId,
  ]);
  const onToggle = (): void => actions.setExpanded(listKey, !expanded);
  const toggleParent = (parentId: SessionId): void => {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };
  const formatAge = (timestamp: number): string => {
    const age = compactAge(timestamp, now);
    return age.unit === "now" ? t("sessions.row.justNow") : `${age.value}${age.unit}`;
  };

  const renderSessionTreeItem = (session: SessionSummary) => {
    const children = childrenByParent.get(session.id) ?? [];
    const hasRunningChild = children.some((c) => c.lastTurn?.status === "running");
    const childSelected = children.some((c) => c.id === currentId || c.id === splitId || c.id === view.renamingId);
    const childrenOpen = childSelected || expandedParents.has(session.id);

    return (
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
                  "rounded px-1.5 py-0 text-[10px] transition-colors",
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
          <div
            className={cn(
              "flex items-center gap-1 truncate px-2 pb-0.5 text-[10px] text-muted-foreground/80",
              nested ? "pl-8" : "pl-4",
            )}
            title={t("sessions.row.worktreeBadge", { branch: session.worktree.branch })}
          >
            <GitBranch className="size-2.5 shrink-0" />
            <span className="truncate font-mono">{session.worktree.branch}</span>
          </div>
        ) : null}
        {children.length > 0 ? (
          <div className={cn("flex flex-col gap-0.5", nested ? "pl-6" : "pl-3")}>
            <button
              type="button"
              aria-label={t("sessions.row.subagentToggle")}
              onClick={() => toggleParent(session.id)}
              className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
            >
              {childrenOpen ? (
                <ChevronDown className="size-3 shrink-0" />
              ) : (
                <ChevronRight className="size-3 shrink-0" />
              )}
              <Bot className="size-3 shrink-0" />
              <span>{t("sessions.row.subagents", { count: children.length })}</span>
              {hasRunningChild ? <Spinner className="ml-auto size-3" /> : null}
            </button>
            {childrenOpen
              ? children.map((child) => (
                  <SessionRow
                    key={child.id}
                    sessionId={child.id}
                    title={child.title || `[${child.agentRole ?? "worker"}]`}
                    age={formatAge(child.lastActivityAt)}
                    nested={false}
                    current={child.id === currentId}
                    inSplit={child.id === splitId}
                    pinned={child.pinned === true}
                    archived={child.archivedAt !== undefined}
                    {...(props.renameShortcut !== undefined ? { renameShortcut: props.renameShortcut } : {})}
                    {...(props.deleteShortcut !== undefined ? { deleteShortcut: props.deleteShortcut } : {})}
                    status={rowStatus(child, props.unread.includes(child.id))}
                    renaming={view.renamingId === child.id}
                    connected={props.connected}
                    focusRequested={view.pendingFocus === child.id}
                    t={t}
                    onOpen={() => {
                      props.onOpen(child.id);
                      props.dismissSidebar();
                    }}
                    onOpenInSplit={() => {
                      props.onOpenInSplit(child.id);
                      props.dismissSidebar();
                    }}
                    onTogglePin={() => props.onTogglePin(child.id, !child.pinned)}
                    onEditTags={() => props.onEditTags(child.id)}
                    onExportMarkdown={() => props.onExportMarkdown(child.id)}
                    onToggleArchive={() => props.onToggleArchive(child.id, child.archivedAt === undefined)}
                    onRename={() => props.onRename(child.id)}
                    onDelete={() => props.onDelete(child.id)}
                    onSubmitRename={(title) => props.onSubmitRename(child.id, title)}
                    onRenameEnd={(refocus) => {
                      actions.endRename();
                      if (refocus) actions.requestFocus(child.id);
                    }}
                    onFocusChange={(focused) => {
                      if (focused) actions.focusSession(child.id);
                      else actions.blurSession(child.id);
                    }}
                    onFocusHandled={actions.consumeFocus}
                  />
                ))
              : null}
          </div>
        ) : null}
      </Fragment>
    );
  };

  return (
    <>
      {allTags.length > 0 ? (
        <div className={cn("mb-1 flex flex-wrap gap-1 px-2", nested && "pl-7")}>
          <button
            type="button"
            onClick={() => setActiveTag(null)}
            className={cn(
              "rounded px-1.5 py-0.5 text-[10px]",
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
                "rounded px-1.5 py-0.5 text-[10px]",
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

      {archivedRoots.length > 0 ? (
        <div className="mt-1 flex flex-col gap-0.5">
          <button
            type="button"
            onClick={() => setArchivedOpen((v) => !v)}
            className={cn(
              "flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11px] text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
              nested && "pl-7",
            )}
          >
            {archivedOpen ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
            <Archive className="size-3 shrink-0" />
            <span>{t("sessions.list.archivedSection", { count: archivedRoots.length })}</span>
          </button>
          {archivedOpen ? archivedRoots.map(renderSessionTreeItem) : null}
        </div>
      ) : null}
    </>
  );
}
