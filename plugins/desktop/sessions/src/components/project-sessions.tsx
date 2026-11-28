// The sessions of one project, below its row in the project tree.

import { shallowEqual } from "@sokami/store";
import type { ProjectSessionsProps } from "../entries.ts";
import { filterActiveSessions } from "../rows.ts";
import { SessionList } from "./session-list.tsx";

/** Tree items of the project tree: the tree's container moves the focus between them. */
export function ProjectSessions({
  projectId,
  dismissSidebar,
  t,
  useSessions,
  useListState,
  useCurrent,
  usePanes,
  useViewMode,
  useConnection,
  useRenameCommand,
  useDeleteCommand,
  useStore,
  actions,
  onOpen,
  onOpenInSplit,
  onTogglePin,
  onToggleArchive,
  onEditTags,
  onExportMarkdown,
  onRename,
  onDelete,
  onSubmitRename,
}: ProjectSessionsProps) {
  const sessions = useSessions(
    (list) => filterActiveSessions(list.filter((session) => session.projectId === projectId)),
    shallowEqual,
  );
  const ready = useListState((state) => state.status === "ready");
  const unread = useListState((state) => state.unread);
  const viewMode = useViewMode();
  const activeCurrentId = useCurrent((state) => (state.current?.kind === "session" ? state.current.sessionId : null));
  const activeSplitId = usePanes((panes) => {
    if (panes.secondary === null) return null;
    const other = panes.activePane === "primary" ? panes.secondary.target : panes.primary.target;
    return other?.kind === "session" ? other.sessionId : null;
  });
  const currentId = viewMode === "overview" ? null : activeCurrentId;
  const splitId = viewMode === "overview" ? null : activeSplitId;
  const renameShortcut = useRenameCommand((cmd) => cmd.keys[0] ?? "");
  const deleteShortcut = useDeleteCommand((cmd) => cmd.keys[0] ?? "");
  const connected = useConnection((connection) => connection.state === "connected");
  const view = useStore();

  // Loading and its failure are shown once, in the "sessions" group.
  if (!ready || sessions.length === 0) return null;
  return (
    <SessionList
      sessions={sessions}
      listKey={projectId}
      nested
      currentId={currentId}
      splitId={splitId}
      renameShortcut={renameShortcut}
      deleteShortcut={deleteShortcut}
      unread={unread}
      connected={connected}
      view={view}
      actions={actions}
      t={t}
      onOpen={onOpen}
      onOpenInSplit={onOpenInSplit}
      onTogglePin={onTogglePin}
      onToggleArchive={onToggleArchive}
      onEditTags={onEditTags}
      onExportMarkdown={onExportMarkdown}
      onRename={onRename}
      onDelete={onDelete}
      onSubmitRename={onSubmitRename}
      dismissSidebar={dismissSidebar}
    />
  );
}
