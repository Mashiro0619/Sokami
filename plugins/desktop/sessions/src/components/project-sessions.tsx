// The sessions of one project, below its row in the project tree, plus the shared hook binding list slot props.

import { shallowEqual } from "@sokami/store";
import type { ProjectSessionsProps, SectionProps } from "../entries.ts";
import { filterActiveSessions } from "../rows.ts";
import { SessionList } from "./session-list.tsx";

type SharedSessionListSlotProps = Pick<
  SectionProps,
  | "dismissSidebar"
  | "t"
  | "useCurrent"
  | "usePanes"
  | "useViewMode"
  | "useConnection"
  | "useRenameCommand"
  | "useDeleteCommand"
  | "useStore"
  | "actions"
  | "formatRelativeTime"
  | "onOpen"
  | "onOpenInSplit"
  | "onTogglePin"
  | "onToggleArchive"
  | "onEditTags"
  | "onExportMarkdown"
  | "onRename"
  | "onDelete"
  | "onSubmitRename"
>;

/** Subscribes to shared session-list sidebar state and builds the forwarded props common to both list hosts. */
export function useSessionListBindings(props: SharedSessionListSlotProps) {
  const viewMode = props.useViewMode();
  const activeCurrentId = props.useCurrent((state) =>
    state.current?.kind === "session" ? state.current.sessionId : null,
  );
  const activeSplitId = props.usePanes((panes) => {
    if (panes.secondary === null) return null;
    const other = panes.activePane === "primary" ? panes.secondary.target : panes.primary.target;
    return other?.kind === "session" ? other.sessionId : null;
  });
  const connected = props.useConnection((connection) => connection.state === "connected");
  const view = props.useStore();
  return {
    connected,
    view,
    listProps: {
      currentId: viewMode === "overview" ? null : activeCurrentId,
      splitId: viewMode === "overview" ? null : activeSplitId,
      renameShortcut: props.useRenameCommand((cmd) => cmd.keys[0] ?? ""),
      deleteShortcut: props.useDeleteCommand((cmd) => cmd.keys[0] ?? ""),
      connected,
      view,
      actions: props.actions,
      t: props.t,
      formatRelativeTime: props.formatRelativeTime,
      onOpen: props.onOpen,
      onOpenInSplit: props.onOpenInSplit,
      onTogglePin: props.onTogglePin,
      onToggleArchive: props.onToggleArchive,
      onEditTags: props.onEditTags,
      onExportMarkdown: props.onExportMarkdown,
      onRename: props.onRename,
      onDelete: props.onDelete,
      onSubmitRename: props.onSubmitRename,
      dismissSidebar: props.dismissSidebar,
    },
  };
}

/** Tree items of the project tree: the tree's container moves the focus between them. */
export function ProjectSessions(props: ProjectSessionsProps) {
  const { projectId, useSessions, useListState } = props;
  const sessions = useSessions(
    (list) => filterActiveSessions(list.filter((session) => session.projectId === projectId)),
    shallowEqual,
  );
  const ready = useListState((state) => state.status === "ready");
  const unread = useListState((state) => state.unread);
  const { listProps } = useSessionListBindings(props);

  // Loading and its failure are shown once, in the "sessions" group.
  if (!ready || sessions.length === 0) return null;
  return <SessionList {...listProps} sessions={sessions} listKey={projectId} nested unread={unread} />;
}
