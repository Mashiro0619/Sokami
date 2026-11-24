// The sessions of one project, below its row in the project tree.

import { shallowEqual } from "@sokami/store";
import type { ProjectSessionsProps } from "../entries.ts";
import { SessionList } from "./session-list.tsx";

/** Tree items of the project tree: the tree's container moves the focus between them. */
export function ProjectSessions({
  projectId,
  dismissSidebar,
  t,
  useSessions,
  useListState,
  useCurrent,
  useConnection,
  useStore,
  actions,
  onOpen,
  onRename,
  onDelete,
  onSubmitRename,
}: ProjectSessionsProps) {
  const sessions = useSessions((list) => list.filter((session) => session.projectId === projectId), shallowEqual);
  const ready = useListState((state) => state.status === "ready");
  const unread = useListState((state) => state.unread);
  const currentId = useCurrent((state) => (state.current?.kind === "session" ? state.current.sessionId : null));
  const connected = useConnection((connection) => connection.state === "connected");
  const view = useStore();

  // Loading and its failure are shown once, in the "sessions" group.
  if (!ready) return null;
  if (sessions.length === 0) {
    return <p className="flex h-8 items-center pr-2 pl-6 text-xs text-muted-foreground">{t("sessions.list.empty")}</p>;
  }
  return (
    <SessionList
      sessions={sessions}
      listKey={projectId}
      nested
      currentId={currentId}
      unread={unread}
      connected={connected}
      view={view}
      actions={actions}
      t={t}
      onOpen={onOpen}
      onRename={onRename}
      onDelete={onDelete}
      onSubmitRename={onSubmitRename}
      dismissSidebar={dismissSidebar}
    />
  );
}
